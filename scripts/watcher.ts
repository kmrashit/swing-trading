import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { appendAlertEvent } from "./alert_events.ts";
import { verifyStaticIp, type StaticIpCheckResult } from "./check_ip.ts";
import {
  DEFAULT_ALERT_EVENTS_PATH,
  DEFAULT_ALERTS_PATH,
  DEFAULT_DB_PATH,
  DEFAULT_SANDBOX_ARENA_PATH,
  getIstParts,
  loadEnvFile,
  mapWithConcurrency,
  normalizeNseSymbol,
} from "./common.ts";
import { DuckDBClient } from "./db.ts";
import {
  evaluateHoldGuard,
  fetchOpenTrades,
  type HoldGuardDecision,
  type OpenTradeRecord,
} from "./hold_guard.ts";
import { fetchYahooChartJson, httpRequest } from "./http.ts";
import { loadAlerts, saveAlerts, type AlertRule } from "./manage_alerts.ts";
import { sendTelegramOrQueue, type sendTelegramMessage } from "./notify.ts";
import {
  getAllArenaOpenSymbols,
  runArenaBreakoutIntradayCycle,
} from "./sandbox_arena.ts";
import { STRATEGY_LABELS } from "./strategies/types.ts";
import { calculatePositionSize } from "./sizing.ts";

export function isNseMarketHours(now: Date = new Date()): boolean {
  const ist = getIstParts(now);
  if (ist.weekday === 0 || ist.weekday === 6) return false;
  const totalMins = ist.hours * 60 + ist.minutes;
  return totalMins >= 9 * 60 + 15 && totalMins <= 15 * 60 + 30;
}

export function isAlertBreached(alert: AlertRule, ltp: number): boolean {
  if (alert.status !== "ACTIVE") return false;
  if (alert.condition === "ABOVE" || alert.condition === "TARGET") {
    return ltp >= alert.price;
  }
  if (alert.condition === "BELOW" || alert.condition === "STOP_LOSS") {
    return ltp <= alert.price;
  }
  return false;
}

export async function fetchLtpMap(params: {
  symbols: string[];
  pricesJsonPath?: string;
  priceFeedUrl?: string;
  concurrency?: number;
  timeoutMs?: number;
}): Promise<Record<string, number>> {
  if (params.pricesJsonPath) {
    const raw = JSON.parse(readFileSync(params.pricesJsonPath, "utf-8"));
    const mapping = raw.prices ?? raw;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(mapping)) {
      out[normalizeNseSymbol(k)] = Number(v);
    }
    return out;
  }

  const feedUrl = (params.priceFeedUrl ?? process.env.PRICE_FEED_URL ?? "").trim();
  if (feedUrl) {
    const resp = await httpRequest(feedUrl, {
      headers: { "User-Agent": "agy-swing/1.0" },
      timeoutMs: params.timeoutMs ?? 8000,
    });
    if (!resp.ok) throw new Error(`PRICE_FEED_URL returned HTTP ${resp.status}`);
    const raw = JSON.parse(resp.text) as Record<string, unknown>;
    const mapping = (raw.prices ?? raw) as Record<string, number>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(mapping)) {
      out[normalizeNseSymbol(k)] = Number(v);
    }
    return out;
  }

  const prices: Record<string, number> = {};
  await mapWithConcurrency(params.symbols, params.concurrency ?? 4, async (sym) => {
    const norm = normalizeNseSymbol(sym);
    try {
      const payload = await fetchYahooChartJson<{
        chart?: { result?: Array<{ meta?: { regularMarketPrice?: number } }> };
      }>(norm, "range=1d&interval=5m", params.timeoutMs ?? 8000);
      const ltp = payload.chart?.result?.[0]?.meta?.regularMarketPrice;
      if (typeof ltp === "number") {
        prices[norm] = ltp;
      }
    } catch {
      // Skip individual symbol quote error so other alerts still evaluate
    }
  });
  return prices;
}

export function buildTriggerPrompt(alert: AlertRule, ltp: number): string {
  return (
    `ALERT TRIGGERED: ${alert.symbol} hit ${ltp.toFixed(2)} ` +
    `(rule: ${alert.condition} ${alert.price.toFixed(2)}, ` +
    `stop_loss=${alert.stop_loss}, target=${alert.target}, notes=${alert.notes}). ` +
    "First run bun run scripts/check_ip.ts --strict. If IP mismatches ALLOWED_STATIC_IP, " +
    "send a Telegram brief for phone execution and STOP without placing any order. " +
    "If static IP matches, fetch latest LTP and margin via Kite MCP, query recent daily candles " +
    "from data/swing_market.duckdb, run position-sizer and trader-memory-core, log in " +
    "memory/journal.yaml, and trigger a CONFIRMATION REQUIRED CNC Order & GTT Ticket " +
    "(do NOT place any order until the user explicitly confirms)."
  );
}

async function checkStaticIpSafe(
  verifyIpFn?: () => Promise<StaticIpCheckResult>
): Promise<StaticIpCheckResult> {
  const configured = (process.env.ALLOWED_STATIC_IP ?? "").trim();
  if (!configured && !verifyIpFn) {
    return {
      ok: true,
      status: "UNCONFIGURED",
      current_ip: "UNCHECKED",
      expected_ip: null,
    };
  }
  try {
    return verifyIpFn ? await verifyIpFn() : await verifyStaticIp(undefined, true);
  } catch (err) {
    return {
      ok: false,
      status: "MISMATCH",
      current_ip: `ERROR(${String(err).slice(0, 60)})`,
      expected_ip: configured || null,
    };
  }
}

function buildIpMismatchAlertMessage(params: {
  symbol: string;
  action: "BUY" | "SELL / STOP";
  ltp: number;
  ruleText: string;
  qty?: number;
  stopLoss?: number;
  target?: number;
  maxRiskInr?: number;
  ipCheck: StaticIpCheckResult;
}): string {
  const lines = [
    `⚠️ *STATIC IP MISMATCH — PHONE ACTION NEEDED*`,
    `Action: *${params.action} ${params.symbol}* @ *₹${params.ltp.toFixed(2)}*`,
    `Trigger: ${params.ruleText}`,
  ];
  if (params.qty && params.qty > 0) {
    lines.push(`Qty: *${params.qty}* CNC`);
  }
  if (params.stopLoss && params.stopLoss > 0) {
    lines.push(`Stop-Loss: ₹${params.stopLoss.toFixed(2)}`);
  }
  if (params.target && params.target > 0) {
    lines.push(`Target: ₹${params.target.toFixed(2)}`);
  }
  if (params.maxRiskInr && params.maxRiskInr > 0) {
    lines.push(`Max Risk: ₹${params.maxRiskInr.toFixed(2)}`);
  }
  lines.push(
    `IP Check: \`${params.ipCheck.current_ip}\` != \`${params.ipCheck.expected_ip ?? "UNSET"}\``,
    `Static IP is disconnected — please handle this order/stop on your phone via Kite.`
  );
  return lines.join("\n");
}

export async function runCycle(options?: {
  alertsPath?: string;
  eventsPath?: string;
  dbPath?: string;
  arenaPath?: string;
  sandboxEnabled?: boolean;
  pricesJsonPath?: string;
  dryRun?: boolean;
  agyBin?: string;
  skipIpCheck?: boolean;
  skipNotify?: boolean;
  asOfDate?: string;
  verifyIpFn?: () => Promise<StaticIpCheckResult>;
  notifyFn?: typeof sendTelegramMessage;
}): Promise<{
  triggered: Array<{
    id: string;
    symbol: string;
    ltp: number;
    prompt: string;
    dry_run: boolean;
    action_mode: "CONFIRMATION_REQUIRED" | "PHONE_TELEGRAM_BRIEF";
  }>;
  hold_decisions: HoldGuardDecision[];
  ip_check?: StaticIpCheckResult;
  sandbox_opened?: number;
  sandbox_closed?: number;
}> {
  loadEnvFile();
  const alertsPath = options?.alertsPath ?? DEFAULT_ALERTS_PATH;
  const dbPath = options?.dbPath ?? DEFAULT_DB_PATH;
  const usingLiveDb = !options?.dbPath || options.dbPath === DEFAULT_DB_PATH;
  const eventsPath =
    options?.eventsPath ??
    (usingLiveDb ? DEFAULT_ALERT_EVENTS_PATH : `${alertsPath}.events.json`);
  const arenaPath = options?.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
  const sandboxEnvOn = (process.env.SANDBOX_MODE ?? "true").trim().toLowerCase() !== "false";
  const sandboxActive =
    options?.sandboxEnabled ??
    (options?.arenaPath !== undefined || (!options?.dryRun && sandboxEnvOn && usingLiveDb));
  const alerts = loadAlerts(alertsPath);
  const activeAlerts = alerts.filter((a) => a.status === "ACTIVE");
  const notifyFn = options?.notifyFn ?? sendTelegramOrQueue;

  const db = new DuckDBClient(dbPath);
  db.initSchema();
  const openTrades = fetchOpenTrades(db);
  const openTradeMap = new Map<string, OpenTradeRecord>(openTrades.map((t) => [t.symbol, t]));
  const sandboxOpenSyms = sandboxActive ? getAllArenaOpenSymbols(arenaPath) : [];

  const symbols = Array.from(
    new Set([
      ...activeAlerts.map((a) => normalizeNseSymbol(a.symbol)),
      ...openTrades.map((t) => t.symbol),
      ...sandboxOpenSyms,
    ])
  );
  if (symbols.length === 0) {
    return { triggered: [], hold_decisions: [] };
  }

  const ltpMap = await fetchLtpMap({
    symbols,
    pricesJsonPath: options?.pricesJsonPath,
  });

  // 1. Evaluate open positions against the "don't sell too soon" hold guard
  const holdDecisions: HoldGuardDecision[] = [];
  for (const pos of openTrades) {
    const ltp = ltpMap[pos.symbol];
    if (ltp === undefined) continue;
    const decision = evaluateHoldGuard(pos, ltp, options?.asOfDate);
    holdDecisions.push(decision);
  }
  const holdBySymbol = new Map(holdDecisions.map((d) => [d.symbol, d]));

  // Pre-scan actionable alerts so IP is checked at most once per cycle when needed
  const actionableAlerts: Array<{ alert: AlertRule; sym: string; ltp: number }> = [];
  for (const alert of alerts) {
    const sym = normalizeNseSymbol(alert.symbol);
    const ltp = ltpMap[sym];
    if (ltp === undefined || !isAlertBreached(alert, ltp)) continue;
    if (openTradeMap.has(sym) && alert.condition === "ABOVE") continue;

    const holdDecision = holdBySymbol.get(sym);
    if (
      holdDecision &&
      (alert.condition === "TARGET" || alert.condition === "BELOW") &&
      !holdDecision.allow_sell_evaluation
    ) {
      continue;
    }
    actionableAlerts.push({ alert, sym, ltp });
  }

  const actionableHolds = holdDecisions.filter((d) => d.allow_sell_evaluation);
  let ipCheck: StaticIpCheckResult | undefined;
  if (actionableAlerts.length > 0 || actionableHolds.length > 0) {
    if (options?.skipIpCheck) {
      ipCheck = { ok: true, status: "UNCONFIGURED", current_ip: "SKIPPED", expected_ip: null };
    } else {
      ipCheck = await checkStaticIpSafe(options?.verifyIpFn);
    }
  }

  // 2. Evaluate actionable alerts
  const triggered: Array<{
    id: string;
    symbol: string;
    ltp: number;
    prompt: string;
    dry_run: boolean;
    action_mode: "CONFIRMATION_REQUIRED" | "PHONE_TELEGRAM_BRIEF";
  }> = [];
  let updated = false;

  for (const { alert, sym, ltp } of actionableAlerts) {
    const prompt = buildTriggerPrompt(alert, ltp);
    alert.status = "TRIGGERED";
    alert.triggered_at = getIstParts().iso;
    updated = true;

    const ipConnected = ipCheck?.ok ?? true;
    const isBuy = alert.condition === "ABOVE";
    const openPos = openTradeMap.get(sym);

    if (!ipConnected && ipCheck) {
      let qty = openPos?.qty;
      let maxRiskInr: number | undefined;
      if (isBuy && alert.stop_loss > 0 && alert.target > 0) {
        const sized = calculatePositionSize({
          symbol: sym,
          entryPrice: ltp,
          stopLoss: alert.stop_loss,
          target: alert.target,
          openPositionsCount: openTrades.length,
        });
        if (sized.approved) {
          qty = sized.qty;
          maxRiskInr = sized.max_risk_inr;
        }
      }

      let tgStatus: "SENT" | "QUEUED" | "SKIPPED" = "SKIPPED";
      if (!options?.skipNotify) {
        const msg = buildIpMismatchAlertMessage({
          symbol: sym,
          action: isBuy ? "BUY" : "SELL / STOP",
          ltp,
          ruleText: `${alert.condition} ₹${alert.price.toFixed(2)}`,
          qty,
          stopLoss: alert.stop_loss || openPos?.stop_loss,
          target: alert.target || openPos?.target,
          maxRiskInr,
          ipCheck,
        });
        const sendRes = await notifyFn(msg, { parseMode: "Markdown" });
        tgStatus = sendRes?.sent ? "SENT" : (sendRes as { queued?: boolean })?.queued ? "QUEUED" : "SKIPPED";
      }

      if (!options?.dryRun) {
        appendAlertEvent(
          {
            type: "IP_MISMATCH",
            symbol: sym,
            price: ltp,
            stop_loss: alert.stop_loss || openPos?.stop_loss || null,
            target: alert.target || openPos?.target || null,
            suggested_target: null,
            source: alert.source ?? "WATCHLIST",
            message: `Static IP mismatch (${ipCheck.current_ip} != ${ipCheck.expected_ip ?? "UNSET"}) — ${
              isBuy ? "BUY" : "SELL / STOP"
            } ${sym} @ ₹${ltp.toFixed(2)} routed to Telegram.`,
            ip_status: "MISMATCH",
            telegram_status: tgStatus,
          },
          eventsPath
        );
      }

      triggered.push({
        id: alert.id,
        symbol: sym,
        ltp,
        prompt,
        dry_run: Boolean(options?.dryRun),
        action_mode: "PHONE_TELEGRAM_BRIEF",
      });
      continue;
    }

    let agyOutput = "";
    const skipHeavyAgyForSandboxOnly = sandboxEnvOn && openTrades.length === 0;
    if (!options?.dryRun && !skipHeavyAgyForSandboxOnly) {
      const agyBin = options?.agyBin ?? process.env.AGY_BIN ?? "agy";
      const proc = Bun.spawnSync([agyBin, "-p", prompt], {
        stdout: "pipe",
        stderr: "pipe",
      });
      agyOutput = new TextDecoder().decode(proc.stdout).trim();
    }

    let normalTgStatus: "SENT" | "QUEUED" | "SKIPPED" = "SKIPPED";
    if (!options?.skipNotify) {
      const msgLines = [
        `✅ *Static IP Connected (${ipCheck?.current_ip ?? "OK"}) — CONFIRMATION REQUIRED*`,
        `Action: *${isBuy ? "BUY" : "SELL / STOP"} ${sym}* @ *₹${ltp.toFixed(2)}* (${alert.condition} ₹${alert.price.toFixed(2)})`,
      ];
      if (alert.stop_loss) msgLines.push(`Suggested SL: ₹${alert.stop_loss.toFixed(2)}`);
      if (alert.target) msgLines.push(`Suggested Target: ₹${alert.target.toFixed(2)}`);
      if (agyOutput) {
        msgLines.push(`\n${agyOutput.slice(0, 2600)}`);
      }
      msgLines.push(`\nReply to confirm before placing order via Kite MCP.`);
      const sendRes = await notifyFn(msgLines.join("\n"), { parseMode: "Markdown" });
      normalTgStatus = sendRes?.sent ? "SENT" : (sendRes as { queued?: boolean })?.queued ? "QUEUED" : "SKIPPED";
    }

    if (!options?.dryRun) {
      appendAlertEvent(
        {
          type: isBuy ? "BUY_ALERT" : "SELL_ALERT",
          symbol: sym,
          price: ltp,
          stop_loss: alert.stop_loss ?? null,
          target: alert.target ?? null,
          suggested_target: null,
          source: alert.source ?? "WATCHLIST",
          message: `${isBuy ? "BUY" : "SELL / STOP"} trigger hit (${alert.condition} ₹${alert.price.toFixed(2)}) @ ₹${ltp.toFixed(2)}.`,
          ip_status: ipCheck?.status === "UNCONFIGURED" ? "UNCONFIGURED" : "MATCHED",
          telegram_status: normalTgStatus,
        },
        eventsPath
      );
    }

    triggered.push({
      id: alert.id,
      symbol: sym,
      ltp,
      prompt,
      dry_run: Boolean(options?.dryRun),
      action_mode: "CONFIRMATION_REQUIRED",
    });
  }

  // 3. Notify on open-position STOP_LOSS_EXIT / TARGET_HIT / TIME_STOP_REVIEW
  if (!options?.skipNotify && actionableHolds.length > 0) {
    const ipConnected = ipCheck?.ok ?? true;
    for (const d of actionableHolds) {
      const pos = openTradeMap.get(d.symbol);
      if (!ipConnected && ipCheck) {
        const msg = buildIpMismatchAlertMessage({
          symbol: d.symbol,
          action: "SELL / STOP",
          ltp: d.ltp,
          ruleText: `${d.action} — ${d.reason}`,
          qty: pos?.qty,
          stopLoss: pos?.stop_loss,
          target: pos?.target,
          ipCheck,
        });
        const sendRes = await notifyFn(msg, { parseMode: "Markdown" });
        if (!options?.dryRun) {
          appendAlertEvent(
            {
              type: "IP_MISMATCH",
              symbol: d.symbol,
              price: d.ltp,
              stop_loss: pos?.stop_loss ?? null,
              target: pos?.target ?? null,
              suggested_target: null,
              source: "TRADE_LOG",
              message: `Static IP mismatch (${ipCheck.current_ip}) on ${d.action} for ${d.symbol} @ ₹${d.ltp.toFixed(2)}.`,
              ip_status: "MISMATCH",
              telegram_status: sendRes?.sent ? "SENT" : (sendRes as { queued?: boolean })?.queued ? "QUEUED" : "SKIPPED",
            },
            eventsPath
          );
        }
      } else {
        await notifyFn(
          `✅ *Static IP Connected — CONFIRMATION REQUIRED (SELL / STOP)*\n` +
            `*${d.symbol}* (${pos?.qty ?? "?"} qty) @ *₹${d.ltp.toFixed(2)}* — *${d.action}*\n` +
            `${d.reason}\nReply to confirm exit order via Kite MCP.`,
          { parseMode: "Markdown" }
        );
      }
    }
  }

  if (updated) {
    saveAlerts(alerts, alertsPath);
  }

  let sandboxOpened = 0;
  let sandboxClosed = 0;
  if (sandboxActive) {
    const intradayEntries = actionableAlerts
      .filter(({ alert }) => alert.condition === "ABOVE" && alert.stop_loss > 0 && alert.target > 0)
      .map(({ alert, sym, ltp }) => ({
        symbol: sym,
        entryPrice: ltp,
        stopLoss: alert.stop_loss,
        target: alert.target,
        notes: alert.notes || "Watcher alert",
      }));

    const cycleRes = runArenaBreakoutIntradayCycle({
      ltpMap,
      entries: intradayEntries,
      asOfDate: options?.asOfDate,
      arenaPath,
    });
    sandboxClosed = cycleRes.closed_trades.length;
    sandboxOpened = cycleRes.opened_positions.length;

    if (!options?.skipNotify && (cycleRes.closed_trades.length > 0 || cycleRes.opened_positions.length > 0)) {
      const sbxLines = ["🏟️ *ARENA INTRADAY UPDATE*"];
      for (const [trackKey, closedList] of Object.entries(cycleRes.closed_by_track)) {
        const label = STRATEGY_LABELS[trackKey as keyof typeof STRATEGY_LABELS] ?? trackKey;
        for (const t of closedList) {
          sbxLines.push(
            `• [${label}] SELL *${t.symbol}* @ ₹${t.exit_price.toFixed(2)} | Net ${t.net_pnl_inr >= 0 ? "+" : "-"}₹${Math.abs(t.net_pnl_inr).toFixed(2)} (fees ₹${t.charges_inr.toFixed(2)}) [${t.exit_reason}]`
          );
        }
      }
      for (const p of cycleRes.opened_positions) {
        sbxLines.push(
          `• [${STRATEGY_LABELS.breakout}] BUY *${p.symbol}* ${p.qty} CNC @ ₹${p.entry_price.toFixed(2)} | SL ₹${p.stop_loss.toFixed(2)} | Tgt ₹${p.target.toFixed(2)}`
        );
      }
      await notifyFn(sbxLines.join("\n"), { parseMode: "Markdown" });
    }
  }

  return {
    triggered,
    hold_decisions: holdDecisions,
    ip_check: ipCheck,
    sandbox_opened: sandboxOpened,
    sandbox_closed: sandboxClosed,
  };
}

if (import.meta.main) {
  loadEnvFile();
  const { values } = parseArgs({
    options: {
      alerts: { type: "string", default: DEFAULT_ALERTS_PATH },
      db: { type: "string", default: DEFAULT_DB_PATH },
      interval: { type: "string", default: process.env.WATCHER_INTERVAL_SECONDS ?? "60" },
      once: { type: "boolean", default: false },
      "ignore-market-hours": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "prices-json": { type: "string" },
      "skip-ip-check": { type: "boolean", default: false },
      "skip-notify": { type: "boolean", default: false },
    },
  });

  const intervalMs = Math.max(5, Number(values.interval)) * 1000;

  while (true) {
    if (values["ignore-market-hours"] || isNseMarketHours()) {
      try {
        const res = await runCycle({
          alertsPath: values.alerts,
          dbPath: values.db,
          pricesJsonPath: values["prices-json"],
          dryRun: values["dry-run"],
          skipIpCheck: values["skip-ip-check"],
          skipNotify: values["skip-notify"],
        });
        if (res.triggered.length > 0 || values.once) {
          console.log(JSON.stringify(res, null, 2));
        }
      } catch (err) {
        console.error(JSON.stringify({ error: String(err), ts: getIstParts().iso }));
        if (!values["skip-notify"]) {
          await sendTelegramOrQueue(`⚠️ agy-watcher error: ${String(err)}`).catch(() => {});
        }
        if (values.once) process.exit(1);
      }
    } else if (values.once) {
      console.log(JSON.stringify({ skipped: "outside NSE market hours (09:15-15:30 IST)" }));
    }

    if (values.once) break;
    await Bun.sleep(intervalMs);
  }
}

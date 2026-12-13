import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { verifyStaticIp } from "./check_ip.ts";
import {
  DEFAULT_ALERTS_PATH,
  DEFAULT_DB_PATH,
  getIstParts,
  loadEnvFile,
  mapWithConcurrency,
  normalizeNseSymbol,
} from "./common.ts";
import { DuckDBClient } from "./db.ts";
import { evaluateHoldGuard, fetchOpenTrades, type HoldGuardDecision } from "./hold_guard.ts";
import { httpRequest } from "./http.ts";
import { loadAlerts, saveAlerts, type AlertRule } from "./manage_alerts.ts";
import { sendTelegramMessage } from "./notify.ts";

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
  await mapWithConcurrency(params.symbols, params.concurrency ?? 8, async (sym) => {
    const norm = normalizeNseSymbol(sym);
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(norm)}?range=1d&interval=5m`;
    const resp = await httpRequest(url, {
      headers: { "User-Agent": "Mozilla/5.0 agy-swing/1.0" },
      timeoutMs: params.timeoutMs ?? 8000,
    });
    if (!resp.ok) return;
    const payload = JSON.parse(resp.text) as {
      chart?: { result?: Array<{ meta?: { regularMarketPrice?: number } }> };
    };
    const ltp = payload.chart?.result?.[0]?.meta?.regularMarketPrice;
    if (typeof ltp === "number") {
      prices[norm] = ltp;
    }
  });
  return prices;
}

export function buildTriggerPrompt(alert: AlertRule, ltp: number): string {
  return (
    `ALERT TRIGGERED: ${alert.symbol} hit ${ltp.toFixed(2)} ` +
    `(rule: ${alert.condition} ${alert.price.toFixed(2)}, ` +
    `stop_loss=${alert.stop_loss}, target=${alert.target}, notes=${alert.notes}). ` +
    "Fetch latest LTP and margin via Kite MCP, query recent daily candles from " +
    "data/swing_market.duckdb, run position-sizer and trader-memory-core, log in " +
    "memory/journal.yaml, and output a concise action summary."
  );
}

export async function runCycle(options?: {
  alertsPath?: string;
  dbPath?: string;
  pricesJsonPath?: string;
  dryRun?: boolean;
  agyBin?: string;
  skipIpCheck?: boolean;
  skipNotify?: boolean;
  asOfDate?: string;
}): Promise<{
  triggered: Array<{ id: string; symbol: string; ltp: number; prompt: string; dry_run: boolean }>;
  hold_decisions: HoldGuardDecision[];
}> {
  loadEnvFile();
  const alertsPath = options?.alertsPath ?? DEFAULT_ALERTS_PATH;
  const dbPath = options?.dbPath ?? DEFAULT_DB_PATH;
  const alerts = loadAlerts(alertsPath);
  const activeAlerts = alerts.filter((a) => a.status === "ACTIVE");

  const db = new DuckDBClient(dbPath);
  db.initSchema();
  const openTrades = fetchOpenTrades(db);
  const openTradeMap = new Map(openTrades.map((t) => [t.symbol, t]));

  const symbols = Array.from(
    new Set([
      ...activeAlerts.map((a) => normalizeNseSymbol(a.symbol)),
      ...openTrades.map((t) => t.symbol),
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

  // 2. Evaluate active alerts
  const triggered: Array<{ id: string; symbol: string; ltp: number; prompt: string; dry_run: boolean }> = [];
  let updated = false;

  for (const alert of alerts) {
    const sym = normalizeNseSymbol(alert.symbol);
    const ltp = ltpMap[sym];
    if (ltp === undefined || !isAlertBreached(alert, ltp)) continue;

    // Skip entry ABOVE alerts if we already hold an OPEN position in this symbol
    if (openTradeMap.has(sym) && alert.condition === "ABOVE") {
      continue;
    }

    // Enforce min-hold guard on TARGET/sell alerts for OPEN positions
    const holdDecision = holdBySymbol.get(sym);
    if (
      holdDecision &&
      (alert.condition === "TARGET" || alert.condition === "BELOW") &&
      !holdDecision.allow_sell_evaluation
    ) {
      continue;
    }

    if (!options?.skipIpCheck && (process.env.ALLOWED_STATIC_IP ?? "").trim()) {
      const ipCheck = await verifyStaticIp(undefined, true);
      if (!ipCheck.ok) {
        throw new Error(`Static IP check failed (${JSON.stringify(ipCheck)}); aborting trigger for ${sym}.`);
      }
    }

    const prompt = buildTriggerPrompt(alert, ltp);
    alert.status = "TRIGGERED";
    alert.triggered_at = getIstParts().iso;
    updated = true;

    let agyOutput = "";
    if (!options?.dryRun) {
      const agyBin = options?.agyBin ?? process.env.AGY_BIN ?? "agy";
      const proc = Bun.spawnSync([agyBin, "-p", prompt], {
        stdout: "pipe",
        stderr: "pipe",
      });
      agyOutput = new TextDecoder().decode(proc.stdout).trim();
    }

    if (!options?.skipNotify) {
      const msgLines = [
        `🔔 *ALERT TRIGGERED: ${sym}*`,
        `LTP: *₹${ltp.toFixed(2)}* (${alert.condition} ₹${alert.price.toFixed(2)})`,
      ];
      if (alert.stop_loss) msgLines.push(`Suggested SL: ₹${alert.stop_loss.toFixed(2)}`);
      if (alert.target) msgLines.push(`Suggested Target: ₹${alert.target.toFixed(2)}`);
      if (agyOutput) {
        msgLines.push(`\n${agyOutput.slice(0, 2800)}`);
      }
      await sendTelegramMessage(msgLines.join("\n"), { parseMode: "Markdown" });
    }

    triggered.push({
      id: alert.id,
      symbol: sym,
      ltp,
      prompt,
      dry_run: Boolean(options?.dryRun),
    });
  }

  // Also alert immediately via Telegram if an OPEN position hits STOP_LOSS_EXIT / TARGET_HIT / TIME_STOP_REVIEW
  if (!options?.skipNotify) {
    for (const d of holdDecisions) {
      if (d.allow_sell_evaluation) {
        await sendTelegramMessage(
          `📌 *Position Action (${d.symbol})*: *${d.action}*\n${d.reason}`,
          { parseMode: "Markdown" }
        );
      }
    }
  }

  if (updated) {
    saveAlerts(alerts, alertsPath);
  }

  return { triggered, hold_decisions: holdDecisions };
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
          await sendTelegramMessage(`⚠️ agy-watcher error: ${String(err)}`).catch(() => {});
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

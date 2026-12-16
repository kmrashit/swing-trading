import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  answerTelegramAnalystQuery,
  formatAiShadowSummaryHtml,
  generateAndLogTradePostMortem,
  type callGemini,
  type fetchStockNewsHeadlines,
} from "./ai_analyst.ts";
import {
  DEFAULT_AI_SHADOW_PATH,
  DEFAULT_ALERTS_PATH,
  DEFAULT_DB_PATH,
  DEFAULT_JOURNAL_PATH,
  DEFAULT_KITE_SNAPSHOT_PATH,
  DEFAULT_SANDBOX_ARENA_PATH,
  DEFAULT_SANDBOX_PATH,
  DEFAULT_WATCHLIST_PATH,
  MAX_OPEN_POSITIONS,
  TOTAL_CAPITAL_INR,
  getIstParts,
  loadEnvFile,
  normalizeNseSymbol,
} from "./common.ts";
import {
  formatLocalIps,
  getLocalIpv4s,
  verifyStaticIp,
  type LocalIpInfo,
  type StaticIpCheckResult,
} from "./check_ip.ts";
import { DuckDBClient, loadCandlesBySymbol, sqlLiteral } from "./db.ts";
import { runEodPipeline } from "./eod_pipeline.ts";
import { runEodScan } from "./eod_scan.ts";
import { countTradingDaysHeld, evaluateHoldGuard, fetchOpenTrades } from "./hold_guard.ts";
import { httpRequest } from "./http.ts";
import { loadWatchlist } from "./ingest_eod.ts";
import { loadAlerts, saveAlerts, upsertAlert } from "./manage_alerts.ts";
import { sendTelegramMessage } from "./notify.ts";
import { runPreClosePipeline } from "./preclose_pipeline.ts";
import {
  formatSandboxSummaryHtml,
  loadSandboxPortfolio,
  resetSandboxPortfolio,
} from "./sandbox.ts";
import {
  formatSandboxArenaHtml,
  loadSandboxArena,
  resetSandboxArena,
} from "./sandbox_arena.ts";
import { calculatePositionSize, countOpenPositions } from "./sizing.ts";
import { fetchLtpMap, isNseMarketHours } from "./watcher.ts";
import { computeMarketBreadth } from "../.agents/skills/market-breadth-analyzer/scripts/breadth.ts";
import { queryJournal } from "../.agents/skills/trader-memory-core/scripts/journal.ts";

export interface KiteHoldingSnapshot {
  symbol: string;
  qty: number;
  avg_cost: number;
  ltp?: number;
  stop_loss?: number | null;
  target?: number | null;
}

export interface KiteSnapshot {
  synced_at: string;
  available_cash_inr?: number;
  holdings?: KiteHoldingSnapshot[];
  notes?: string;
}

export interface BatteryStatus {
  percentage: number;
  status: string;
}

export interface BotCommandDeps {
  dbPath?: string;
  alertsPath?: string;
  watchlistPath?: string;
  journalPath?: string;
  kiteSnapshotPath?: string;
  sandboxPath?: string;
  arenaPath?: string;
  shadowPath?: string;
  pricesJsonPath?: string;
  asOfDate?: string;
  skipAi?: boolean;
  verifyIpFn?: () => Promise<StaticIpCheckResult>;
  getLocalIpsFn?: () => LocalIpInfo[];
  getBatteryFn?: () => BatteryStatus | null;
  fetchLtpFn?: (symbols: string[]) => Promise<Record<string, number>>;
  runEodFn?: () => Promise<Record<string, unknown>>;
  runPreCloseFn?: () => Promise<Record<string, unknown>>;
  runLiveKiteFn?: () => Promise<string>;
  geminiFn?: typeof callGemini;
  fetchNewsFn?: typeof fetchStockNewsHeadlines;
}

const DEFAULT_BATTERY_UEVENT_PATH = "/sys/class/power_supply/battery/uevent";

/** Reads battery percentage and charging status from Linux power_supply sysfs. */
export function readBatteryStatus(
  ueventPath: string = DEFAULT_BATTERY_UEVENT_PATH
): BatteryStatus | null {
  if (!existsSync(ueventPath)) return null;
  try {
    const raw = readFileSync(ueventPath, "utf-8");
    let capacity: number | null = null;
    let status = "";
    for (const line of raw.split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      if (key === "POWER_SUPPLY_CAPACITY") {
        const parsed = Number(val);
        if (Number.isFinite(parsed)) capacity = parsed;
      } else if (key === "POWER_SUPPLY_STATUS") {
        status = val;
      }
    }
    if (capacity === null || !status) return null;
    return { percentage: capacity, status };
  } catch {
    return null;
  }
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const escHtml = (s: unknown): string =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

const fmtInr = (n: number): string => `₹${n.toFixed(2)}`;
const fmtSignedInr = (n: number): string => `${n >= 0 ? "+" : "-"}₹${Math.abs(n).toFixed(2)}`;
const fmtSignedPct = (n: number): string => `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;

function formatIstDisplay(input?: string | Date | null): string {
  if (input === null || input === undefined || input === "") return "";
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) {
    return String(input).replace("T", " ").replace(/\+05:30$/, " IST");
  }
  const p = getIstParts(d);
  return `${p.date} ${p.iso.slice(11, 19)} IST`;
}

export const BOT_COMMANDS = [
  { command: "holdings", description: "Portfolio, P&L, cash margin, hold-guard & GTTs" },
  { command: "sandbox", description: "Compounding paper portfolio, P&L & net fees" },
  { command: "sandboxtrades", description: "Recent closed sandbox paper trades" },
  { command: "arena", description: "3-metric sandbox: Breakout vs Pullback vs Gemini" },
  { command: "scan", description: "Top breakout & near-breakout swing setups" },
  { command: "explain", description: "AI + math breakdown: /explain SYMBOL" },
  { command: "ask", description: "Ask Gemini analyst: /ask QUESTION" },
  { command: "ailog", description: "30-day AI A/B filter vs skipped shadow log" },
  { command: "breadth", description: "NSE watchlist breadth & market regime" },
  { command: "alerts", description: "List active & recently triggered price alerts" },
  { command: "watch", description: "Set alert: /watch SYMBOL ABOVE PRICE [SL] [TGT]" },
  { command: "unwatch", description: "Deactivate active alert: /unwatch SYMBOL" },
  { command: "size", description: "Size trade: /size SYMBOL ENTRY SL [TARGET]" },
  { command: "ltp", description: "Live price & DMA check: /ltp SYMBOL..." },
  { command: "trades", description: "Recent open & closed trades in trade_log" },
  { command: "logtrade", description: "Log fill: /logtrade BUY SYM QTY ENTRY SL TGT" },
  { command: "closetrade", description: "Close open trade: /closetrade SYM EXIT_PRICE" },
  { command: "journal", description: "Recent decision journal entries" },
  { command: "status", description: "DuckDB, market hours, alerts, IP & battery" },
  { command: "preclose", description: "Run 15:05 pre-close exit/entry check now" },
  { command: "eod", description: "Run EOD Bhavcopy ingest, scan & digest now" },
  { command: "help", description: "Show all bot commands & examples" },
] as const;

function readKiteSnapshot(snapshotPath: string): KiteSnapshot | null {
  if (!existsSync(snapshotPath)) return null;
  try {
    return JSON.parse(readFileSync(snapshotPath, "utf-8")) as KiteSnapshot;
  } catch {
    return null;
  }
}

async function resolveLtpMap(
  symbols: string[],
  deps: BotCommandDeps
): Promise<Record<string, number>> {
  if (symbols.length === 0) return {};
  if (deps.fetchLtpFn) return deps.fetchLtpFn(symbols);
  return fetchLtpMap({ symbols, pricesJsonPath: deps.pricesJsonPath });
}

function queryLiveKiteViaAgy(): Promise<string> {
  return new Promise((resolve) => {
    const agyBin = (process.env.AGY_BIN ?? "agy").trim() || "agy";
    const prompt =
      "Use Kite MCP portfolio (mode=margins, mode=holdings, mode=positions) and gtt (mode=list). " +
      "Return ONLY a concise plain-text summary of Available Cash, Holdings (Symbol, Qty, Avg, LTP, P&L), " +
      "Open Positions, and Active GTTs. Do not place any order.";
    const proc = Bun.spawn([agyBin, "--output-format", "text", "-p", prompt], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore kill errors
      }
      resolve("Live Kite MCP query timed out (check daily `/mcp` Kite login in CLI).");
    }, 45_000);

    proc.exited.then(async (code) => {
      clearTimeout(timer);
      const out = new TextDecoder().decode(await new Response(proc.stdout).arrayBuffer()).trim();
      const err = new TextDecoder().decode(await new Response(proc.stderr).arrayBuffer()).trim();
      if (code === 0 && out) {
        resolve(out.slice(0, 3200));
      } else {
        resolve(
          `Live Kite MCP unavailable (exit ${code}): ${err.slice(0, 200) || "ensure daily /mcp Kite login is active."}`
        );
      }
    });
  });
}

async function handleHoldings(args: string[], deps: BotCommandDeps): Promise<string> {
  const dbPath = deps.dbPath ?? DEFAULT_DB_PATH;
  const snapshotPath = deps.kiteSnapshotPath ?? DEFAULT_KITE_SNAPSHOT_PATH;
  const alertsPath = deps.alertsPath ?? DEFAULT_ALERTS_PATH;

  if (args[0]?.toLowerCase() === "live") {
    const liveOut = deps.runLiveKiteFn ? await deps.runLiveKiteFn() : await queryLiveKiteViaAgy();
    return `<b>🔴 Live Zerodha Kite Query</b>\n<pre>${escHtml(liveOut)}</pre>`;
  }

  const db = new DuckDBClient(dbPath);
  db.initSchema();
  const openTrades = fetchOpenTrades(db);
  const snapshot = readKiteSnapshot(snapshotPath);
  const alerts = loadAlerts(alertsPath).filter((a) => a.status === "ACTIVE");

  const symbolsNeeded = Array.from(
    new Set([
      ...openTrades.map((t) => t.symbol),
      ...(snapshot?.holdings ?? []).map((h) => normalizeNseSymbol(h.symbol)),
    ])
  );
  const ltpMap = await resolveLtpMap(symbolsNeeded, deps);

  const lines: string[] = [
    `<b>📊 Portfolio &amp; Holdings</b> (${escHtml(getIstParts().date)})`,
    `Open Swing Slots: <b>${openTrades.length}/${MAX_OPEN_POSITIONS}</b> | Capital Cap: ${fmtInr(TOTAL_CAPITAL_INR)}`,
  ];

  if (openTrades.length === 0) {
    lines.push("\n<b>Swing Positions (trade_log):</b> None open.");
  } else {
    let totalUnrealized = 0;
    let totalInvested = 0;
    lines.push("\n<b>Swing Positions (trade_log):</b>");
    for (const pos of openTrades) {
      const ltp = ltpMap[pos.symbol] ?? pos.entry_price;
      const invested = pos.qty * pos.entry_price;
      const pnl = pos.qty * (ltp - pos.entry_price);
      const pnlPct = ((ltp - pos.entry_price) / pos.entry_price) * 100;
      totalInvested += invested;
      totalUnrealized += pnl;

      const guard = evaluateHoldGuard(pos, ltp, deps.asOfDate);
      lines.push(
        `• <b>${escHtml(pos.symbol)}</b> — ${pos.qty} qty @ ${fmtInr(pos.entry_price)} | LTP <b>${fmtInr(ltp)}</b>\n` +
          `  P&amp;L: <b>${fmtSignedInr(pnl)}</b> (${fmtSignedPct(pnlPct)}) | Held: ${guard.trading_days_held}d\n` +
          `  SL: ${fmtInr(pos.stop_loss)} | Tgt: ${fmtInr(pos.target)} | <code>${escHtml(guard.action)}</code>`
      );
    }
    lines.push(
      `Invested: ${fmtInr(totalInvested)} | Total Unrealized: <b>${fmtSignedInr(totalUnrealized)}</b>`
    );
  }

  if (snapshot) {
    lines.push(
      `\n<b>Zerodha Kite Snapshot</b> (synced <code>${escHtml(formatIstDisplay(snapshot.synced_at))}</code>)`
    );
    if (snapshot.available_cash_inr !== undefined) {
      lines.push(`Available Cash: <b>${fmtInr(snapshot.available_cash_inr)}</b>`);
    }
    const holdings = snapshot.holdings ?? [];
    if (holdings.length === 0) {
      lines.push("Demat Holdings: None.");
    } else {
      for (const h of holdings) {
        const sym = normalizeNseSymbol(h.symbol);
        const ltp = ltpMap[sym] ?? h.ltp ?? h.avg_cost;
        const pnl = h.qty * (ltp - h.avg_cost);
        const pnlPct = h.avg_cost > 0 ? ((ltp - h.avg_cost) / h.avg_cost) * 100 : 0;
        lines.push(
          `• <b>${escHtml(sym)}</b> — ${h.qty} qty @ ${fmtInr(h.avg_cost)} | LTP ${fmtInr(ltp)} (${fmtSignedInr(pnl)}, ${fmtSignedPct(pnlPct)})`
        );
      }
    }
  } else {
    lines.push(
      "\n<i>Tip: No local Kite snapshot yet. Run <code>/holdings live</code> or ask \"show holdings\" in CLI to sync Demat &amp; margin.</i>"
    );
  }

  if (alerts.length > 0) {
    lines.push(`\nActive Price Alerts: <b>${alerts.length}</b> (use /alerts for details)`);
  }
  return lines.join("\n");
}

function handleScan(deps: BotCommandDeps): string {
  const db = new DuckDBClient(deps.dbPath ?? DEFAULT_DB_PATH);
  db.initSchema();
  const symbols = loadWatchlist(deps.watchlistPath ?? DEFAULT_WATCHLIST_PATH);
  const breadth = computeMarketBreadth(db);
  const confirmed = runEodScan({ db, symbols, topN: 3, minVolRatio: 1.25 });
  const confirmedSet = new Set(confirmed.map((c) => c.symbol));
  const near = runEodScan({ db, symbols, topN: 6, minVolRatio: 1.05 }).filter(
    (c) => !confirmedSet.has(c.symbol)
  );

  const lines: string[] = [
    `<b>🔍 Swing EOD Scan</b> (${escHtml(breadth.as_of_date ?? "N/A")})`,
    `Regime: <b>${escHtml(breadth.regime)}</b> | &gt;20DMA: ${breadth.pct_above_20dma}% | &gt;50DMA: ${breadth.pct_above_50dma}%`,
  ];

  if (breadth.regime === "DEFENSIVE") {
    lines.push("\n🛡️ <b>DEFENSIVE Regime:</b> Avoid fresh breakouts; protect open stops.");
  }

  if (confirmed.length > 0) {
    lines.push("\n<b>🚀 Confirmed Breakouts (&gt;=1.25x vol):</b>");
    for (const [i, c] of confirmed.slice(0, 3).entries()) {
      lines.push(
        `#${i + 1} <b>${escHtml(c.symbol)}</b> (Score ${c.score}, ${c.volume_ratio}x vol)\n` +
          `  Entry ${fmtInr(c.close)} | Qty <b>${c.qty}</b> | SL ${fmtInr(c.suggested_stop_loss)} | Tgt ${fmtInr(c.suggested_target)} (1:${c.risk_reward_ratio})`
      );
    }
  } else {
    lines.push("\nNo confirmed &gt;=1.25x breakouts on latest EOD bar.");
  }

  if (near.length > 0) {
    lines.push("\n<b>👀 Near-Breakout Watchlist (1.05x–1.24x vol):</b>");
    for (const c of near.slice(0, 3)) {
      const trig = round2(c.close * 1.005);
      lines.push(
        `• <b>${escHtml(c.symbol)}</b> ${fmtInr(c.close)} (${c.volume_ratio}x) → Watch &gt; ${fmtInr(trig)} | Qty ${c.qty} | SL ${fmtInr(c.suggested_stop_loss)}`
      );
    }
  }

  return lines.join("\n");
}

function handleBreadth(deps: BotCommandDeps): string {
  const db = new DuckDBClient(deps.dbPath ?? DEFAULT_DB_PATH);
  db.initSchema();
  const b = computeMarketBreadth(db);
  const posture =
    b.regime === "RISK_ON"
      ? "Aggressive breakouts allowed (up to 2 positions)."
      : b.regime === "NEUTRAL"
        ? "Selective A+ setups only; tighten stops."
        : b.regime === "DEFENSIVE"
          ? "Hold cash / protect stops; avoid fresh breakout buys."
          : "No market data in DuckDB yet.";

  return [
    `<b>📈 NSE Watchlist Market Breadth</b> (${escHtml(b.as_of_date ?? "N/A")})`,
    `Regime: <b>${escHtml(b.regime)}</b>`,
    `Evaluated: ${b.symbols_evaluated} stocks`,
    `Above 20-DMA: <b>${b.above_20dma}</b> (${b.pct_above_20dma}%)`,
    `Above 50-DMA: <b>${b.above_50dma}/${b.symbols_with_50dma}</b> (${b.pct_above_50dma}%)`,
    `Advancers / Decliners: <b>${b.advancers}</b> / <b>${b.decliners}</b>`,
    `Posture: ${escHtml(posture)}`,
  ].join("\n");
}

function handleAlerts(deps: BotCommandDeps): string {
  const all = loadAlerts(deps.alertsPath ?? DEFAULT_ALERTS_PATH);
  const active = all.filter((a) => a.status === "ACTIVE");
  const triggered = all.filter((a) => a.status === "TRIGGERED").slice(-3);

  const lines = [`<b>🔔 Price Alerts</b> (${active.length} active)`];
  if (active.length === 0) {
    lines.push("No active alerts. Add one via: <code>/watch RELIANCE ABOVE 1340 1280 1510</code>");
  } else {
    for (const a of active) {
      const extras: string[] = [];
      if (a.stop_loss) extras.push(`SL ${fmtInr(a.stop_loss)}`);
      if (a.target) extras.push(`Tgt ${fmtInr(a.target)}`);
      if (a.notes) extras.push(escHtml(a.notes));
      lines.push(
        `• <b>${escHtml(a.symbol)}</b> ${escHtml(a.condition)} <b>${fmtInr(a.price)}</b>` +
          (extras.length ? `\n  ${extras.join(" | ")}` : "")
      );
    }
  }
  if (triggered.length > 0) {
    lines.push("\n<b>Recent Triggered:</b>");
    for (const t of triggered) {
      const when = t.triggered_at ? ` (${escHtml(formatIstDisplay(t.triggered_at))})` : "";
      lines.push(
        `• ${escHtml(t.symbol)} ${escHtml(t.condition)} ${fmtInr(t.price)}${when}`
      );
    }
  }
  return lines.join("\n");
}

function handleWatch(args: string[], deps: BotCommandDeps): string {
  if (args.length < 3) {
    return "Usage: <code>/watch SYMBOL ABOVE|BELOW|STOP_LOSS|TARGET PRICE [SL] [TARGET]</code>\nExample: <code>/watch RELIANCE ABOVE 1340 1280 1510</code>";
  }
  const [rawSym, rawCond, rawPrice, rawSl, rawTgt] = args;
  const price = Number(rawPrice);
  const stopLoss = rawSl !== undefined ? Number(rawSl) : null;
  const target = rawTgt !== undefined ? Number(rawTgt) : null;

  const created = upsertAlert({
    symbol: rawSym,
    condition: rawCond,
    price,
    stopLoss: stopLoss !== null && Number.isFinite(stopLoss) ? stopLoss : null,
    target: target !== null && Number.isFinite(target) ? target : null,
    notes: "Added via Telegram",
    source: "MANUAL",
    alertsPath: deps.alertsPath ?? DEFAULT_ALERTS_PATH,
  });

  return [
    `<b>✅ Alert Activated</b>`,
    `ID: <code>${escHtml(created.id)}</code>`,
    `Rule: <b>${escHtml(created.symbol)}</b> ${escHtml(created.condition)} <b>${fmtInr(created.price)}</b>`,
    created.stop_loss ? `SL: ${fmtInr(created.stop_loss)}` : "",
    created.target ? `Target: ${fmtInr(created.target)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function handleUnwatch(args: string[], deps: BotCommandDeps): string {
  if (args.length < 1) {
    return "Usage: <code>/unwatch SYMBOL</code> or <code>/unwatch ALERT_ID</code>";
  }
  const targetArg = args[0].trim().toUpperCase();
  const alertsPath = deps.alertsPath ?? DEFAULT_ALERTS_PATH;
  const alerts = loadAlerts(alertsPath);
  let deactivated = 0;

  let normSym: string | null = null;
  try {
    normSym = normalizeNseSymbol(targetArg);
  } catch {
    normSym = null;
  }

  for (const a of alerts) {
    if (a.status !== "ACTIVE") continue;
    if (a.id.toUpperCase() === targetArg || (normSym && a.symbol === normSym)) {
      a.status = "INACTIVE";
      deactivated += 1;
    }
  }
  if (deactivated > 0) {
    saveAlerts(alerts, alertsPath);
  }
  return deactivated > 0
    ? `🛑 Deactivated <b>${deactivated}</b> active alert(s) matching <code>${escHtml(targetArg)}</code>.`
    : `No active alerts matched <code>${escHtml(targetArg)}</code>.`;
}

function handleSize(args: string[], deps: BotCommandDeps): string {
  if (args.length < 3) {
    return "Usage: <code>/size SYMBOL ENTRY SL [TARGET]</code>\nExample: <code>/size SBIN 500 480 550</code>";
  }
  const [rawSym, rawEntry, rawSl, rawTgt] = args;
  const entry = Number(rawEntry);
  const sl = Number(rawSl);
  const target = rawTgt !== undefined ? Number(rawTgt) : null;
  if (!Number.isFinite(entry) || !Number.isFinite(sl)) {
    return "Invalid entry or stop-loss number.";
  }

  const db = new DuckDBClient(deps.dbPath ?? DEFAULT_DB_PATH);
  db.initSchema();
  const openCount = countOpenPositions(db);

  const res = calculatePositionSize({
    symbol: rawSym,
    entryPrice: entry,
    stopLoss: sl,
    target: target !== null && Number.isFinite(target) ? target : null,
    openPositionsCount: openCount,
  });

  if (!res.approved) {
    return `<b>❌ Position Rejected (${escHtml(res.symbol)})</b>\n${escHtml(res.reason)}\nOpen Positions: ${res.open_positions_count}/${MAX_OPEN_POSITIONS}`;
  }

  return [
    `<b>🎫 CNC Order &amp; GTT Ticket</b>`,
    `Symbol: <b>${escHtml(res.symbol)}</b> (NSE CNC)`,
    `Qty: <b>${res.qty}</b> shares`,
    `Limit Entry: ${fmtInr(res.entry_price)} (Value: ${fmtInr(res.position_value_inr)})`,
    `GTT Stop-Loss: ${fmtInr(res.stop_loss)}`,
    res.target !== null
      ? `GTT Target: ${fmtInr(res.target)} (Gross 1:${res.risk_reward_ratio?.toFixed(2)} | Net 1:${res.net_risk_reward_ratio?.toFixed(2)})`
      : "GTT Target: N/A",
    `Max Risk: <b>${fmtInr(res.max_risk_inr)}</b> / ₹100.00 cap | Est. Zerodha Fees: ~${fmtInr(res.estimated_charges_inr)}`,
  ].join("\n");
}

async function handleLtp(args: string[], deps: BotCommandDeps): Promise<string> {
  if (args.length === 0) {
    return "Usage: <code>/ltp SYMBOL [SYMBOL2...]</code>\nExample: <code>/ltp RELIANCE TCS SBIN</code>";
  }
  const symbols = args.slice(0, 8).map((s) => normalizeNseSymbol(s));
  const ltpMap = await resolveLtpMap(symbols, deps);
  const db = new DuckDBClient(deps.dbPath ?? DEFAULT_DB_PATH);
  db.initSchema();
  const bySym = loadCandlesBySymbol(db, symbols);

  const lines = [`<b>💹 Live Quotes &amp; Trend</b>`];
  for (const sym of symbols) {
    const ltp = ltpMap[sym];
    const candles = bySym.get(sym) ?? [];
    const closes = candles.map((c) => Number(c.close));
    const dma20 =
      closes.length >= 20
        ? closes.slice(-20).reduce((a, b) => a + b, 0) / 20
        : null;
    const dma50 =
      closes.length >= 50
        ? closes.slice(-50).reduce((a, b) => a + b, 0) / 50
        : null;
    const lastClose = closes.length > 0 ? closes[closes.length - 1] : null;
    const chgPct = ltp !== undefined && lastClose ? ((ltp - lastClose) / lastClose) * 100 : null;

    lines.push(
      `• <b>${escHtml(sym)}</b>: ${ltp !== undefined ? `<b>${fmtInr(ltp)}</b>` : "N/A"}` +
        (chgPct !== null ? ` (${fmtSignedPct(chgPct)} vs EOD)` : "") +
        (dma20 !== null ? `\n  20DMA: ${fmtInr(dma20)}` : "") +
        (dma50 !== null ? ` | 50DMA: ${fmtInr(dma50)}` : "")
    );
  }
  return lines.join("\n");
}

function handleTrades(deps: BotCommandDeps): string {
  const db = new DuckDBClient(deps.dbPath ?? DEFAULT_DB_PATH);
  db.initSchema();
  const rows = db.query<{
    trade_id: string;
    symbol: string;
    side: string;
    qty: number;
    entry_price: number;
    stop_loss: number;
    target: number;
    status: string;
    notes: string;
    updated_at: string;
  }>(
    "SELECT trade_id, symbol, side, qty, entry_price, stop_loss, target, status, COALESCE(notes, '') AS notes, CAST(updated_at AS VARCHAR) AS updated_at " +
      "FROM trade_log ORDER BY updated_at DESC LIMIT 10;"
  );

  if (rows.length === 0) {
    return "<b>📒 Trade Log</b>\nNo trades logged yet. Use <code>/logtrade BUY SYM QTY ENTRY SL TGT</code> to record one.";
  }

  const lines = [`<b>📒 Recent Trade Log</b> (${rows.length})`];
  for (const r of rows) {
    lines.push(
      `• <b>${escHtml(r.symbol)}</b> [<code>${escHtml(r.status)}</code>] ${r.qty} @ ${fmtInr(Number(r.entry_price))} | SL ${fmtInr(Number(r.stop_loss))} | Tgt ${fmtInr(Number(r.target))}\n` +
        `  <code>${escHtml(r.trade_id)}</code> (${escHtml(String(r.updated_at).slice(0, 16))})`
    );
  }
  return lines.join("\n");
}

function handleLogTrade(args: string[], deps: BotCommandDeps): string {
  if (args.length < 6) {
    return "Usage: <code>/logtrade BUY SYMBOL QTY ENTRY SL TARGET</code>\nExample: <code>/logtrade BUY SBIN 5 500 480 550</code>";
  }
  const [rawSide, rawSym, rawQty, rawEntry, rawSl, rawTgt] = args;
  const side = rawSide.trim().toUpperCase();
  if (side !== "BUY") {
    return "Only CNC BUY entries are supported via /logtrade (use /closetrade to close).";
  }
  const symbol = normalizeNseSymbol(rawSym);
  const qty = Math.trunc(Number(rawQty));
  const entry = Number(rawEntry);
  const sl = Number(rawSl);
  const target = Number(rawTgt);
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(entry) || !Number.isFinite(sl) || !Number.isFinite(target)) {
    return "Invalid numeric arguments for qty, entry, stop-loss, or target.";
  }

  const db = new DuckDBClient(deps.dbPath ?? DEFAULT_DB_PATH);
  db.initSchema();
  const tradeId = `T-${symbol.replace(/\.NS$/, "")}-${Date.now()}`;
  const ts = getIstParts().iso.replace("T", " ").slice(0, 19);
  db.execute(
    `INSERT INTO trade_log (trade_id, symbol, side, qty, entry_price, stop_loss, target, status, notes, updated_at) VALUES ` +
      `(${sqlLiteral(tradeId)}, ${sqlLiteral(symbol)}, 'BUY', ${qty}, ${entry}, ${sl}, ${target}, 'OPEN', 'Logged via Telegram', TIMESTAMP ${sqlLiteral(ts)});`
  );

  return [
    `<b>✅ Open Trade Logged</b>`,
    `ID: <code>${escHtml(tradeId)}</code>`,
    `<b>${escHtml(symbol)}</b> — ${qty} qty @ ${fmtInr(entry)} | SL ${fmtInr(sl)} | Tgt ${fmtInr(target)}`,
  ].join("\n");
}

async function handleCloseTrade(args: string[], deps: BotCommandDeps): Promise<string> {
  if (args.length < 2) {
    return "Usage: <code>/closetrade SYMBOL EXIT_PRICE</code>\nExample: <code>/closetrade SBIN 550</code>";
  }
  const symbol = normalizeNseSymbol(args[0]);
  const exitPrice = Number(args[1]);
  if (!Number.isFinite(exitPrice) || exitPrice <= 0) {
    return "Invalid exit price.";
  }

  const db = new DuckDBClient(deps.dbPath ?? DEFAULT_DB_PATH);
  db.initSchema();
  const open = fetchOpenTrades(db).filter((t) => t.symbol === symbol);
  if (open.length === 0) {
    return `No OPEN trade found for <b>${escHtml(symbol)}</b>.`;
  }

  const pos = open[0];
  const pnl = pos.qty * (exitPrice - pos.entry_price);
  const rMult =
    pos.entry_price > pos.stop_loss
      ? (exitPrice - pos.entry_price) / (pos.entry_price - pos.stop_loss)
      : 0;
  const exitDate = deps.asOfDate ?? getIstParts().date;
  const daysHeld = countTradingDaysHeld(pos.entry_date, exitDate);
  const breadth = computeMarketBreadth(db);
  const ts = getIstParts().iso.replace("T", " ").slice(0, 19);
  db.execute(
    `UPDATE trade_log SET status = 'CLOSED', notes = ${sqlLiteral(
      `Closed via Telegram @ ${exitPrice.toFixed(2)} (PnL ${pnl.toFixed(2)}, ${rMult.toFixed(2)}R)`
    )}, updated_at = TIMESTAMP ${sqlLiteral(ts)} WHERE trade_id = ${sqlLiteral(pos.trade_id)};`
  );

  const pmEntry = await generateAndLogTradePostMortem({
    symbol: pos.symbol,
    source: "REAL",
    qty: pos.qty,
    entryDate: pos.entry_date,
    exitDate,
    entryPrice: pos.entry_price,
    exitPrice,
    netPnlInr: pnl,
    rMultiple: round2(rMult),
    daysHeld,
    exitReason: "MANUAL_EXIT",
    regime: breadth.regime,
    journalPath: deps.journalPath ?? DEFAULT_JOURNAL_PATH,
    geminiFn: deps.skipAi
      ? async () => ({ ok: false, text: "", latency_ms: 0, model: "disabled" })
      : deps.geminiFn,
  });

  return [
    `<b>✅ Trade Closed (${escHtml(pos.symbol)})</b>`,
    `Qty: ${pos.qty} | Entry: ${fmtInr(pos.entry_price)} → Exit: ${fmtInr(exitPrice)}`,
    `Realized P&amp;L: <b>${fmtSignedInr(pnl)}</b> (${rMult >= 0 ? "+" : ""}${rMult.toFixed(2)}R)`,
    `<i>📓 Post-mortem logged to journal.yaml (${escHtml(pmEntry.decision)}).</i>`,
  ].join("\n");
}

function handleJournal(args: string[], deps: BotCommandDeps): string {
  const query = args[0]?.trim();
  const entries = query
    ? queryJournal({
        symbol: query.length <= 15 ? query : undefined,
        journalPath: deps.journalPath ?? DEFAULT_JOURNAL_PATH,
        limit: 5,
      })
    : queryJournal({ journalPath: deps.journalPath ?? DEFAULT_JOURNAL_PATH, limit: 5 });

  if (entries.length === 0) {
    return "<b>📓 Trader Journal</b>\nNo matching entries found.";
  }
  const lines = [`<b>📓 Trader Journal</b> (latest ${entries.length})`];
  for (const e of entries) {
    lines.push(
      `• <b>${escHtml(e.symbol)}</b> [<code>${escHtml(e.decision)}</code>] (${escHtml(e.timestamp.slice(0, 10))})\n` +
        `  ${escHtml(e.summary.slice(0, 180))}`
    );
  }
  return lines.join("\n");
}

async function handleStatus(deps: BotCommandDeps): Promise<string> {
  const db = new DuckDBClient(deps.dbPath ?? DEFAULT_DB_PATH);
  db.initSchema();
  const stats = db.query<{ syms: number; rows: number; min_d: string | null; max_d: string | null }>(
    "SELECT COUNT(DISTINCT symbol) AS syms, COUNT(*) AS rows, CAST(MIN(date) AS VARCHAR) AS min_d, CAST(MAX(date) AS VARCHAR) AS max_d FROM daily_ohlcv;"
  )[0];
  const openCount = countOpenPositions(db);
  const activeAlerts = loadAlerts(deps.alertsPath ?? DEFAULT_ALERTS_PATH).filter(
    (a) => a.status === "ACTIVE"
  ).length;
  const watchlistCount = loadWatchlist(deps.watchlistPath ?? DEFAULT_WATCHLIST_PATH).length;

  const fallbackLocalIps = deps.getLocalIpsFn ? deps.getLocalIpsFn() : getLocalIpv4s();
  let localIps = fallbackLocalIps;
  let ipStr = "UNCONFIGURED";
  try {
    const ip = deps.verifyIpFn ? await deps.verifyIpFn() : await verifyStaticIp(undefined, true);
    ipStr = `${ip.status} (${ip.current_ip})`;
    if (!deps.getLocalIpsFn && ip.local_ips) {
      localIps = ip.local_ips;
    }
  } catch {
    ipStr = "ERROR";
  }

  const battery = deps.getBatteryFn ? deps.getBatteryFn() : readBatteryStatus();
  const batteryStr = battery
    ? `<b>${escHtml(battery.percentage)}%</b> (<code>${escHtml(battery.status)}</code>)`
    : "<code>N/A</code>";

  return [
    `<b>🩺 agy-swing System Status</b>`,
    `IST Time: <code>${escHtml(formatIstDisplay(new Date()))}</code>`,
    `NSE Market: <b>${isNseMarketHours() ? "OPEN" : "CLOSED"}</b>`,
    `Watchlist: ${watchlistCount} symbols | DuckDB: ${stats?.syms ?? 0} syms, ${stats?.rows ?? 0} bars`,
    `Data Range: <code>${escHtml(stats?.min_d ?? "N/A")}</code> → <code>${escHtml(stats?.max_d ?? "N/A")}</code>`,
    `Open Trades: ${openCount}/${MAX_OPEN_POSITIONS} | Active Alerts: ${activeAlerts}`,
    `Static IP: <code>${escHtml(ipStr)}</code>`,
    `Local IP: <code>${escHtml(formatLocalIps(localIps))}</code>`,
    `Battery: ${batteryStr}`,
  ].join("\n");
}

async function handleAnalystCommand(
  mode: "explain" | "ask",
  args: string[],
  deps: BotCommandDeps
): Promise<string> {
  const queryText = args.join(" ").trim();
  if (!queryText) {
    return mode === "explain"
      ? "Usage: <code>/explain SYMBOL [question]</code>\nExample: <code>/explain SBIN</code>"
      : "Usage: <code>/ask YOUR_QUESTION</code>\nExample: <code>/ask should I enter AXISBANK today?</code>";
  }

  const db = new DuckDBClient(deps.dbPath ?? DEFAULT_DB_PATH);
  db.initSchema();
  const watchlist = loadWatchlist(deps.watchlistPath ?? DEFAULT_WATCHLIST_PATH);
  const breadth = computeMarketBreadth(db);
  const openTrades = fetchOpenTrades(db);
  const sbx = loadSandboxPortfolio(deps.sandboxPath ?? DEFAULT_SANDBOX_PATH);
  const openSymbols = Array.from(
    new Set([
      ...openTrades.map((t) => t.symbol),
      ...sbx.open_positions.map((p) => p.symbol),
    ])
  );
  const snapshot = readKiteSnapshot(deps.kiteSnapshotPath ?? DEFAULT_KITE_SNAPSHOT_PATH);
  const availableCashInr = snapshot?.available_cash_inr ?? TOTAL_CAPITAL_INR;

  // Load candles for mentioned symbols + explicit first token in /explain
  const wlSet = new Set(watchlist);
  const mentioned = new Set<string>();
  for (const tok of queryText.toUpperCase().replace(/[^A-Z0-9.\s]/g, " ").split(/\s+/)) {
    if (!tok) continue;
    const norm = tok.endsWith(".NS") ? tok : `${tok}.NS`;
    if (wlSet.has(norm) || mode === "explain") {
      try {
        const clean = normalizeNseSymbol(tok);
        if (wlSet.has(clean)) mentioned.add(clean);
      } catch {
        // ignore invalid tokens
      }
    }
  }
  if (mode === "explain" && mentioned.size === 0 && args[0]) {
    try {
      mentioned.add(normalizeNseSymbol(args[0]));
    } catch {
      // ignore
    }
  }

  const targetList = Array.from(mentioned).slice(0, 3);
  const candlesBySymbol =
    targetList.length > 0 ? loadCandlesBySymbol(db, targetList) : new Map();
  const ltpMap = await resolveLtpMap(targetList, deps);

  const res = await answerTelegramAnalystQuery({
    mode,
    queryText,
    watchlist,
    candlesBySymbol,
    ltpMap,
    breadth,
    openSymbols,
    availableCashInr,
    journalPath: deps.journalPath ?? DEFAULT_JOURNAL_PATH,
    geminiFn: deps.skipAi
      ? async () => ({ ok: false, text: "", latency_ms: 0, model: "disabled" })
      : deps.geminiFn,
    fetchNewsFn: deps.fetchNewsFn,
  });

  const title = mode === "explain" ? "🔍 AI Stock Breakdown" : "🤖 Gemini Swing Analyst";
  if (res.used_ai && res.ai_reply) {
    return (
      `<b>${title}</b>\n` +
      `<pre>${escHtml(res.deterministic_summary)}</pre>\n\n` +
      `${escHtml(res.ai_reply)}`
    );
  }
  return (
    `<b>${title} (Deterministic Fallback)</b>\n` +
    `<pre>${escHtml(res.deterministic_summary)}</pre>`
  );
}

function handleHelp(): string {
  const lines = ["<b>🤖 agy-swing Telegram Commands</b>"];
  for (const cmd of BOT_COMMANDS) {
    lines.push(`• <code>/${cmd.command}</code> — ${escHtml(cmd.description)}`);
  }
  lines.push(
    "\n<b>Examples:</b>\n" +
      "<code>/holdings</code> (fast local + snapshot)\n" +
      "<code>/explain SBIN</code> (candlesticks + sizing + AI)\n" +
      "<code>/ask should I enter AXISBANK today?</code>\n" +
      "<code>/ailog</code> (AI A/B shadow scorecard)\n" +
      "<code>/watch RELIANCE ABOVE 1340 1280 1510</code>\n" +
      "<code>/size SBIN 500 480 550</code>"
  );
  return lines.join("\n");
}

export async function handleTelegramCommand(
  rawText: string,
  deps: BotCommandDeps = {}
): Promise<string> {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("/")) {
    return "Send a command like <code>/holdings</code>, <code>/scan</code>, <code>/alerts</code>, or <code>/help</code>.";
  }

  const parts = trimmed.split(/\s+/);
  const cmd = parts[0].slice(1).split("@")[0].toLowerCase();
  const args = parts.slice(1);

  switch (cmd) {
    case "start":
    case "help":
      return handleHelp();
    case "holdings":
    case "portfolio":
    case "h":
      return handleHoldings(args, deps);
    case "sandbox":
    case "sbx": {
      const sbxPath = deps.sandboxPath ?? DEFAULT_SANDBOX_PATH;
      const sbx = loadSandboxPortfolio(sbxPath);
      const syms = sbx.open_positions.map((p) => p.symbol);
      const ltpMap = await resolveLtpMap(syms, deps);
      return formatSandboxSummaryHtml(ltpMap, deps.asOfDate ?? getIstParts().date, sbxPath);
    }
    case "sandboxtrades": {
      const sbxPath = deps.sandboxPath ?? DEFAULT_SANDBOX_PATH;
      const sbx = loadSandboxPortfolio(sbxPath);
      const recent = sbx.closed_trades.slice(-10).reverse();
      if (recent.length === 0) {
        return "<b>🧪 Sandbox Closed Trades</b>\nNo closed sandbox trades yet.";
      }
      const lines = [`<b>🧪 Sandbox Closed Trades</b> (latest ${recent.length})`];
      for (const t of recent) {
        lines.push(
          `• <b>${escHtml(t.symbol)}</b> ${t.qty} @ ${fmtInr(t.entry_price)} → ${fmtInr(t.exit_price)} | Net <b>${fmtSignedInr(t.net_pnl_inr)}</b> (${t.r_multiple >= 0 ? "+" : ""}${t.r_multiple.toFixed(2)}R, fees ${fmtInr(t.charges_inr)}) [<code>${escHtml(t.exit_reason)}</code>]`
        );
      }
      return lines.join("\n");
    }
    case "sandboxreset": {
      const sbxPath = deps.sandboxPath ?? DEFAULT_SANDBOX_PATH;
      const fresh = resetSandboxPortfolio(sbxPath);
      return `<b>🔄 Sandbox Reset</b>\nCapital reset to <b>${fmtInr(fresh.starting_capital_inr)}</b> (0 open, 0 closed).`;
    }
    case "arena": {
      const arenaPath = deps.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
      const arena = loadSandboxArena(arenaPath);
      const syms = Array.from(
        new Set([
          ...arena.tracks.breakout.portfolio.open_positions.map((p) => p.symbol),
          ...arena.tracks.pullback.portfolio.open_positions.map((p) => p.symbol),
          ...arena.tracks.gemini_research.portfolio.open_positions.map((p) => p.symbol),
        ])
      );
      const ltpMap = await resolveLtpMap(syms, deps);
      return formatSandboxArenaHtml(ltpMap, deps.asOfDate ?? getIstParts().date, arenaPath);
    }
    case "arenareset": {
      const arenaPath = deps.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
      const fresh = resetSandboxArena(arenaPath);
      return `<b>🔄 3-Metric Arena Reset</b>\nAll 3 tracks reset to <b>${fmtInr(fresh.starting_capital_inr)}</b>.`;
    }
    case "preclose": {
      const res = deps.runPreCloseFn
        ? await deps.runPreCloseFn()
        : await runPreClosePipeline({
            dbPath: deps.dbPath,
            alertsPath: deps.alertsPath,
            watchlistPath: deps.watchlistPath,
            sandboxPath: deps.sandboxPath,
            arenaPath: deps.arenaPath,
          });
      return `<b>⏰ Pre-Close Check Complete</b>\nDate: ${escHtml(res.as_of_date)} | Regime: <b>${escHtml(res.regime)}</b>`;
    }
    case "scan":
      return handleScan(deps);
    case "explain":
      return handleAnalystCommand("explain", args, deps);
    case "ask":
      return handleAnalystCommand("ask", args, deps);
    case "ailog":
      return formatAiShadowSummaryHtml(deps.shadowPath ?? DEFAULT_AI_SHADOW_PATH);
    case "breadth":
      return handleBreadth(deps);
    case "alerts":
      return handleAlerts(deps);
    case "watch":
      return handleWatch(args, deps);
    case "unwatch":
      return handleUnwatch(args, deps);
    case "size":
      return handleSize(args, deps);
    case "ltp":
    case "price":
      return handleLtp(args, deps);
    case "trades":
      return handleTrades(deps);
    case "logtrade":
      return handleLogTrade(args, deps);
    case "closetrade":
      return handleCloseTrade(args, deps);
    case "journal":
      return handleJournal(args, deps);
    case "status":
      return handleStatus(deps);
    case "eod": {
      const res = deps.runEodFn ? await deps.runEodFn() : await runEodPipeline();
      const b = res.breadth as { regime?: string; as_of_date?: string } | undefined;
      return `<b>✅ EOD Pipeline Finished</b>\nDate: ${escHtml(b?.as_of_date ?? "N/A")} | Regime: <b>${escHtml(b?.regime ?? "N/A")}</b> (full digest sent).`;
    }
    default:
      return `Unknown command <code>/${escHtml(cmd)}</code>. Send <code>/help</code> for available commands.`;
  }
}

async function sendChunkedHtml(
  text: string,
  botToken: string,
  chatId: string
): Promise<void> {
  const maxLen = 3900;
  if (text.length <= maxLen) {
    await sendTelegramMessage(text, { botToken, chatId, parseMode: "HTML" });
    return;
  }
  const lines = text.split("\n");
  let chunk = "";
  for (const line of lines) {
    if (chunk.length + line.length + 1 > maxLen && chunk.length > 0) {
      await sendTelegramMessage(chunk, { botToken, chatId, parseMode: "HTML" });
      chunk = "";
    }
    chunk += (chunk ? "\n" : "") + line;
  }
  if (chunk) {
    await sendTelegramMessage(chunk, { botToken, chatId, parseMode: "HTML" });
  }
}

async function registerBotCommands(botToken: string): Promise<void> {
  try {
    await httpRequest(`https://api.telegram.org/bot${botToken}/setMyCommands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commands: BOT_COMMANDS }),
      timeoutMs: 10_000,
    });
  } catch (err) {
    console.warn(`[tg] Failed to register Telegram commands: ${String(err)}`);
  }
}

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    date?: number;
    text?: string;
    chat?: { id?: number | string };
  };
}

export async function startPollingLoop(options?: {
  once?: boolean;
  pollTimeoutSec?: number;
}): Promise<void> {
  loadEnvFile();
  const botToken = (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const allowedChatId = (process.env.TELEGRAM_CHAT_ID ?? "").trim();
  if (!botToken || !allowedChatId) {
    throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set in .env");
  }

  await registerBotCommands(botToken);
  const pollTimeout = options?.pollTimeoutSec ?? 25;
  let offset = 0;

  console.log(`[tg] Telegram bot polling started for chat_id=${allowedChatId}`);

  while (true) {
    try {
      const resp = await httpRequest(
        `https://api.telegram.org/bot${botToken}/getUpdates?offset=${offset}&timeout=${pollTimeout}&allowed_updates=${encodeURIComponent(
          JSON.stringify(["message"])
        )}`,
        { timeoutMs: (pollTimeout + 10) * 1000 }
      );
      if (!resp.ok) {
        console.error(`[tg] getUpdates HTTP ${resp.status}: ${resp.text}`);
        await Bun.sleep(5000);
      } else {
        const parsed = JSON.parse(resp.text) as { ok?: boolean; result?: TelegramUpdate[] };
        const updates = parsed.result ?? [];
        for (const upd of updates) {
          offset = Math.max(offset, upd.update_id + 1);
          const msg = upd.message;
          if (!msg?.text) continue;
          const chatId = String(msg.chat?.id ?? "");
          if (chatId !== allowedChatId) {
            console.warn(`[tg] Ignored message from unauthorized chat_id=${chatId}`);
            continue;
          }
          // Skip stale queued commands older than 5 minutes after a restart
          const nowSec = Math.floor(Date.now() / 1000);
          if (msg.date && nowSec - msg.date > 300) continue;

          try {
            const reply = await handleTelegramCommand(msg.text);
            await sendChunkedHtml(reply, botToken, allowedChatId);
          } catch (cmdErr) {
            await sendChunkedHtml(
              `<b>⚠️ Command Error</b>\n<code>${escHtml(cmdErr)}</code>`,
              botToken,
              allowedChatId
            );
          }
        }
      }
    } catch (err) {
      console.error(`[tg] Polling error: ${String(err)}`);
      await Bun.sleep(5000);
    }

    if (options?.once) break;
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      once: { type: "boolean", default: false },
      cmd: { type: "string" },
    },
  });

  if (values.cmd) {
    const out = await handleTelegramCommand(values.cmd);
    console.log(out);
  } else {
    await startPollingLoop({ once: values.once });
  }
}

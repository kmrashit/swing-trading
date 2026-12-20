import { existsSync } from "node:fs";
import {
  answerTelegramAnalystQuery,
  buildDeterministicSwingTicket,
  formatAiShadowSummaryHtml,
  generateAndLogTradePostMortem,
} from "../ai_analyst.ts";
import { calculateZerodhaCncRoundTrip } from "../charges.ts";
import { formatLocalIps, getLocalIpv4s, verifyStaticIp, type StaticIpCheckResult } from "../check_ip.ts";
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
  normalizeNseSymbol,
} from "../common.ts";
import { DuckDBClient, loadCandlesBySymbol, sqlLiteral } from "../db.ts";
import { runEodPipeline } from "../eod_pipeline.ts";
import { countTradingDaysHeld, evaluateHoldGuard, fetchOpenTrades } from "../hold_guard.ts";
import { loadWatchlist } from "../ingest_eod.ts";
import { loadAlerts, saveAlerts, upsertAlert, type AlertRule } from "../manage_alerts.ts";
import { runPreClosePipeline } from "../preclose_pipeline.ts";
import {
  formatSandboxSummaryHtml,
  loadSandboxPortfolio,
  resetSandboxPortfolio,
} from "../sandbox.ts";
import {
  formatArenaClosedLogsHtml,
  formatSandboxArenaHtml,
  formatSandboxArenaTradesHtml,
  getAllArenaOpenSymbols,
  getArenaOpenPositions,
  loadSandboxArena,
  resetSandboxArena,
} from "../sandbox_arena.ts";
import { calculatePositionSize, countOpenPositions } from "../sizing.ts";
import { ALL_STRATEGY_IDS, STRATEGY_BADGES, STRATEGY_LABELS } from "../strategies/types.ts";
import {
  escHtml,
  fmtInr,
  fmtSignedInr,
  fmtSignedPct,
  formatIstDisplay,
} from "../utils/format.ts";
import { round2 } from "../utils/math.ts";
import { isNseMarketHours } from "../watcher.ts";
import { computeMarketBreadth } from "../../.agents/skills/market-breadth-analyzer/scripts/breadth.ts";
import { queryJournal } from "../../.agents/skills/trader-memory-core/scripts/journal.ts";
import {
  executeLiveOrderViaAgy,
  queryLiveKiteViaAgy,
  readBatteryStatus,
  readKiteSnapshot,
  resolveLtpMap,
} from "./system.ts";
import { BOT_COMMANDS, type BotCommandDeps } from "./types.ts";

interface PendingLiveOrder {
  token: string;
  side: "BUY" | "SELL";
  symbol: string;
  qty: number;
  price: number;
  stopLoss: number;
  target: number;
  prompt: string;
  expiresAtMs: number;
}

const PENDING_ORDER_TTL_MS = 5 * 60 * 1000;
const pendingOrders = new Map<string, PendingLiveOrder>();

function pruneExpiredPendingOrders(nowMs: number = Date.now()): void {
  for (const [k, v] of pendingOrders.entries()) {
    if (v.expiresAtMs <= nowMs) pendingOrders.delete(k);
  }
}

function createOrderToken(prefix: "B" | "S"): string {
  pruneExpiredPendingOrders();
  const suffix = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `${prefix}${suffix}`;
}

async function checkStaticIpSafe(deps: BotCommandDeps): Promise<StaticIpCheckResult> {
  try {
    return deps.verifyIpFn ? await deps.verifyIpFn() : await verifyStaticIp(undefined, true);
  } catch (err) {
    return {
      ok: false,
      status: "MISMATCH",
      current_ip: `ERROR(${String(err).slice(0, 60)})`,
      expected_ip: null,
    };
  }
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
    lines.push("\n💎 <b>Swing Positions (trade_log):</b> None");
  } else {
    let totalUnrealized = 0;
    let totalInvested = 0;
    lines.push("\n💎 <b>Swing Positions (trade_log)</b>");
    for (const pos of openTrades) {
      const ltp = ltpMap[pos.symbol] ?? pos.entry_price;
      const invested = pos.qty * pos.entry_price;
      const pnl = pos.qty * (ltp - pos.entry_price);
      const pnlPct = ((ltp - pos.entry_price) / pos.entry_price) * 100;
      totalInvested += invested;
      totalUnrealized += pnl;

      const guard = evaluateHoldGuard(pos, ltp, deps.asOfDate);
      lines.push(
        `  • <b>${escHtml(pos.symbol)}</b> ×${pos.qty} ${fmtInr(pos.entry_price)}→${fmtInr(ltp)} (${fmtSignedInr(pnl)}, ${fmtSignedPct(pnlPct)}, ${guard.trading_days_held}d)\n` +
          `    SL ${fmtInr(pos.stop_loss)} | Tgt ${fmtInr(pos.target)} | <code>${escHtml(guard.action)}</code>`
      );
    }
    lines.push(
      `  Invested ${fmtInr(totalInvested)} | Unrealized <b>${fmtSignedInr(totalUnrealized)}</b>`
    );
  }

  if (snapshot) {
    lines.push(
      `\n🧾 <b>Zerodha Kite Snapshot</b> (<code>${escHtml(formatIstDisplay(snapshot.synced_at))}</code>)`
    );
    if (snapshot.available_cash_inr !== undefined) {
      lines.push(`  Cash: <b>${fmtInr(snapshot.available_cash_inr)}</b>`);
    }
    const holdings = snapshot.holdings ?? [];
    if (holdings.length === 0) {
      lines.push("  • None");
    } else {
      for (const h of holdings) {
        const sym = normalizeNseSymbol(h.symbol);
        const ltp = ltpMap[sym] ?? h.ltp ?? h.avg_cost;
        const pnl = h.qty * (ltp - h.avg_cost);
        const pnlPct = h.avg_cost > 0 ? ((ltp - h.avg_cost) / h.avg_cost) * 100 : 0;
        lines.push(
          `  • <b>${escHtml(sym)}</b> ×${h.qty} ${fmtInr(h.avg_cost)}→${fmtInr(ltp)} (${fmtSignedInr(pnl)}, ${fmtSignedPct(pnlPct)})`
        );
      }
    }
  } else {
    lines.push(
      "\n<i>Tip: Run <code>/holdings live</code> to sync Kite Demat &amp; cash.</i>"
    );
  }

  if (alerts.length > 0) {
    lines.push(`\nActive Price Alerts: <b>${alerts.length}</b> (use /alerts for details)`);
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

function classifyAlertMethod(alert: AlertRule): { method: string; side: "BUY" | "SELL / STOP" } {
  const notesUp = (alert.notes ?? "").toUpperCase();
  if (alert.condition === "ABOVE") {
    if (alert.source === "EOD_SCAN" || notesUp.includes("CONFIRMED_BREAKOUT") || notesUp.includes("CONFIRMED_AI") || notesUp.includes("AI_WATCH") || notesUp.includes("NEAR_BREAKOUT")) {
      return { method: "Track 1 Breakout", side: "BUY" };
    }
    return { method: "Manual Watch", side: "BUY" };
  }
  if (alert.condition === "TARGET") {
    return { method: "Target Watch", side: "SELL / STOP" };
  }
  return { method: "Stop-Loss Watch", side: "SELL / STOP" };
}

function handleAlerts(deps: BotCommandDeps): string {
  const all = loadAlerts(deps.alertsPath ?? DEFAULT_ALERTS_PATH);
  const active = all.filter((a) => a.status === "ACTIVE");
  const triggered = all.filter((a) => a.status === "TRIGGERED").slice(-5).reverse();

  const lines = [`<b>🔔 Signals &amp; Alerts by Method</b> (${active.length} active)`];
  lines.push(`\n⚪ <b>Active Price Alerts</b>`);
  if (active.length === 0) {
    lines.push("  • None (add: <code>/watch RELIANCE ABOVE 1340 1280 1510</code>)");
  } else {
    for (const a of active) {
      const tag = classifyAlertMethod(a);
      const extras: string[] = [];
      if (a.stop_loss) extras.push(`SL ${fmtInr(a.stop_loss)}`);
      if (a.target) extras.push(`Tgt ${fmtInr(a.target)}`);
      lines.push(
        `  • <b>${escHtml(a.symbol)}</b> ${escHtml(a.condition)} <b>${fmtInr(a.price)}</b> [<code>${escHtml(tag.method)}</code> · <b>${tag.side}</b>]` +
          (extras.length ? `\n    ${extras.join(" | ")}` : "")
      );
    }
  }

  if (triggered.length > 0) {
    lines.push("\n⚡ <b>Recent Price Triggers</b>");
    for (const t of triggered) {
      const tag = classifyAlertMethod(t);
      const when = t.triggered_at ? ` (${escHtml(formatIstDisplay(t.triggered_at))})` : "";
      lines.push(
        `  • <b>${escHtml(t.symbol)}</b> ${escHtml(t.condition)} ${fmtInr(t.price)} [<code>${escHtml(tag.method)}</code> · <b>${tag.side}</b>]${when}`
      );
    }
  }

  const arenaPath = deps.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
  const arena = existsSync(arenaPath) ? loadSandboxArena(arenaPath) : null;
  if (arena) {
    for (const key of ALL_STRATEGY_IDS) {
      const badge = STRATEGY_BADGES[key];
      const label = STRATEGY_LABELS[key];
      const p = arena.tracks[key].portfolio;
      const items: string[] = [];
      for (const pos of p.open_positions) {
        items.push(
          `  • <b>${escHtml(pos.symbol)}</b> <b>BUY</b> @ ${fmtInr(pos.entry_price)} (${escHtml(pos.entry_date)})`
        );
      }
      for (const c of p.closed_trades.slice(-2)) {
        items.push(
          `  • <b>${escHtml(c.symbol)}</b> <b>SELL</b> @ ${fmtInr(c.exit_price)} (${fmtSignedInr(c.net_pnl_inr)}) <code>${escHtml(c.exit_reason)}</code>`
        );
      }
      if (items.length > 0) {
        lines.push(`\n${badge} <b>${escHtml(label)}</b>`);
        lines.push(...items);
      }
    }
  }

  return lines.join("\n");
}

async function handleWatch(args: string[], deps: BotCommandDeps): Promise<string> {
  const alertsPath = deps.alertsPath ?? DEFAULT_ALERTS_PATH;
  const dbPath = deps.dbPath ?? DEFAULT_DB_PATH;
  const arenaPath = deps.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;

  if (args.length === 0) {
    const db = new DuckDBClient(dbPath);
    db.initSchema();
    const realOpen = fetchOpenTrades(db);
    const arena = existsSync(arenaPath) ? loadSandboxArena(arenaPath) : null;
    const activeAlerts = loadAlerts(alertsPath).filter((a) => a.status === "ACTIVE");

    const uniqueSet = new Set<string>();
    const sections: Array<{ heading: string; items: Array<{ sym: string; detail: string }> }> = [];

    if (realOpen.length > 0) {
      const items = realOpen.map((t) => {
        const sym = normalizeNseSymbol(t.symbol);
        uniqueSet.add(sym);
        return { sym, detail: `SL ${fmtInr(t.stop_loss)} | Tgt ${fmtInr(t.target)}` };
      });
      sections.push({ heading: "💎 <b>Real OPEN</b>", items });
    }

    if (arena) {
      for (const key of ALL_STRATEGY_IDS) {
        const open = arena.tracks[key].portfolio.open_positions;
        if (open.length === 0) continue;
        const items = open.map((pos) => {
          const sym = normalizeNseSymbol(pos.symbol);
          uniqueSet.add(sym);
          return { sym, detail: `SL ${fmtInr(pos.stop_loss)} | Tgt ${fmtInr(pos.target)}` };
        });
        sections.push({
          heading: `${STRATEGY_BADGES[key]} <b>${escHtml(STRATEGY_LABELS[key])}</b>`,
          items,
        });
      }
    }

    if (activeAlerts.length > 0) {
      const items = activeAlerts.map((a) => {
        const sym = normalizeNseSymbol(a.symbol);
        uniqueSet.add(sym);
        return { sym, detail: `${a.condition} ${fmtInr(a.price)}` };
      });
      sections.push({ heading: "⚪ <b>Active Alerts</b>", items });
    }

    const uniqueSyms = Array.from(uniqueSet);
    if (uniqueSyms.length === 0) {
      return (
        "<b>👀 Watched Prices (0 unique symbols)</b>\n" +
        "No open Real/Arena positions or active alerts right now.\n" +
        "Add manual watch: <code>/watch RELIANCE ABOVE 1340 1280 1510</code>"
      );
    }

    const ltpMap = await resolveLtpMap(uniqueSyms, deps);
    const lines = [`<b>👀 Watched Unique Symbols</b> (${uniqueSyms.length})`];
    for (const sec of sections) {
      lines.push(`\n${sec.heading}`);
      for (const item of sec.items) {
        const ltp = ltpMap[item.sym];
        const ltpStr = ltp !== undefined ? fmtInr(ltp) : "LTP N/A";
        lines.push(`  • <b>${escHtml(item.sym)}</b> ${ltpStr} | ${escHtml(item.detail)}`);
      }
    }
    return lines.join("\n");
  }

  if (args.length < 3) {
    return (
      "Usage: <code>/watch</code> (list real+Arena unique watched prices)\n" +
      "Or: <code>/watch SYMBOL ABOVE|BELOW|STOP_LOSS|TARGET PRICE [SL] [TARGET]</code>\n" +
      "Example: <code>/watch RELIANCE ABOVE 1340 1280 1510</code>"
    );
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
    alertsPath,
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

function parseClosedNotesPnl(notes: string): {
  exitPriceStr: string;
  pnl: number | null;
  rMultStr: string | null;
} {
  const exitMatch = notes.match(/(?:Exit ₹|@ )(\d+(?:\.\d+)?)/i);
  const netMatch = notes.match(/Net ([+-])₹(\d+(?:\.\d+)?)/i);
  const legacyMatch = notes.match(/PnL\s*([+-]?\d+(?:\.\d+)?)/i);
  const rMatch = notes.match(/([+-]?\d+(?:\.\d+)?)R/i);

  let pnl: number | null = null;
  if (netMatch) {
    pnl = Number(netMatch[2]) * (netMatch[1] === "-" ? -1 : 1);
  } else if (legacyMatch) {
    pnl = Number(legacyMatch[1]);
  }
  return {
    exitPriceStr: exitMatch ? `₹${Number(exitMatch[1]).toFixed(2)}` : "N/A",
    pnl: pnl !== null && Number.isFinite(pnl) ? round2(pnl) : null,
    rMultStr: rMatch ? `${Number(rMatch[1]) >= 0 ? "+" : ""}${Number(rMatch[1]).toFixed(2)}R` : null,
  };
}

function handleLogsTrade(deps: BotCommandDeps, limit: number = 5): string {
  const db = new DuckDBClient(deps.dbPath ?? DEFAULT_DB_PATH);
  db.initSchema();
  const rows = db.query<{
    trade_id: string;
    symbol: string;
    qty: number;
    entry_price: number;
    notes: string;
    updated_at: string;
  }>(
    `SELECT trade_id, symbol, qty, entry_price, COALESCE(notes, '') AS notes, CAST(updated_at AS VARCHAR) AS updated_at ` +
      `FROM trade_log WHERE status = 'CLOSED' ORDER BY updated_at DESC LIMIT ${Math.max(1, Math.trunc(limit))};`
  );

  if (rows.length === 0) {
    return (
      "<b>📒 Closed Personal Trades (0)</b>\n" +
      "No closed real trades yet. Log a mobile sell via <code>/addtrade SELL SYM EXIT_PRICE</code>."
    );
  }

  const lines = [`<b>📒 Closed Personal Trades</b> (last ${rows.length})`];
  for (const r of rows) {
    const parsed = parseClosedNotesPnl(String(r.notes));
    const pnlText =
      parsed.pnl !== null
        ? `<code>${parsed.pnl >= 0 ? "PROFIT" : "LOSS"}</code> <b>${fmtSignedInr(parsed.pnl)}</b>`
        : "<code>CLOSED</code>";
    lines.push(
      `\n  • ${pnlText} <b>${escHtml(r.symbol)}</b> ×${r.qty} ${fmtInr(Number(r.entry_price))}→${parsed.exitPriceStr}` +
        (parsed.rMultStr ? ` (${parsed.rMultStr})` : "") +
        `\n    ${escHtml(String(r.updated_at).slice(0, 16))}`
    );
  }
  return lines.join("\n");
}

function handleLogTrade(args: string[], deps: BotCommandDeps): string {
  if (args.length < 6) {
    return "Usage: <code>/addtrade BUY SYMBOL QTY ENTRY SL TARGET</code>\nExample: <code>/addtrade BUY SBIN 5 500 480 550</code>";
  }
  const [rawSide, rawSym, rawQty, rawEntry, rawSl, rawTgt] = args;
  const side = rawSide.trim().toUpperCase();
  if (side !== "BUY") {
    return "Use <code>/addtrade BUY ...</code> to open or <code>/addtrade SELL SYMBOL EXIT_PRICE</code> to close.";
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
      `(${sqlLiteral(tradeId)}, ${sqlLiteral(symbol)}, 'BUY', ${qty}, ${entry}, ${sl}, ${target}, 'OPEN', 'Mobile BUY via Telegram', TIMESTAMP ${sqlLiteral(ts)});`
  );

  return [
    `<b>✅ Open Trade Logged</b>`,
    `ID: <code>${escHtml(tradeId)}</code>`,
    `<b>${escHtml(symbol)}</b> — ${qty} qty @ ${fmtInr(entry)} | SL ${fmtInr(sl)} | Tgt ${fmtInr(target)}`,
  ].join("\n");
}

async function handleCloseTrade(args: string[], deps: BotCommandDeps): Promise<string> {
  if (args.length < 2) {
    return "Usage: <code>/addtrade SELL SYMBOL EXIT_PRICE</code>\nExample: <code>/addtrade SELL SBIN 550</code>";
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
  const grossPnl = round2(pos.qty * (exitPrice - pos.entry_price));
  const fees = calculateZerodhaCncRoundTrip(pos.qty * pos.entry_price, pos.qty * exitPrice).total_charges_inr;
  const netPnl = round2(grossPnl - fees);
  const risk = Math.max(0.01, (pos.entry_price - pos.stop_loss) * pos.qty);
  const rMult = round2(pos.entry_price > pos.stop_loss ? netPnl / risk : 0);
  const exitDate = deps.asOfDate ?? getIstParts().date;
  const daysHeld = countTradingDaysHeld(pos.entry_date, exitDate);
  const breadth = computeMarketBreadth(db);
  const ts = getIstParts().iso.replace("T", " ").slice(0, 19);
  const summaryNote =
    `Exit ₹${exitPrice.toFixed(2)} | Net ${fmtSignedInr(netPnl)} | Gross ${fmtSignedInr(grossPnl)} | ` +
    `Fees ₹${fees.toFixed(2)} | ${rMult.toFixed(2)}R | Mobile SELL`;

  db.execute(
    `UPDATE trade_log SET status = 'CLOSED', notes = ${sqlLiteral(summaryNote)}, updated_at = TIMESTAMP ${sqlLiteral(ts)} WHERE trade_id = ${sqlLiteral(pos.trade_id)};`
  );

  const pmEntry = await generateAndLogTradePostMortem({
    symbol: pos.symbol,
    source: "REAL",
    qty: pos.qty,
    entryDate: pos.entry_date,
    exitDate,
    entryPrice: pos.entry_price,
    exitPrice,
    netPnlInr: netPnl,
    rMultiple: rMult,
    daysHeld,
    exitReason: "MANUAL_EXIT",
    regime: breadth.regime,
    journalPath: deps.journalPath ?? DEFAULT_JOURNAL_PATH,
    geminiFn: deps.skipAi
      ? async () => ({ ok: false, text: "", latency_ms: 0, model: "disabled" })
      : deps.geminiFn,
  });

  const tag = netPnl >= 0 ? "PROFIT" : "LOSS";
  return [
    `<b>✅ Trade Closed (${escHtml(pos.symbol)})</b>`,
    `Qty: ${pos.qty} | Entry: ${fmtInr(pos.entry_price)} → Exit: ${fmtInr(exitPrice)}`,
    `Result: <code>${tag}</code> <b>${fmtSignedInr(netPnl)}</b> (Gross ${fmtSignedInr(grossPnl)}, Fees ₹${fees.toFixed(2)}, ${rMult >= 0 ? "+" : ""}${rMult.toFixed(2)}R)`,
    `<i>📓 Post-mortem logged to journal.yaml (${escHtml(pmEntry.decision)}).</i>`,
  ].join("\n");
}

async function handleAddTrade(args: string[], deps: BotCommandDeps): Promise<string> {
  const side = args[0]?.trim().toUpperCase();
  if (side === "BUY") {
    return handleLogTrade(args, deps);
  }
  if (side === "SELL") {
    return handleCloseTrade(args.slice(1), deps);
  }
  return (
    "Usage:\n" +
    "• <code>/addtrade BUY SYMBOL QTY ENTRY SL TARGET</code>\n" +
    "• <code>/addtrade SELL SYMBOL EXIT_PRICE</code>\n" +
    "Example: <code>/addtrade BUY SBIN 5 500 480 550</code>"
  );
}

async function handleBuyTrade(args: string[], deps: BotCommandDeps): Promise<string> {
  if (args.length === 0) {
    return (
      "Usage:\n" +
      "• <code>/buytrade SYMBOL [ENTRY SL TARGET]</code>\n" +
      "• <code>/buytrade confirm TOKEN</code>\n" +
      "Example: <code>/buytrade SBIN</code> or <code>/buytrade SBIN 500 480 550</code>"
    );
  }

  const sub = args[0].trim().toLowerCase();
  if (sub === "cancel" && args[1]) {
    const tok = args[1].trim().toUpperCase();
    return pendingOrders.delete(tok)
      ? `🛑 Cancelled pending BUY confirmation <code>${escHtml(tok)}</code>.`
      : `No pending order token <code>${escHtml(tok)}</code> found.`;
  }
  if (sub === "confirm" && args[1]) {
    pruneExpiredPendingOrders();
    const tok = args[1].trim().toUpperCase();
    const pending = pendingOrders.get(tok);
    if (!pending || pending.side !== "BUY") {
      return `Pending BUY token <code>${escHtml(tok)}</code> not found or expired (5m TTL). Run <code>/buytrade SYMBOL</code> again.`;
    }
    const ip = await checkStaticIpSafe(deps);
    if (!ip.ok) {
      pendingOrders.delete(tok);
      return (
        `⚠️ <b>Static IP Mismatch</b> (<code>${escHtml(ip.current_ip)}</code>)\n` +
        `Blocked live Kite order for <b>${escHtml(pending.symbol)}</b>. Place manually on Kite mobile and log via:\n` +
        `<code>/addtrade BUY ${escHtml(pending.symbol.replace(/\.NS$/, ""))} ${pending.qty} ${pending.price} ${pending.stopLoss} ${pending.target}</code>`
      );
    }
    pendingOrders.delete(tok);
    const out = deps.runLiveOrderFn
      ? await deps.runLiveOrderFn(pending.prompt)
      : await executeLiveOrderViaAgy(pending.prompt);
    return `<b>🟢 Live BUY Execution (${escHtml(pending.symbol)})</b>\n<pre>${escHtml(out)}</pre>`;
  }

  const symbol = normalizeNseSymbol(args[0]);
  const db = new DuckDBClient(deps.dbPath ?? DEFAULT_DB_PATH);
  db.initSchema();
  const openCount = countOpenPositions(db);
  const snapshot = readKiteSnapshot(deps.kiteSnapshotPath ?? DEFAULT_KITE_SNAPSHOT_PATH);
  const availableCashInr = snapshot?.available_cash_inr ?? TOTAL_CAPITAL_INR;

  let entryPrice: number;
  let stopLoss: number;
  let target: number | null;
  if (args.length >= 3) {
    entryPrice = Number(args[1]);
    stopLoss = Number(args[2]);
    target = args[3] !== undefined ? Number(args[3]) : round2(entryPrice + 2.6 * (entryPrice - stopLoss));
  } else {
    const candles = loadCandlesBySymbol(db, [symbol]).get(symbol) ?? [];
    const ltpMap = await resolveLtpMap([symbol], deps);
    const liveLtp = ltpMap[symbol];
    const ticket = buildDeterministicSwingTicket({
      symbol,
      candles,
      openPositionsCount: openCount,
      availableCashInr,
    });
    if (!ticket) {
      return `Insufficient candle history for <b>${escHtml(symbol)}</b>. Pass explicit levels: <code>/buytrade ${escHtml(symbol.replace(/\.NS$/, ""))} ENTRY SL TARGET</code>`;
    }
    entryPrice = liveLtp ?? ticket.close;
    stopLoss = ticket.stop_loss;
    const riskPerShare = entryPrice - stopLoss;
    target = riskPerShare > 0 ? round2(entryPrice + 2.6 * riskPerShare) : ticket.target;
  }

  if (!Number.isFinite(entryPrice) || !Number.isFinite(stopLoss) || entryPrice <= 0) {
    return "Invalid entry or stop-loss price.";
  }

  const sizing = calculatePositionSize({
    symbol,
    entryPrice,
    stopLoss,
    target,
    openPositionsCount: openCount,
    availableCashInr,
  });
  if (!sizing.approved) {
    return `<b>❌ BUY Rejected (${escHtml(symbol)})</b>\n${escHtml(sizing.reason)}`;
  }

  const ip = await checkStaticIpSafe(deps);
  const finalTarget = sizing.target ?? round2(entryPrice + 2.6 * (entryPrice - stopLoss));
  if (!ip.ok) {
    return [
      `⚠️ <b>Static IP Mismatch — Phone BUY Ticket</b>`,
      `Action: <b>BUY ${escHtml(symbol)}</b> (${sizing.qty} CNC) @ <b>${fmtInr(sizing.entry_price)}</b>`,
      `GTT SL: ${fmtInr(sizing.stop_loss)} | GTT Target: ${fmtInr(finalTarget)} (Net 1:${sizing.net_risk_reward_ratio?.toFixed(2) ?? "-"})`,
      `Max Risk: <b>${fmtInr(sizing.max_risk_inr)}</b> | Est. Fees: ~${fmtInr(sizing.estimated_charges_inr)}`,
      `IP Check: <code>${escHtml(ip.current_ip)}</code> != <code>${escHtml(ip.expected_ip ?? "UNSET")}</code>`,
      `Place on Kite mobile and record fill:\n<code>/addtrade BUY ${escHtml(symbol.replace(/\.NS$/, ""))} ${sizing.qty} ${sizing.entry_price} ${sizing.stop_loss} ${finalTarget}</code>`,
    ].join("\n");
  }

  const token = createOrderToken("B");
  const prompt =
    `User confirmed real CNC BUY from Telegram: ${symbol}, qty=${sizing.qty}, limit_price=${sizing.entry_price}, ` +
    `stop_loss=${sizing.stop_loss}, target=${finalTarget}. ` +
    `First run bun run scripts/check_ip.ts --strict; if mismatch STOP immediately. ` +
    `If static IP matches, verify Kite cash margin & open positions via Kite MCP, place CNC limit BUY + GTT stop-loss/target, ` +
    `verify in orders/holdings, and return exact order status.`;

  pendingOrders.set(token, {
    token,
    side: "BUY",
    symbol,
    qty: sizing.qty,
    price: sizing.entry_price,
    stopLoss: sizing.stop_loss,
    target: finalTarget,
    prompt,
    expiresAtMs: Date.now() + PENDING_ORDER_TTL_MS,
  });

  return [
    `✅ <b>Static IP Connected — CONFIRMATION REQUIRED (BUY)</b>`,
    `Symbol: <b>${escHtml(symbol)}</b> | Qty: <b>${sizing.qty}</b> CNC @ <b>${fmtInr(sizing.entry_price)}</b>`,
    `GTT SL: ${fmtInr(sizing.stop_loss)} | GTT Target: ${fmtInr(finalTarget)} (Net 1:${sizing.net_risk_reward_ratio?.toFixed(2) ?? "-"})`,
    `Max Risk: <b>${fmtInr(sizing.max_risk_inr)}</b> | Est. Fees: ~${fmtInr(sizing.estimated_charges_inr)}`,
    `\nReply within 5 mins to execute via Kite MCP:\n<code>/buytrade confirm ${token}</code>\nOr cancel: <code>/buytrade cancel ${token}</code>`,
  ].join("\n");
}

async function handleSellTrade(args: string[], deps: BotCommandDeps): Promise<string> {
  if (args.length === 0) {
    return (
      "Usage:\n" +
      "• <code>/selltrade SYMBOL [EXIT_PRICE]</code>\n" +
      "• <code>/selltrade confirm TOKEN</code>\n" +
      "Example: <code>/selltrade SBIN</code>"
    );
  }

  const sub = args[0].trim().toLowerCase();
  if (sub === "cancel" && args[1]) {
    const tok = args[1].trim().toUpperCase();
    return pendingOrders.delete(tok)
      ? `🛑 Cancelled pending SELL confirmation <code>${escHtml(tok)}</code>.`
      : `No pending order token <code>${escHtml(tok)}</code> found.`;
  }
  if (sub === "confirm" && args[1]) {
    pruneExpiredPendingOrders();
    const tok = args[1].trim().toUpperCase();
    const pending = pendingOrders.get(tok);
    if (!pending || pending.side !== "SELL") {
      return `Pending SELL token <code>${escHtml(tok)}</code> not found or expired (5m TTL). Run <code>/selltrade SYMBOL</code> again.`;
    }
    const ip = await checkStaticIpSafe(deps);
    if (!ip.ok) {
      pendingOrders.delete(tok);
      return (
        `⚠️ <b>Static IP Mismatch</b> (<code>${escHtml(ip.current_ip)}</code>)\n` +
        `Blocked live Kite order for <b>${escHtml(pending.symbol)}</b>. Sell on Kite mobile and log via:\n` +
        `<code>/addtrade SELL ${escHtml(pending.symbol.replace(/\.NS$/, ""))} ${pending.price}</code>`
      );
    }
    pendingOrders.delete(tok);
    const out = deps.runLiveOrderFn
      ? await deps.runLiveOrderFn(pending.prompt)
      : await executeLiveOrderViaAgy(pending.prompt);
    return `<b>🔴 Live SELL Execution (${escHtml(pending.symbol)})</b>\n<pre>${escHtml(out)}</pre>`;
  }

  const symbol = normalizeNseSymbol(args[0]);
  const db = new DuckDBClient(deps.dbPath ?? DEFAULT_DB_PATH);
  db.initSchema();
  const open = fetchOpenTrades(db).filter((t) => t.symbol === symbol);
  if (open.length === 0) {
    return `No OPEN real position found for <b>${escHtml(symbol)}</b>.`;
  }
  const pos = open[0];
  const explicitPx = args[1] !== undefined ? Number(args[1]) : null;
  const ltpMap =
    explicitPx !== null && Number.isFinite(explicitPx) && explicitPx > 0
      ? { [symbol]: explicitPx }
      : await resolveLtpMap([symbol], deps);
  const ltp = ltpMap[symbol] ?? pos.entry_price;

  const asOfDate = deps.asOfDate ?? getIstParts().date;
  const guard = evaluateHoldGuard(pos, ltp, asOfDate);
  if (guard.action === "HOLD_MIN_WINDOW") {
    return [
      `🛡️ <b>Blocked by 3-Day Min Hold Guard (${escHtml(symbol)})</b>`,
      `Held: <b>${guard.trading_days_held}/3</b> trading days | LTP ${fmtInr(ltp)} &gt; SL ${fmtInr(pos.stop_loss)}`,
      escHtml(guard.reason),
    ].join("\n");
  }

  const gross = round2((ltp - pos.entry_price) * pos.qty);
  const fees = calculateZerodhaCncRoundTrip(pos.qty * pos.entry_price, pos.qty * ltp).total_charges_inr;
  const estNet = round2(gross - fees);
  const ip = await checkStaticIpSafe(deps);
  if (!ip.ok) {
    return [
      `⚠️ <b>Static IP Mismatch — Phone SELL Ticket</b>`,
      `Action: <b>SELL ${escHtml(symbol)}</b> (${pos.qty} CNC) @ ~<b>${fmtInr(ltp)}</b>`,
      `Est. Net P&amp;L: <b>${fmtSignedInr(estNet)}</b> (Fees ₹${fees.toFixed(2)}, ${guard.trading_days_held}d) [<code>${escHtml(guard.action)}</code>]`,
      `IP Check: <code>${escHtml(ip.current_ip)}</code> != <code>${escHtml(ip.expected_ip ?? "UNSET")}</code>`,
      `Sell on Kite mobile and record fill:\n<code>/addtrade SELL ${escHtml(symbol.replace(/\.NS$/, ""))} ${ltp.toFixed(2)}</code>`,
    ].join("\n");
  }

  const token = createOrderToken("S");
  const prompt =
    `User confirmed real CNC SELL from Telegram: ${symbol}, qty=${pos.qty}, target_limit=${ltp.toFixed(2)}, hold_action=${guard.action}. ` +
    `First run bun run scripts/check_ip.ts --strict; if mismatch STOP immediately. ` +
    `If static IP matches, verify Demat holdings via Kite MCP, place CNC SELL order (and cancel leftover GTTs for ${symbol}), ` +
    `verify execution in orders/holdings, and return exact order status.`;

  pendingOrders.set(token, {
    token,
    side: "SELL",
    symbol,
    qty: pos.qty,
    price: round2(ltp),
    stopLoss: pos.stop_loss,
    target: pos.target,
    prompt,
    expiresAtMs: Date.now() + PENDING_ORDER_TTL_MS,
  });

  return [
    `✅ <b>Static IP Connected — CONFIRMATION REQUIRED (SELL)</b>`,
    `Symbol: <b>${escHtml(symbol)}</b> | Qty: <b>${pos.qty}</b> CNC @ ~<b>${fmtInr(ltp)}</b>`,
    `Est. Net P&amp;L: <b>${fmtSignedInr(estNet)}</b> (Held ${guard.trading_days_held}d) [<code>${escHtml(guard.action)}</code>]`,
    `\nReply within 5 mins to execute via Kite MCP:\n<code>/selltrade confirm ${token}</code>\nOr cancel: <code>/selltrade cancel ${token}</code>`,
  ].join("\n");
}

function journalDecisionBadge(decision: string): string {
  const d = decision.toUpperCase();
  if (d.includes("WIN") || d.includes("PROFIT")) return "🟢";
  if (d.includes("LOSS") || d.includes("STOP")) return "🔴";
  if (d.includes("SKIP") || d.includes("REJECT")) return "🟠";
  if (d.includes("BUY") || d.includes("ENTRY") || d.includes("APPROVE")) return "🔵";
  if (d.includes("WATCH") || d.includes("HOLD")) return "🟡";
  return "⚪";
}

function formatJournalEntryBlock(e: {
  symbol: string;
  decision: string;
  timestamp: string;
  summary: string;
}): string {
  const badge = journalDecisionBadge(e.decision);
  const dateStr = e.timestamp.slice(0, 10);
  const m = e.summary.match(
    /^\[(SANDBOX|REAL)\]\s+\S+(?:\s+×(\d+))?\s+(\S+)\s+after\s+(\d+)d\s+\(([\d.]+)\s*->\s*([\d.]+),\s*Net\s*₹(-?[\d.]+),\s*(-?[\d.]+)R\)\.(?:\s*Lesson:\s*(.+))?$/
  );

  if (!m) {
    return (
      `\n${badge} <b>${escHtml(e.decision)}</b> (${escHtml(dateStr)})\n` +
      `  • <b>${escHtml(e.symbol)}</b> — ${escHtml(e.summary.slice(0, 140))}`
    );
  }

  const [, src, qty, reason, days, entryPx, exitPx, netPnlRaw, rRaw, lesson] = m;
  const netPnl = Number(netPnlRaw);
  const rVal = Number(rRaw);
  const qtyStr = qty ? ` ×${qty}` : "";
  const rStr = `${rVal >= 0 ? "+" : ""}${rVal.toFixed(2)}R`;
  const showReason =
    reason !== "TARGET_HIT" && reason !== "STOP_LOSS_EXIT" && reason !== "STOP_LOSS";
  const lines = [
    `\n${badge} <b>${escHtml(e.decision)}</b> · ${escHtml(src)} (${escHtml(dateStr)})`,
    `  • <b>${escHtml(e.symbol)}</b>${qtyStr}  <b>${fmtSignedInr(netPnl)}</b> (${rStr}, ${days}d)`,
    `    ₹${Number(entryPx).toFixed(0)}→₹${Number(exitPx).toFixed(0)}` +
      (showReason ? ` · <code>${escHtml(reason)}</code>` : ""),
  ];
  if (lesson && lesson.trim()) {
    lines.push(`    <i>${escHtml(lesson.trim().slice(0, 140))}</i>`);
  }
  return lines.join("\n");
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
    return "<b>📓 Trader Journal</b> (0)\n\n⚪ No matching entries yet.";
  }
  const lines = [`<b>📓 Trader Journal</b> (latest ${entries.length})`];
  for (const e of entries) {
    lines.push(formatJournalEntryBlock(e));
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
    `\n⏱ <b>Market &amp; Data</b>`,
    `  • IST Time: <code>${escHtml(formatIstDisplay(new Date()))}</code>`,
    `  • NSE Market: <b>${isNseMarketHours() ? "OPEN" : "CLOSED"}</b>`,
    `  • Watchlist: ${watchlistCount} | DuckDB: ${stats?.syms ?? 0} syms, ${stats?.rows ?? 0} bars`,
    `  • Range: <code>${escHtml(stats?.min_d ?? "N/A")}</code> → <code>${escHtml(stats?.max_d ?? "N/A")}</code>`,
    `  • Open Trades: ${openCount}/${MAX_OPEN_POSITIONS} | Active Alerts: ${activeAlerts}`,
    `\n🌐 <b>Network &amp; Power</b>`,
    `  • Static IP: <code>${escHtml(ipStr)}</code>`,
    `  • Local IP: <code>${escHtml(formatLocalIps(localIps))}</code>`,
    `  • Battery: ${batteryStr}`,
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
  const arenaOpenBreakout = getArenaOpenPositions(
    deps.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH,
    "breakout"
  );
  const openSymbols = Array.from(
    new Set([
      ...openTrades.map((t) => t.symbol),
      ...arenaOpenBreakout.map((p) => p.symbol),
    ])
  );
  const snapshot = readKiteSnapshot(deps.kiteSnapshotPath ?? DEFAULT_KITE_SNAPSHOT_PATH);
  const availableCashInr = snapshot?.available_cash_inr ?? TOTAL_CAPITAL_INR;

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
      "<code>/listtrade</code> (my holdings + Kite snapshot)\n" +
      "<code>/buytrade SBIN</code> | <code>/selltrade SBIN</code>\n" +
      "<code>/addtrade BUY SBIN 5 500 480 550</code>\n" +
      "<code>/arenatrade</code> | <code>/logsarena</code> | <code>/logstrade</code>\n" +
      "<code>/watch</code> (all watched unique syms) | <code>/alerts</code>"
  );
  return lines.join("\n");
}

export async function handleTelegramCommand(
  rawText: string,
  deps: BotCommandDeps = {}
): Promise<string> {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("/")) {
    return "Send a command like <code>/listtrade</code>, <code>/arenatrade</code>, <code>/watch</code>, or <code>/help</code>.";
  }

  const parts = trimmed.split(/\s+/);
  const cmd = parts[0].slice(1).split("@")[0].toLowerCase();
  const args = parts.slice(1);

  switch (cmd) {
    case "start":
    case "help":
      return handleHelp();
    case "listtrade":
    case "holdings":
    case "portfolio":
    case "h":
      return handleHoldings(args, deps);
    case "buytrade":
      return handleBuyTrade(args, deps);
    case "selltrade":
      return handleSellTrade(args, deps);
    case "addtrade":
      return handleAddTrade(args, deps);
    case "logstrade":
      return handleLogsTrade(deps, 5);
    case "arenatrade":
    case "arena": {
      const arenaPath = deps.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
      const syms = getAllArenaOpenSymbols(arenaPath);
      const ltpMap = await resolveLtpMap(syms, deps);
      return formatSandboxArenaHtml(ltpMap, deps.asOfDate ?? getIstParts().date, arenaPath);
    }
    case "logsarena":
      return formatArenaClosedLogsHtml(deps.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH, 5);
    case "arenatrades": {
      const arenaPath = deps.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
      const syms = getAllArenaOpenSymbols(arenaPath);
      const ltpMap = await resolveLtpMap(syms, deps);
      return formatSandboxArenaTradesHtml(ltpMap, deps.asOfDate ?? getIstParts().date, arenaPath);
    }
    case "sandbox":
    case "sbx": {
      if (deps.sandboxPath) {
        const sbx = loadSandboxPortfolio(deps.sandboxPath);
        const syms = sbx.open_positions.map((p) => p.symbol);
        const ltpMap = await resolveLtpMap(syms, deps);
        return formatSandboxSummaryHtml(ltpMap, deps.asOfDate ?? getIstParts().date, deps.sandboxPath);
      }
      const arenaPath = deps.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
      const syms = getAllArenaOpenSymbols(arenaPath);
      const ltpMap = await resolveLtpMap(syms, deps);
      return formatSandboxArenaHtml(ltpMap, deps.asOfDate ?? getIstParts().date, arenaPath);
    }
    case "sandboxtrades": {
      if (deps.sandboxPath) {
        const sbx = loadSandboxPortfolio(deps.sandboxPath);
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
      return formatArenaClosedLogsHtml(deps.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH, 5);
    }
    case "sandboxreset": {
      const sbxPath = deps.sandboxPath ?? DEFAULT_SANDBOX_PATH;
      const fresh = resetSandboxPortfolio(sbxPath);
      return `<b>🔄 Sandbox Reset</b>\nCapital reset to <b>${fmtInr(fresh.starting_capital_inr)}</b> (0 open, 0 closed).`;
    }
    case "arenareset": {
      const arenaPath = deps.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
      const fresh = resetSandboxArena(arenaPath);
      return `<b>🔄 ${ALL_STRATEGY_IDS.length}-Metric Arena Reset</b>\nAll ${ALL_STRATEGY_IDS.length} tracks reset to <b>${fmtInr(fresh.starting_capital_inr)}</b>.`;
    }
    case "preclose": {
      const res = deps.runPreCloseFn
        ? await deps.runPreCloseFn()
        : await runPreClosePipeline({
            dbPath: deps.dbPath,
            alertsPath: deps.alertsPath,
            watchlistPath: deps.watchlistPath,
            arenaPath: deps.arenaPath,
          });
      return `<b>⏰ Pre-Close Check Complete</b>\nDate: ${escHtml(res.as_of_date)} | Regime: <b>${escHtml(res.regime)}</b>`;
    }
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
      return handleLogTrade(["BUY", ...args.filter((a) => a.toUpperCase() !== "BUY")], deps);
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

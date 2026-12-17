import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type callGemini, type fetchStockNewsHeadlines } from "./ai_analyst.ts";
import { calculateZerodhaCncSellCharges } from "./charges.ts";
import {
  DEFAULT_DB_PATH,
  DEFAULT_SANDBOX_ARENA_PATH,
  DEFAULT_WATCHLIST_PATH,
  MAX_OPEN_POSITIONS,
  TOTAL_CAPITAL_INR,
  getIstParts,
} from "./common.ts";
import { DuckDBClient, loadCandlesBySymbol } from "./db.ts";
import { type DailyCandle, type ScanCandidate } from "./eod_scan.ts";
import { evaluateHoldGuard } from "./hold_guard.ts";
import { loadWatchlist } from "./ingest_eod.ts";
import { escHtml, fmtInr, fmtSignedInr, fmtSignedPct } from "./utils/format.ts";
import { writeJsonAtomic } from "./utils/fs.ts";
import { round2 } from "./utils/math.ts";
import {
  computeSandboxEquity,
  createInitialSandboxPortfolio,
  evaluatePortfolioExits,
  openPositionInPortfolio,
  recordDailyEquityInPortfolio,
  type SandboxClosedTrade,
  type SandboxOpenPosition,
  type SandboxPortfolio,
} from "./sandbox.ts";
import {
  STRATEGY_LABELS,
  getEnabledStrategyPlugins,
  isStrategyEnabled,
  type StrategyCycleContext,
  type StrategyId,
} from "./strategies/registry.ts";
import { computeMarketBreadth } from "../.agents/skills/market-breadth-analyzer/scripts/breadth.ts";

export type ArenaTrackKey = "breakout" | "pullback" | "gemini_research";

export interface ArenaTrackState {
  portfolio: SandboxPortfolio;
  peak_equity_inr: number;
  max_drawdown_inr: number;
}

export interface GeminiBuyLogPick {
  symbol: string;
  rank: number;
  decision: "BUY" | "WATCH" | "SKIP";
  confidence: number;
  news_summary: string;
  why_buy: string;
  entered: boolean;
}

export interface GeminiBuyLogEntry {
  date: string;
  regime: string;
  used_ai: boolean;
  shortlist_10: string[];
  picks: GeminiBuyLogPick[];
  fallback_reason?: string;
}

export interface GeminiSellLogEntry {
  date: string;
  symbol: string;
  days_held: number;
  ltp: number;
  unrealized_net_pnl_inr: number;
  regime: string;
  decision: "SELL" | "HOLD";
  confidence: number;
  trend_assessment: string;
  rationale: string;
}

export interface SandboxArena {
  started_at: string;
  updated_at: string;
  starting_capital_inr: number;
  tracks: Record<ArenaTrackKey, ArenaTrackState>;
  gemini_buy_logs: GeminiBuyLogEntry[];
  gemini_sell_logs: GeminiSellLogEntry[];
}

export interface ArenaTrackMetrics {
  track: ArenaTrackKey;
  label: string;
  equity_inr: number;
  net_return_inr: number;
  net_return_pct: number;
  cash_inr: number;
  open_count: number;
  closed_trades: number;
  wins: number;
  win_rate_pct: number;
  avg_r_multiple: number;
  max_drawdown_inr: number;
  total_charges_inr: number;
  exit_breakdown: Record<string, number>;
}

export interface GeminiReliabilitySummary {
  shortlist_runs: number;
  ai_buys_taken: number;
  ai_buys_closed: number;
  ai_buy_wins: number;
  ai_buy_win_rate_pct: number;
  sell_reviews_total: number;
  ai_sell_calls: number;
  ai_hold_calls: number;
  ai_sell_exits: number;
  ai_sell_avg_exit_pnl_inr: number;
  alpha_vs_breakout_inr: number;
  alpha_vs_pullback_inr: number;
  reliability_status: "COLLECTING_DATA" | "OUTPERFORMING" | "COMPETITIVE" | "UNDERPERFORMING";
}

export interface ArenaComparisonSummary {
  as_of_date: string;
  tracks: Record<ArenaTrackKey, ArenaTrackMetrics>;
  gemini_reliability: GeminiReliabilitySummary;
}

const emptyClosedByTrack = (): Record<ArenaTrackKey, SandboxClosedTrade[]> => ({
  breakout: [],
  pullback: [],
  gemini_research: [],
});


function createInitialTrackState(now: Date): ArenaTrackState {
  return {
    portfolio: createInitialSandboxPortfolio(now),
    peak_equity_inr: TOTAL_CAPITAL_INR,
    max_drawdown_inr: 0,
  };
}

export function createInitialSandboxArena(now: Date = new Date()): SandboxArena {
  const ist = getIstParts(now);
  return {
    started_at: ist.iso,
    updated_at: ist.iso,
    starting_capital_inr: TOTAL_CAPITAL_INR,
    tracks: {
      breakout: createInitialTrackState(now),
      pullback: createInitialTrackState(now),
      gemini_research: createInitialTrackState(now),
    },
    gemini_buy_logs: [],
    gemini_sell_logs: [],
  };
}

export function loadSandboxArena(
  arenaPath: string = DEFAULT_SANDBOX_ARENA_PATH
): SandboxArena {
  if (!existsSync(arenaPath)) {
    const fresh = createInitialSandboxArena();
    saveSandboxArena(fresh, arenaPath);
    return fresh;
  }
  return JSON.parse(readFileSync(arenaPath, "utf-8")) as SandboxArena;
}

export function saveSandboxArena(
  arena: SandboxArena,
  arenaPath: string = DEFAULT_SANDBOX_ARENA_PATH
): void {
  arena.updated_at = getIstParts().iso;
  writeJsonAtomic(arenaPath, arena);
}

export function resetSandboxArena(
  arenaPath: string = DEFAULT_SANDBOX_ARENA_PATH
): SandboxArena {
  const fresh = createInitialSandboxArena();
  saveSandboxArena(fresh, arenaPath);
  return fresh;
}

function updateTrackEquityAndDrawdown(
  state: ArenaTrackState,
  ltpMap: Record<string, number>,
  asOfDate: string
): void {
  recordDailyEquityInPortfolio(state.portfolio, ltpMap, asOfDate);
  const eq = computeSandboxEquity(state.portfolio, ltpMap).total_equity_inr;
  if (eq > state.peak_equity_inr) {
    state.peak_equity_inr = round2(eq);
  }
  const dd = round2(Math.max(0, state.peak_equity_inr - eq));
  if (dd > state.max_drawdown_inr) {
    state.max_drawdown_inr = dd;
  }
}

export function computeTrackMetrics(
  key: ArenaTrackKey,
  state: ArenaTrackState,
  ltpMap: Record<string, number> = {}
): ArenaTrackMetrics {
  const p = state.portfolio;
  const eq = computeSandboxEquity(p, ltpMap);
  const netReturnInr = round2(eq.total_equity_inr - p.starting_capital_inr);
  const netReturnPct = round2((netReturnInr / p.starting_capital_inr) * 100);
  const wins = p.closed_trades.filter((t) => t.net_pnl_inr > 0).length;
  const winRate = p.closed_trades.length
    ? round2((wins / p.closed_trades.length) * 100)
    : 0;
  const avgR = p.closed_trades.length
    ? round2(
        p.closed_trades.reduce((sum, t) => sum + t.r_multiple, 0) / p.closed_trades.length
      )
    : 0;

  const exitBreakdown: Record<string, number> = {};
  for (const t of p.closed_trades) {
    exitBreakdown[t.exit_reason] = (exitBreakdown[t.exit_reason] ?? 0) + 1;
  }

  return {
    track: key,
    label: STRATEGY_LABELS[key],
    equity_inr: eq.total_equity_inr,
    net_return_inr: netReturnInr,
    net_return_pct: netReturnPct,
    cash_inr: p.cash_inr,
    open_count: p.open_positions.length,
    closed_trades: p.closed_trades.length,
    wins,
    win_rate_pct: winRate,
    avg_r_multiple: avgR,
    max_drawdown_inr: state.max_drawdown_inr,
    total_charges_inr: p.total_charges_inr,
    exit_breakdown: exitBreakdown,
  };
}

export function computeArenaComparison(
  arena: SandboxArena,
  ltpMap: Record<string, number> = {},
  asOfDate: string = getIstParts().date
): ArenaComparisonSummary {
  const breakout = computeTrackMetrics("breakout", arena.tracks.breakout, ltpMap);
  const pullback = computeTrackMetrics("pullback", arena.tracks.pullback, ltpMap);
  const gemini = computeTrackMetrics("gemini_research", arena.tracks.gemini_research, ltpMap);

  const geminiClosed = arena.tracks.gemini_research.portfolio.closed_trades;
  const aiSellTrades = geminiClosed.filter((t) => t.exit_reason === "AI_SELL_TREND");
  const aiSellAvgExitPnl = aiSellTrades.length
    ? round2(aiSellTrades.reduce((s, t) => s + t.net_pnl_inr, 0) / aiSellTrades.length)
    : 0;

  const shortlistRuns = arena.gemini_buy_logs.filter((l) => l.used_ai).length;
  const aiBuysTaken = arena.gemini_buy_logs.reduce(
    (sum, l) => sum + l.picks.filter((p) => p.entered).length,
    0
  );
  const aiSellCalls = arena.gemini_sell_logs.filter((l) => l.decision === "SELL").length;
  const aiHoldCalls = arena.gemini_sell_logs.filter((l) => l.decision === "HOLD").length;

  const alphaVsBreakout = round2(gemini.equity_inr - breakout.equity_inr);
  const alphaVsPullback = round2(gemini.equity_inr - pullback.equity_inr);

  let reliabilityStatus: GeminiReliabilitySummary["reliability_status"] = "COLLECTING_DATA";
  if (gemini.closed_trades >= 5) {
    if (alphaVsBreakout > 0 && alphaVsPullback > 0) {
      reliabilityStatus = "OUTPERFORMING";
    } else if (alphaVsBreakout >= -100 || alphaVsPullback >= -100) {
      reliabilityStatus = "COMPETITIVE";
    } else {
      reliabilityStatus = "UNDERPERFORMING";
    }
  }

  return {
    as_of_date: asOfDate,
    tracks: {
      breakout,
      pullback,
      gemini_research: gemini,
    },
    gemini_reliability: {
      shortlist_runs: shortlistRuns,
      ai_buys_taken: aiBuysTaken,
      ai_buys_closed: gemini.closed_trades,
      ai_buy_wins: gemini.wins,
      ai_buy_win_rate_pct: gemini.win_rate_pct,
      sell_reviews_total: arena.gemini_sell_logs.length,
      ai_sell_calls: aiSellCalls,
      ai_hold_calls: aiHoldCalls,
      ai_sell_exits: aiSellTrades.length,
      ai_sell_avg_exit_pnl_inr: aiSellAvgExitPnl,
      alpha_vs_breakout_inr: alphaVsBreakout,
      alpha_vs_pullback_inr: alphaVsPullback,
      reliability_status: reliabilityStatus,
    },
  };
}

/**
 * Updates enabled parallel sandbox tracks on EOD via the Strategy Registry:
 * 1) Breakout
 * 2) Pullback in Uptrend
 * 3) Gemini 10-Stock Shortlist + Follow-Up News Q&A + AI Sell/Hold Trend Advisor
 */
export async function runSandboxArenaEodCycle(params: {
  candlesBySymbol: Map<string, DailyCandle[]>;
  ltpMap: Record<string, number>;
  breadth: { regime: string; pct_above_20dma: number; pct_above_50dma: number; as_of_date: string | null };
  breakoutCandidates: ScanCandidate[];
  pullbackCandidates: ScanCandidate[];
  arenaPath?: string;
  journalPath?: string;
  skipAi?: boolean;
  newsBySymbol?: Record<string, string[]>;
  geminiFn?: typeof callGemini;
  fetchNewsFn?: typeof fetchStockNewsHeadlines;
  enabledStrategies?: readonly StrategyId[] | string;
}): Promise<{
  arena: SandboxArena;
  summary: ArenaComparisonSummary;
  opened_today: Record<ArenaTrackKey, number>;
  closed_today: Record<ArenaTrackKey, number>;
  closed_trades_by_track: Record<ArenaTrackKey, SandboxClosedTrade[]>;
}> {
  const arenaPath = params.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
  const asOfDate = params.breadth.as_of_date ?? getIstParts().date;
  const arena = loadSandboxArena(arenaPath);
  const allowEntries =
    params.breadth.regime !== "DEFENSIVE" && params.breadth.regime !== "NO_DATA";

  const ctx: StrategyCycleContext = {
    asOfDate,
    allowEntries,
    candlesBySymbol: params.candlesBySymbol,
    ltpMap: params.ltpMap,
    breadth: params.breadth,
    breakoutCandidates: params.breakoutCandidates,
    pullbackCandidates: params.pullbackCandidates,
    journalPath: params.journalPath,
    skipAi: params.skipAi,
    newsBySymbol: params.newsBySymbol,
    geminiFn: params.geminiFn,
    fetchNewsFn: params.fetchNewsFn,
    geminiBuyLogs: arena.gemini_buy_logs,
    geminiSellLogs: arena.gemini_sell_logs,
  };

  const openedToday: Record<ArenaTrackKey, number> = {
    breakout: 0,
    pullback: 0,
    gemini_research: 0,
  };
  const closedToday: Record<ArenaTrackKey, number> = {
    breakout: 0,
    pullback: 0,
    gemini_research: 0,
  };
  const closedTradesByTrack = emptyClosedByTrack();

  const plugins = getEnabledStrategyPlugins(params.enabledStrategies);
  for (const plugin of plugins) {
    const trackState = arena.tracks[plugin.id];
    const exits = await plugin.runExits(trackState, ctx);
    closedTradesByTrack[plugin.id] = exits;
    closedToday[plugin.id] = exits.length;
    openedToday[plugin.id] = await plugin.runEntries(trackState, ctx);
    updateTrackEquityAndDrawdown(trackState, params.ltpMap, asOfDate);
  }

  saveSandboxArena(arena, arenaPath);
  const summary = computeArenaComparison(arena, params.ltpMap, asOfDate);

  return {
    arena,
    summary,
    opened_today: openedToday,
    closed_today: closedToday,
    closed_trades_by_track: closedTradesByTrack,
  };
}

/** Returns open positions for a given Arena track (`breakout` by default). */
export function getArenaOpenPositions(
  arenaPath: string = DEFAULT_SANDBOX_ARENA_PATH,
  track: ArenaTrackKey = "breakout"
): SandboxOpenPosition[] {
  return loadSandboxArena(arenaPath).tracks[track].portfolio.open_positions;
}

/** Returns unique open symbols across all 3 Arena tracks. */
export function getAllArenaOpenSymbols(
  arenaPath: string = DEFAULT_SANDBOX_ARENA_PATH
): string[] {
  const arena = loadSandboxArena(arenaPath);
  return Array.from(
    new Set([
      ...arena.tracks.breakout.portfolio.open_positions.map((p) => p.symbol),
      ...arena.tracks.pullback.portfolio.open_positions.map((p) => p.symbol),
      ...arena.tracks.gemini_research.portfolio.open_positions.map((p) => p.symbol),
    ])
  );
}

/**
 * Runs intraday / pre-close alert exits & entries directly on Arena Track 1 (`breakout`),
 * unifying Breakout + AI Filter + Intraday triggers into the 3-Metric Arena.
 */
export function runArenaBreakoutIntradayCycle(params: {
  ltpMap: Record<string, number>;
  entries?: Array<{
    symbol: string;
    entryPrice: number;
    stopLoss: number;
    target: number;
    notes?: string;
  }>;
  asOfDate?: string;
  arenaPath?: string;
  enabledStrategies?: readonly StrategyId[] | string;
}): {
  closed_trades: SandboxClosedTrade[];
  closed_by_track: Record<ArenaTrackKey, SandboxClosedTrade[]>;
  opened_positions: SandboxOpenPosition[];
  arena: SandboxArena;
} {
  const arenaPath = params.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
  const asOfDate = params.asOfDate ?? getIstParts().date;
  const arena = loadSandboxArena(arenaPath);
  const closedByTrack = emptyClosedByTrack();
  const allClosed: SandboxClosedTrade[] = [];
  let changed = false;

  for (const key of ["breakout", "pullback", "gemini_research"] as const) {
    if (!isStrategyEnabled(key, params.enabledStrategies)) continue;
    const trackState = arena.tracks[key];
    const exitRes = evaluatePortfolioExits(trackState.portfolio, {
      ltpMap: params.ltpMap,
      asOfDate,
    });
    if (exitRes.closed_trades.length > 0) {
      closedByTrack[key] = exitRes.closed_trades;
      allClosed.push(...exitRes.closed_trades);
      updateTrackEquityAndDrawdown(trackState, params.ltpMap, asOfDate);
      changed = true;
    }
  }

  const openedPositions: SandboxOpenPosition[] = [];
  if (isStrategyEnabled("breakout", params.enabledStrategies)) {
    const trackState = arena.tracks.breakout;
    for (const entry of params.entries ?? []) {
      if (trackState.portfolio.open_positions.length >= MAX_OPEN_POSITIONS) break;
      const openRes = openPositionInPortfolio(trackState.portfolio, {
        symbol: entry.symbol,
        entryPrice: entry.entryPrice,
        stopLoss: entry.stopLoss,
        target: entry.target,
        entryDate: asOfDate,
        notes: entry.notes,
        ltpMap: params.ltpMap,
      });
      if (openRes.opened && openRes.position) {
        openedPositions.push(openRes.position);
      }
    }
    if (openedPositions.length > 0) {
      updateTrackEquityAndDrawdown(trackState, params.ltpMap, asOfDate);
      changed = true;
    }
  }

  if (changed) {
    saveSandboxArena(arena, arenaPath);
  }

  return {
    closed_trades: allClosed,
    closed_by_track: closedByTrack,
    opened_positions: openedPositions,
    arena,
  };
}

/**
 * Pre-close (15:05 IST) exit check across enabled arena tracks, including Gemini Sell/Hold trend check.
 */
export async function runSandboxArenaPreCloseCycle(params: {
  candlesBySymbol: Map<string, DailyCandle[]>;
  ltpMap: Record<string, number>;
  breadth: { regime: string; pct_above_20dma: number; pct_above_50dma: number; as_of_date: string | null };
  asOfDate?: string;
  arenaPath?: string;
  skipAi?: boolean;
  geminiFn?: typeof callGemini;
  fetchNewsFn?: typeof fetchStockNewsHeadlines;
  enabledStrategies?: readonly StrategyId[] | string;
}): Promise<{
  closed_today: Record<ArenaTrackKey, number>;
  closed_trades_by_track: Record<ArenaTrackKey, SandboxClosedTrade[]>;
  summary: ArenaComparisonSummary;
}> {
  const arenaPath = params.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
  const asOfDate = params.asOfDate ?? getIstParts().date;
  const arena = loadSandboxArena(arenaPath);

  const ctx: StrategyCycleContext = {
    asOfDate,
    allowEntries: false,
    candlesBySymbol: params.candlesBySymbol,
    ltpMap: params.ltpMap,
    breadth: params.breadth,
    breakoutCandidates: [],
    pullbackCandidates: [],
    skipAi: params.skipAi,
    geminiFn: params.geminiFn,
    fetchNewsFn: params.fetchNewsFn,
    geminiBuyLogs: arena.gemini_buy_logs,
    geminiSellLogs: arena.gemini_sell_logs,
  };

  const closedToday: Record<ArenaTrackKey, number> = {
    breakout: 0,
    pullback: 0,
    gemini_research: 0,
  };
  const closedTradesByTrack = emptyClosedByTrack();

  const plugins = getEnabledStrategyPlugins(params.enabledStrategies);
  for (const plugin of plugins) {
    const exits = await plugin.runExits(arena.tracks[plugin.id], ctx);
    closedTradesByTrack[plugin.id] = exits;
    closedToday[plugin.id] = exits.length;
  }

  saveSandboxArena(arena, arenaPath);
  return {
    closed_today: closedToday,
    closed_trades_by_track: closedTradesByTrack,
    summary: computeArenaComparison(arena, params.ltpMap, asOfDate),
  };
}

/** Formats the 3-metric Sandbox Arena comparison, open holdings per track, and Gemini reliability scorecard. */
export function formatSandboxArenaHtml(
  ltpMap: Record<string, number> = {},
  asOfDate: string = getIstParts().date,
  arenaPath: string = DEFAULT_SANDBOX_ARENA_PATH
): string {
  const arena = loadSandboxArena(arenaPath);
  const cmp = computeArenaComparison(arena, ltpMap, asOfDate);
  const ordered: ArenaTrackMetrics[] = [
    cmp.tracks.breakout,
    cmp.tracks.pullback,
    cmp.tracks.gemini_research,
  ].sort((a, b) => b.equity_inr - a.equity_inr);

  const lines = [
    `<b>🏟️ 3-Metric Arena Holdings &amp; Scores</b> (${escHtml(asOfDate)})`,
    `<i>₹5,000 each | Exact Zerodha CNC fees | 3–15d hold</i>`,
  ];

  for (const m of ordered) {
    const positions = arena.tracks[m.track].portfolio.open_positions;
    lines.push(
      `\n<b>${escHtml(m.label)}:</b> ₹${m.equity_inr.toFixed(2)} (${fmtSignedInr(m.net_return_inr)}, <b>${fmtSignedPct(m.net_return_pct)}</b>)\n` +
        `  Trades: ${m.closed_trades} closed (${m.win_rate_pct}% win, ${m.avg_r_multiple}R) | Open: ${m.open_count}/2 | DD ₹${m.max_drawdown_inr.toFixed(2)}`
    );
    for (const pos of positions) {
      const ltp = ltpMap[pos.symbol] ?? pos.entry_price;
      const estSellFee = calculateZerodhaCncSellCharges(pos.qty * ltp).total_inr;
      const netEst = (ltp - pos.entry_price) * pos.qty - pos.buy_charges_inr - estSellFee;
      const guard = evaluateHoldGuard(
        {
          trade_id: pos.trade_id,
          symbol: pos.symbol,
          qty: pos.qty,
          entry_price: pos.entry_price,
          stop_loss: pos.stop_loss,
          target: pos.target,
          entry_date: pos.entry_date,
        },
        ltp,
        asOfDate
      );
      lines.push(
        `  • <b>${escHtml(pos.symbol)}</b> ${pos.qty} @ ${fmtInr(pos.entry_price)} → <b>${fmtInr(ltp)}</b> (${fmtSignedInr(netEst)}, ${guard.trading_days_held}d) | SL ${fmtInr(pos.stop_loss)} | Tgt ${fmtInr(pos.target)}`
      );
    }
  }

  const r = cmp.gemini_reliability;
  lines.push(
    `\n<b>🤖 Gemini Reliability Scorecard:</b> [<code>${escHtml(r.reliability_status)}</code>]\n` +
      `• 10-Stock Runs: ${r.shortlist_runs} | Buys Entered: ${r.ai_buys_taken} (${r.ai_buys_closed} closed, ${r.ai_buy_win_rate_pct}% win)\n` +
      `• Sell/Hold Reviews: ${r.sell_reviews_total} (${r.ai_sell_calls} SELL / ${r.ai_hold_calls} HOLD, ${r.ai_sell_exits} early exits, avg ${fmtSignedInr(r.ai_sell_avg_exit_pnl_inr)})\n` +
      `• Net Alpha: <b>${fmtSignedInr(r.alpha_vs_breakout_inr)}</b> vs Breakout | <b>${fmtSignedInr(r.alpha_vs_pullback_inr)}</b> vs Pullback`
  );

  const latestBuy = arena.gemini_buy_logs[arena.gemini_buy_logs.length - 1];
  if (latestBuy && latestBuy.picks.length > 0) {
    lines.push(`\n<b>📰 Latest Gemini 10-Stock Follow-Up (${escHtml(latestBuy.date)}):</b>`);
    for (const p of latestBuy.picks.slice(0, 3)) {
      lines.push(
        `• <b>${escHtml(p.symbol)}</b> [<code>${escHtml(p.decision)}</code> ${p.confidence}/10${p.entered ? " ✓" : ""}] ${escHtml(p.why_buy.slice(0, 95))}`
      );
    }
  }

  const latestSells = arena.gemini_sell_logs.slice(-3).reverse();
  if (latestSells.length > 0) {
    lines.push(`\n<b>🧭 Latest Gemini Sell vs Hold:</b>`);
    for (const s of latestSells) {
      lines.push(
        `• ${escHtml(s.date)} <b>${escHtml(s.symbol)}</b> (${s.days_held}d, ${fmtSignedInr(s.unrealized_net_pnl_inr)}) → <code>${escHtml(s.decision)}</code>: ${escHtml(s.rationale.slice(0, 95))}`
      );
    }
  }

  return lines.join("\n");
}

/** Formats the last N closed trades for all 3 Arena tracks with PROFIT / LOSS and exact net ₹. */
export function formatArenaClosedLogsHtml(
  arenaPath: string = DEFAULT_SANDBOX_ARENA_PATH,
  limitPerTrack: number = 5
): string {
  const arena = loadSandboxArena(arenaPath);
  const keys: ArenaTrackKey[] = ["breakout", "pullback", "gemini_research"];
  const lines = [`<b>📜 Arena Closed Trade Logs</b> (last ${limitPerTrack} per method)`];

  for (const key of keys) {
    const p = arena.tracks[key].portfolio;
    const recent = p.closed_trades.slice(-limitPerTrack).reverse();
    lines.push(
      `\n<b>${escHtml(STRATEGY_LABELS[key])}</b> (Realized Net: <b>${fmtSignedInr(p.realized_net_pnl_inr)}</b>)`
    );
    if (recent.length === 0) {
      lines.push("  • No closed trades yet.");
      continue;
    }
    for (const t of recent) {
      const tag = t.net_pnl_inr >= 0 ? "PROFIT" : "LOSS";
      lines.push(
        `  • <code>${tag}</code> <b>${fmtSignedInr(t.net_pnl_inr)}</b> | <b>${escHtml(t.symbol)}</b> ${t.qty} @ ${fmtInr(t.entry_price)}→${fmtInr(t.exit_price)} (${t.r_multiple >= 0 ? "+" : ""}${t.r_multiple.toFixed(2)}R, ${t.days_held}d) [<code>${escHtml(t.exit_reason)}</code>]`
      );
    }
  }

  return lines.join("\n");
}

/** Formats open holdings and recent closed trades across all 3 Arena tracks for Telegram. */
export function formatSandboxArenaTradesHtml(
  ltpMap: Record<string, number> = {},
  asOfDate: string = getIstParts().date,
  arenaPath: string = DEFAULT_SANDBOX_ARENA_PATH
): string {
  const arena = loadSandboxArena(arenaPath);
  const lines = [`<b>📋 Arena Open &amp; Closed Trades</b> (${escHtml(asOfDate)})`];
  const keys: ArenaTrackKey[] = ["breakout", "pullback", "gemini_research"];

  for (const key of keys) {
    const p = arena.tracks[key].portfolio;
    lines.push(`\n<b>${escHtml(STRATEGY_LABELS[key])}</b> (Cash ${fmtInr(p.cash_inr)}, ${p.open_positions.length}/2 open):`);
    if (p.open_positions.length === 0) {
      lines.push("  • Open: None");
    } else {
      for (const pos of p.open_positions) {
        const ltp = ltpMap[pos.symbol] ?? pos.entry_price;
        const estSellFee = calculateZerodhaCncSellCharges(pos.qty * ltp).total_inr;
        const netEst = (ltp - pos.entry_price) * pos.qty - pos.buy_charges_inr - estSellFee;
        const guard = evaluateHoldGuard(
          {
            trade_id: pos.trade_id,
            symbol: pos.symbol,
            qty: pos.qty,
            entry_price: pos.entry_price,
            stop_loss: pos.stop_loss,
            target: pos.target,
            entry_date: pos.entry_date,
          },
          ltp,
          asOfDate
        );
        lines.push(
          `  • <b>${escHtml(pos.symbol)}</b> ${pos.qty} @ ${fmtInr(pos.entry_price)} → <b>${fmtInr(ltp)}</b> (${fmtSignedInr(netEst)}, ${guard.trading_days_held}d) | SL ${fmtInr(pos.stop_loss)} | Tgt ${fmtInr(pos.target)}`
        );
      }
    }

    const recentClosed = p.closed_trades.slice(-3).reverse();
    for (const t of recentClosed) {
      lines.push(
        `  • [CLOSED ${escHtml(t.exit_date)}] <b>${escHtml(t.symbol)}</b> ${t.qty} @ ${fmtInr(t.entry_price)}→${fmtInr(t.exit_price)} | <b>${fmtSignedInr(t.net_pnl_inr)}</b> (${t.r_multiple.toFixed(2)}R) [<code>${escHtml(t.exit_reason)}</code>]`
      );
    }
  }

  return lines.join("\n");
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      db: { type: "string", default: DEFAULT_DB_PATH },
      watchlist: { type: "string", default: DEFAULT_WATCHLIST_PATH },
      arena: { type: "string", default: DEFAULT_SANDBOX_ARENA_PATH },
      reset: { type: "boolean", default: false },
      status: { type: "boolean", default: false },
    },
  });

  if (values.reset) {
    console.log(JSON.stringify(resetSandboxArena(values.arena), null, 2));
  } else if (values.status) {
    const db = new DuckDBClient(values.db);
    db.initSchema();
    const arena = loadSandboxArena(values.arena);
    const syms = Array.from(
      new Set([
        ...arena.tracks.breakout.portfolio.open_positions.map((p) => p.symbol),
        ...arena.tracks.pullback.portfolio.open_positions.map((p) => p.symbol),
        ...arena.tracks.gemini_research.portfolio.open_positions.map((p) => p.symbol),
      ])
    );
    const ltpMap: Record<string, number> = {};
    if (syms.length > 0) {
      const candles = loadCandlesBySymbol(db, syms);
      for (const [sym, rows] of candles.entries()) {
        if (rows.length > 0) ltpMap[sym] = Number(rows[rows.length - 1].close);
      }
    }
    console.log(JSON.stringify(computeArenaComparison(arena, ltpMap), null, 2));
  } else {
    const db = new DuckDBClient(values.db);
    db.initSchema();
    const watchlist = loadWatchlist(values.watchlist);
    const breadth = computeMarketBreadth(db);
    const candlesBySymbol = loadCandlesBySymbol(db, watchlist);
    const ltpMap: Record<string, number> = {};
    for (const [sym, rows] of candlesBySymbol.entries()) {
      if (rows.length > 0) ltpMap[sym] = Number(rows[rows.length - 1].close);
    }
    console.log(JSON.stringify(computeArenaComparison(loadSandboxArena(values.arena), ltpMap, breadth.as_of_date ?? undefined), null, 2));
  }
}

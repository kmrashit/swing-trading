import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import {
  evaluateHoldingsSellOrHoldWithAi,
  followUpTenStocksWithNews,
  requestGeminiTenStockShortlist,
  type GeminiHoldingReviewInput,
  type callGemini,
  type fetchStockNewsHeadlines,
} from "./ai_analyst.ts";
import {
  DEFAULT_DB_PATH,
  DEFAULT_JOURNAL_PATH,
  DEFAULT_SANDBOX_ARENA_PATH,
  DEFAULT_WATCHLIST_PATH,
  MAX_OPEN_POSITIONS,
  MIN_HOLD_DAYS,
  TOTAL_CAPITAL_INR,
  getIstParts,
} from "./common.ts";
import { DuckDBClient, loadCandlesBySymbol } from "./db.ts";
import { type DailyCandle, type ScanCandidate } from "./eod_scan.ts";
import { countTradingDaysHeld } from "./hold_guard.ts";
import { loadWatchlist } from "./ingest_eod.ts";
import {
  closePositionInPortfolio,
  computeSandboxEquity,
  createInitialSandboxPortfolio,
  evaluatePortfolioExits,
  openPositionInPortfolio,
  recordDailyEquityInPortfolio,
  type SandboxClosedTrade,
  type SandboxPortfolio,
} from "./sandbox.ts";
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

const TRACK_LABELS: Record<ArenaTrackKey, string> = {
  breakout: "1. Breakout",
  pullback: "2. Pullback",
  gemini_research: "3. Gemini 10+News+AI",
};

const round2 = (n: number): number => Math.round(n * 100) / 100;
const escHtml = (s: unknown): string =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
const fmtSignedInr = (n: number): string => `${n >= 0 ? "+" : "-"}₹${Math.abs(n).toFixed(2)}`;
const fmtSignedPct = (n: number): string => `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;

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
  mkdirSync(dirname(arenaPath), { recursive: true });
  arena.updated_at = getIstParts().iso;
  const tmp = `${arenaPath}.tmp`;
  writeFileSync(tmp, JSON.stringify(arena, null, 2) + "\n", "utf-8");
  renameSync(tmp, arenaPath);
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
    label: TRACK_LABELS[key],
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

function openCandidatesInTrack(params: {
  state: ArenaTrackState;
  candidates: ScanCandidate[];
  asOfDate: string;
  ltpMap: Record<string, number>;
  notePrefix: string;
}): number {
  let opened = 0;
  for (const c of params.candidates) {
    if (params.state.portfolio.open_positions.length >= MAX_OPEN_POSITIONS) break;
    const res = openPositionInPortfolio(params.state.portfolio, {
      symbol: c.symbol,
      entryPrice: c.close,
      stopLoss: c.suggested_stop_loss,
      target: c.suggested_target,
      entryDate: params.asOfDate,
      notes: `${params.notePrefix} score=${c.score}`,
      ltpMap: params.ltpMap,
    });
    if (res.opened) opened += 1;
  }
  return opened;
}

async function runGeminiHoldingsReviewOnTrack(params: {
  arena: SandboxArena;
  candlesBySymbol: Map<string, DailyCandle[]>;
  ltpMap: Record<string, number>;
  breadth: { regime: string; pct_above_20dma: number; pct_above_50dma: number; as_of_date: string | null };
  asOfDate: string;
  skipAi?: boolean;
  newsBySymbol?: Record<string, string[]>;
  geminiFn?: typeof callGemini;
  fetchNewsFn?: typeof fetchStockNewsHeadlines;
}): Promise<SandboxClosedTrade[]> {
  if (params.skipAi) return [];

  const track = params.arena.tracks.gemini_research;
  const reviewCandidates: GeminiHoldingReviewInput[] = [];

  for (const pos of track.portfolio.open_positions) {
    const px = params.ltpMap[pos.symbol];
    if (px === undefined) continue;
    const daysHeld = countTradingDaysHeld(pos.entry_date, params.asOfDate);
    if (daysHeld < MIN_HOLD_DAYS) continue;
    reviewCandidates.push({
      symbol: pos.symbol,
      qty: pos.qty,
      entry_price: pos.entry_price,
      entry_date: pos.entry_date,
      current_price: px,
      stop_loss: pos.stop_loss,
      target: pos.target,
      days_held: daysHeld,
      buy_charges_inr: pos.buy_charges_inr,
    });
  }

  if (reviewCandidates.length === 0) return [];

  const advisorRes = await evaluateHoldingsSellOrHoldWithAi({
    holdings: reviewCandidates,
    candlesBySymbol: params.candlesBySymbol,
    breadth: params.breadth,
    newsBySymbol: params.newsBySymbol,
    geminiFn: params.geminiFn,
    fetchNewsFn: params.fetchNewsFn,
  });

  if (!advisorRes.used_ai) return [];

  const aiClosed: SandboxClosedTrade[] = [];
  for (const d of advisorRes.decisions) {
    const ltp = params.ltpMap[d.symbol];
    if (ltp === undefined) continue;

    // Replace same-day review for same symbol (e.g., if pre-close ran earlier today)
    params.arena.gemini_sell_logs = params.arena.gemini_sell_logs.filter(
      (entry) => !(entry.date === params.asOfDate && entry.symbol === d.symbol)
    );
    params.arena.gemini_sell_logs.push({
      date: params.asOfDate,
      symbol: d.symbol,
      days_held: d.days_held,
      ltp: round2(ltp),
      unrealized_net_pnl_inr: d.unrealized_net_pnl_inr,
      regime: params.breadth.regime,
      decision: d.decision,
      confidence: d.confidence,
      trend_assessment: d.trend_assessment,
      rationale: d.rationale,
    });

    if (d.decision === "SELL") {
      const closed = closePositionInPortfolio(track.portfolio, {
        symbol: d.symbol,
        exitPrice: ltp,
        exitReason: "AI_SELL_TREND",
        exitDate: params.asOfDate,
        daysHeld: d.days_held,
      });
      if (closed.closed && closed.trade) {
        aiClosed.push(closed.trade);
      }
    }
  }

  if (params.arena.gemini_sell_logs.length > 120) {
    params.arena.gemini_sell_logs = params.arena.gemini_sell_logs.slice(-120);
  }
  return aiClosed;
}

/**
 * Updates all 3 parallel sandbox tracks on EOD:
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
}): Promise<{
  arena: SandboxArena;
  summary: ArenaComparisonSummary;
  opened_today: Record<ArenaTrackKey, number>;
  closed_today: Record<ArenaTrackKey, number>;
}> {
  const arenaPath = params.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
  const asOfDate = params.breadth.as_of_date ?? getIstParts().date;
  const arena = loadSandboxArena(arenaPath);
  const allowEntries =
    params.breadth.regime !== "DEFENSIVE" && params.breadth.regime !== "NO_DATA";

  // 1. Deterministic exits across all 3 tracks (SL always, Target/15d after >=3 trading days)
  const boExits = evaluatePortfolioExits(arena.tracks.breakout.portfolio, {
    ltpMap: params.ltpMap,
    asOfDate,
  });
  const pbExits = evaluatePortfolioExits(arena.tracks.pullback.portfolio, {
    ltpMap: params.ltpMap,
    asOfDate,
  });
  const gmHardExits = evaluatePortfolioExits(arena.tracks.gemini_research.portfolio, {
    ltpMap: params.ltpMap,
    asOfDate,
  });

  // 2. Gemini Sell/Hold trend advisor on remaining open holdings (>=3 trading days held)
  const gmAiExits = await runGeminiHoldingsReviewOnTrack({
    arena,
    candlesBySymbol: params.candlesBySymbol,
    ltpMap: params.ltpMap,
    breadth: params.breadth,
    asOfDate,
    skipAi: params.skipAi,
    newsBySymbol: params.newsBySymbol,
    geminiFn: params.geminiFn,
    fetchNewsFn: params.fetchNewsFn,
  });

  // 3. New entries for Breakout and Pullback tracks
  let boOpened = 0;
  let pbOpened = 0;
  if (allowEntries) {
    boOpened = openCandidatesInTrack({
      state: arena.tracks.breakout,
      candidates: params.breakoutCandidates,
      asOfDate,
      ltpMap: params.ltpMap,
      notePrefix: "Arena Breakout",
    });
    pbOpened = openCandidatesInTrack({
      state: arena.tracks.pullback,
      candidates: params.pullbackCandidates,
      asOfDate,
      ltpMap: params.ltpMap,
      notePrefix: "Arena Pullback",
    });
  }

  // 4. Gemini 10-stock shortlist -> follow-up news Q&A -> "Why buy?" entries
  let gmOpened = 0;
  const gmPortfolio = arena.tracks.gemini_research.portfolio;
  if (allowEntries && !params.skipAi && gmPortfolio.open_positions.length < MAX_OPEN_POSITIONS) {
    const eqNow = computeSandboxEquity(gmPortfolio, params.ltpMap);
    const shortlistRes = await requestGeminiTenStockShortlist({
      candlesBySymbol: params.candlesBySymbol,
      breadth: params.breadth,
      openSymbols: gmPortfolio.open_positions.map((p) => p.symbol),
      maxSlotBudgetInr: eqNow.compounding_slot_budget_inr,
      journalPath: params.journalPath ?? DEFAULT_JOURNAL_PATH,
      geminiFn: params.geminiFn,
    });

    if (shortlistRes.used_ai && shortlistRes.shortlist.length > 0) {
      const followRes = await followUpTenStocksWithNews({
        shortlist: shortlistRes.shortlist,
        candlesBySymbol: params.candlesBySymbol,
        breadth: params.breadth,
        openSymbols: gmPortfolio.open_positions.map((p) => p.symbol),
        availableCashInr: gmPortfolio.cash_inr,
        maxAllocationInr: eqNow.compounding_slot_budget_inr,
        maxRiskInr: eqNow.compounding_max_risk_inr,
        journalPath: params.journalPath ?? DEFAULT_JOURNAL_PATH,
        newsBySymbol: params.newsBySymbol,
        geminiFn: params.geminiFn,
        fetchNewsFn: params.fetchNewsFn,
      });

      const enteredSyms = new Set<string>();
      if (followRes.used_ai) {
        const buyPicks = followRes.evaluations.filter(
          (e) => e.decision === "BUY" && e.sizing_approved
        );
        for (const pick of buyPicks) {
          if (gmPortfolio.open_positions.length >= MAX_OPEN_POSITIONS) break;
          const opened = openPositionInPortfolio(gmPortfolio, {
            symbol: pick.symbol,
            entryPrice: pick.close,
            stopLoss: pick.stop_loss,
            target: pick.target,
            entryDate: asOfDate,
            notes: `Gemini BUY (${pick.confidence}/10): ${pick.why_buy}`.slice(0, 200),
            ltpMap: params.ltpMap,
          });
          if (opened.opened) {
            gmOpened += 1;
            enteredSyms.add(pick.symbol);
          }
        }
      }

      arena.gemini_buy_logs = arena.gemini_buy_logs.filter((l) => l.date !== asOfDate);
      arena.gemini_buy_logs.push({
        date: asOfDate,
        regime: params.breadth.regime,
        used_ai: followRes.used_ai,
        shortlist_10: shortlistRes.shortlist.map((s) => s.symbol),
        picks: followRes.evaluations.map((e) => ({
          symbol: e.symbol,
          rank: e.rank,
          decision: e.decision,
          confidence: e.confidence,
          news_summary: e.news_summary,
          why_buy: e.why_buy,
          entered: enteredSyms.has(e.symbol),
        })),
        ...(followRes.fallback_reason ? { fallback_reason: followRes.fallback_reason } : {}),
      });
    } else {
      arena.gemini_buy_logs = arena.gemini_buy_logs.filter((l) => l.date !== asOfDate);
      arena.gemini_buy_logs.push({
        date: asOfDate,
        regime: params.breadth.regime,
        used_ai: false,
        shortlist_10: [],
        picks: [],
        fallback_reason: shortlistRes.fallback_reason ?? "Gemini shortlist unavailable",
      });
    }

    if (arena.gemini_buy_logs.length > 60) {
      arena.gemini_buy_logs = arena.gemini_buy_logs.slice(-60);
    }
  }

  // 5. Mark daily equity & drawdown across all 3 tracks
  updateTrackEquityAndDrawdown(arena.tracks.breakout, params.ltpMap, asOfDate);
  updateTrackEquityAndDrawdown(arena.tracks.pullback, params.ltpMap, asOfDate);
  updateTrackEquityAndDrawdown(arena.tracks.gemini_research, params.ltpMap, asOfDate);

  saveSandboxArena(arena, arenaPath);
  const summary = computeArenaComparison(arena, params.ltpMap, asOfDate);

  return {
    arena,
    summary,
    opened_today: {
      breakout: boOpened,
      pullback: pbOpened,
      gemini_research: gmOpened,
    },
    closed_today: {
      breakout: boExits.closed_trades.length,
      pullback: pbExits.closed_trades.length,
      gemini_research: gmHardExits.closed_trades.length + gmAiExits.length,
    },
  };
}

/**
 * Pre-close (15:05 IST) exit check across all 3 arena tracks, including Gemini Sell/Hold trend check.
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
}): Promise<{
  closed_today: Record<ArenaTrackKey, number>;
  summary: ArenaComparisonSummary;
}> {
  const arenaPath = params.arenaPath ?? DEFAULT_SANDBOX_ARENA_PATH;
  const asOfDate = params.asOfDate ?? getIstParts().date;
  const arena = loadSandboxArena(arenaPath);

  const boExits = evaluatePortfolioExits(arena.tracks.breakout.portfolio, {
    ltpMap: params.ltpMap,
    asOfDate,
  });
  const pbExits = evaluatePortfolioExits(arena.tracks.pullback.portfolio, {
    ltpMap: params.ltpMap,
    asOfDate,
  });
  const gmHardExits = evaluatePortfolioExits(arena.tracks.gemini_research.portfolio, {
    ltpMap: params.ltpMap,
    asOfDate,
  });
  const gmAiExits = await runGeminiHoldingsReviewOnTrack({
    arena,
    candlesBySymbol: params.candlesBySymbol,
    ltpMap: params.ltpMap,
    breadth: params.breadth,
    asOfDate,
    skipAi: params.skipAi,
    geminiFn: params.geminiFn,
    fetchNewsFn: params.fetchNewsFn,
  });

  saveSandboxArena(arena, arenaPath);
  return {
    closed_today: {
      breakout: boExits.closed_trades.length,
      pullback: pbExits.closed_trades.length,
      gemini_research: gmHardExits.closed_trades.length + gmAiExits.length,
    },
    summary: computeArenaComparison(arena, params.ltpMap, asOfDate),
  };
}

/** Formats the 3-metric Sandbox Arena comparison & Gemini reliability scorecard for Telegram. */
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
    `<b>🏟️ 3-Metric Sandbox Arena</b> (${escHtml(asOfDate)})`,
    `<i>₹5,000 each | Exact Zerodha CNC fees | 3–15d hold</i>`,
  ];

  for (const m of ordered) {
    lines.push(
      `\n<b>${escHtml(m.label)}:</b> ₹${m.equity_inr.toFixed(2)} (${fmtSignedInr(m.net_return_inr)}, <b>${fmtSignedPct(m.net_return_pct)}</b>)\n` +
        `  Trades: ${m.closed_trades} closed (${m.win_rate_pct}% win, ${m.avg_r_multiple}R) | Open: ${m.open_count}/2 | DD ₹${m.max_drawdown_inr.toFixed(2)}`
    );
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

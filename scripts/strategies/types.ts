import { type callGemini, type fetchStockNewsHeadlines } from "../ai_analyst.ts";
import { loadEnvFile } from "../common.ts";
import { type DailyCandle, type ScanCandidate } from "../eod_scan.ts";
import { type SandboxClosedTrade, type SandboxPortfolio } from "../sandbox.ts";

export type StrategyId =
  | "breakout"
  | "pullback"
  | "gemini_research"
  | "vcp_squeeze"
  | "rsi2_reversion"
  | "flag_momentum";

export const ALL_STRATEGY_IDS: readonly StrategyId[] = [
  "breakout",
  "pullback",
  "gemini_research",
  "vcp_squeeze",
  "rsi2_reversion",
  "flag_momentum",
] as const;

export const STRATEGY_LABELS: Record<StrategyId, string> = {
  breakout: "1. Breakout",
  pullback: "2. Pullback",
  gemini_research: "3. Gemini 10+News+AI",
  vcp_squeeze: "4. VCP Squeeze",
  rsi2_reversion: "5. RSI-2 Reversion",
  flag_momentum: "6. Flag Momentum",
};

/** Distinct colored heading markers for Telegram (HTML has no CSS text color). */
export const STRATEGY_BADGES: Record<StrategyId, string> = {
  breakout: "🔵",
  pullback: "🟢",
  gemini_research: "🟣",
  vcp_squeeze: "🟠",
  rsi2_reversion: "🟡",
  flag_momentum: "🔴",
};

export interface ArenaTrackStateLike {
  portfolio: SandboxPortfolio;
  peak_equity_inr: number;
  max_drawdown_inr: number;
}

export interface StrategyBreadthInfo {
  regime: string;
  pct_above_20dma: number;
  pct_above_50dma: number;
  as_of_date: string | null;
}

export interface StrategyGeminiBuyLogSink {
  date: string;
  regime: string;
  used_ai: boolean;
  shortlist_10: string[];
  picks: Array<{
    symbol: string;
    rank: number;
    decision: "BUY" | "WATCH" | "SKIP";
    confidence: number;
    news_summary: string;
    why_buy: string;
    entered: boolean;
  }>;
  fallback_reason?: string;
}

export interface StrategyGeminiSellLogSink {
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

export interface StrategyCycleContext {
  asOfDate: string;
  allowEntries: boolean;
  candlesBySymbol: Map<string, DailyCandle[]>;
  ltpMap: Record<string, number>;
  breadth: StrategyBreadthInfo;
  breakoutCandidates: ScanCandidate[];
  pullbackCandidates: ScanCandidate[];
  vcpSqueezeCandidates?: ScanCandidate[];
  rsi2ReversionCandidates?: ScanCandidate[];
  flagMomentumCandidates?: ScanCandidate[];
  journalPath?: string;
  skipAi?: boolean;
  newsBySymbol?: Record<string, string[]>;
  geminiFn?: typeof callGemini;
  fetchNewsFn?: typeof fetchStockNewsHeadlines;
  geminiBuyLogs: StrategyGeminiBuyLogSink[];
  geminiSellLogs: StrategyGeminiSellLogSink[];
}

export interface StrategyTrackPlugin {
  readonly id: StrategyId;
  readonly label: string;
  runExits(state: ArenaTrackStateLike, ctx: StrategyCycleContext): Promise<SandboxClosedTrade[]>;
  runEntries(state: ArenaTrackStateLike, ctx: StrategyCycleContext): Promise<number>;
}

/**
 * Parses `ENABLED_STRATEGIES` (comma-separated list of strategy IDs, or "all").
 * Defaults to all registered strategies enabled when unset or empty.
 */
export function parseEnabledStrategies(
  override?: readonly StrategyId[] | string
): Set<StrategyId> {
  if (Array.isArray(override)) {
    const valid = override.filter((id): id is StrategyId =>
      (ALL_STRATEGY_IDS as readonly string[]).includes(id)
    );
    return new Set(valid);
  }

  let raw = typeof override === "string" ? override : undefined;
  if (raw === undefined) {
    loadEnvFile();
    raw = process.env.ENABLED_STRATEGIES;
  }

  const trimmed = (raw ?? "").trim().toLowerCase();
  if (!trimmed || trimmed === "all" || trimmed === "*") {
    return new Set(ALL_STRATEGY_IDS);
  }

  const selected = new Set<StrategyId>();
  for (const part of trimmed.split(/[,\s]+/)) {
    const token = part.trim() as StrategyId;
    if ((ALL_STRATEGY_IDS as readonly string[]).includes(token)) {
      selected.add(token);
    }
  }
  return selected;
}

export function isStrategyEnabled(
  id: StrategyId,
  override?: readonly StrategyId[] | string
): boolean {
  return parseEnabledStrategies(override).has(id);
}

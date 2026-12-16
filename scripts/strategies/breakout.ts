import { MAX_OPEN_POSITIONS } from "../common.ts";
import { type ScanCandidate } from "../eod_scan.ts";
import {
  evaluatePortfolioExits,
  openPositionInPortfolio,
  type SandboxClosedTrade,
} from "../sandbox.ts";
import {
  STRATEGY_LABELS,
  type ArenaTrackStateLike,
  type StrategyCycleContext,
  type StrategyTrackPlugin,
} from "./types.ts";

export function openCandidatesInTrack(params: {
  state: ArenaTrackStateLike;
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

export const breakoutStrategyPlugin: StrategyTrackPlugin = {
  id: "breakout",
  label: STRATEGY_LABELS.breakout,
  async runExits(state, ctx): Promise<SandboxClosedTrade[]> {
    return evaluatePortfolioExits(state.portfolio, {
      ltpMap: ctx.ltpMap,
      asOfDate: ctx.asOfDate,
    }).closed_trades;
  },
  async runEntries(state, ctx): Promise<number> {
    if (!ctx.allowEntries) return 0;
    return openCandidatesInTrack({
      state,
      candidates: ctx.breakoutCandidates,
      asOfDate: ctx.asOfDate,
      ltpMap: ctx.ltpMap,
      notePrefix: "Arena Breakout",
    });
  },
};

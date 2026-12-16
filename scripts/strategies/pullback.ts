import { evaluatePortfolioExits, type SandboxClosedTrade } from "../sandbox.ts";
import { openCandidatesInTrack } from "./breakout.ts";
import {
  STRATEGY_LABELS,
  type StrategyTrackPlugin,
} from "./types.ts";

export const pullbackStrategyPlugin: StrategyTrackPlugin = {
  id: "pullback",
  label: STRATEGY_LABELS.pullback,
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
      candidates: ctx.pullbackCandidates,
      asOfDate: ctx.asOfDate,
      ltpMap: ctx.ltpMap,
      notePrefix: "Arena Pullback",
    });
  },
};

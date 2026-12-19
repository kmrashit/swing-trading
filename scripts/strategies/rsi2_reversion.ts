import { evaluatePortfolioExits, type SandboxClosedTrade } from "../sandbox.ts";
import { openCandidatesInTrack } from "./breakout.ts";
import {
  STRATEGY_LABELS,
  type StrategyTrackPlugin,
} from "./types.ts";

export const rsi2ReversionStrategyPlugin: StrategyTrackPlugin = {
  id: "rsi2_reversion",
  label: STRATEGY_LABELS.rsi2_reversion,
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
      candidates: ctx.rsi2ReversionCandidates ?? [],
      asOfDate: ctx.asOfDate,
      ltpMap: ctx.ltpMap,
      notePrefix: "Arena RSI-2 Reversion",
    });
  },
};

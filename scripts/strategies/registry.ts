import { breakoutStrategyPlugin } from "./breakout.ts";
import { flagMomentumStrategyPlugin } from "./flag_momentum.ts";
import { geminiResearchStrategyPlugin } from "./gemini_research.ts";
import { pullbackStrategyPlugin } from "./pullback.ts";
import { rsi2ReversionStrategyPlugin } from "./rsi2_reversion.ts";
import {
  ALL_STRATEGY_IDS,
  parseEnabledStrategies,
  type StrategyId,
  type StrategyTrackPlugin,
} from "./types.ts";
import { vcpSqueezeStrategyPlugin } from "./vcp_squeeze.ts";

export const STRATEGY_REGISTRY: Record<StrategyId, StrategyTrackPlugin> = {
  breakout: breakoutStrategyPlugin,
  pullback: pullbackStrategyPlugin,
  gemini_research: geminiResearchStrategyPlugin,
  vcp_squeeze: vcpSqueezeStrategyPlugin,
  rsi2_reversion: rsi2ReversionStrategyPlugin,
  flag_momentum: flagMomentumStrategyPlugin,
};

/**
 * Returns the ordered list of currently enabled strategy plugins
 * according to `ENABLED_STRATEGIES` (or an explicit override).
 */
export function getEnabledStrategyPlugins(
  override?: readonly StrategyId[] | string
): StrategyTrackPlugin[] {
  const enabled = parseEnabledStrategies(override);
  return ALL_STRATEGY_IDS.filter((id) => enabled.has(id)).map(
    (id) => STRATEGY_REGISTRY[id]
  );
}

export {
  ALL_STRATEGY_IDS,
  STRATEGY_BADGES,
  STRATEGY_LABELS,
  isStrategyEnabled,
  parseEnabledStrategies,
  type StrategyCycleContext,
  type StrategyId,
  type StrategyTrackPlugin,
} from "./types.ts";

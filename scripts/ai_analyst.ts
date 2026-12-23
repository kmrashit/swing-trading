/**
 * Facade re-exporting all AI analyst modules from `scripts/ai/`.
 * Existing callers (`eod_pipeline.ts`, `preclose_pipeline.ts`, `sandbox_arena.ts`,
 * `telegram_bot.ts`, and tests) continue importing from `./ai_analyst.ts` unchanged.
 */

export {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_TIMEOUT_MS,
  callGemini,
  type GeminiCallResult,
} from "./ai/gemini_client.ts";

export { fetchStockNewsHeadlines } from "./ai/news_rss.ts";

export {
  formatAiShadowSummaryHtml,
  loadAiShadowLog,
  recordAiShadowDecisions,
  saveAiShadowLog,
  updateAiShadowOutcomes,
  type AiCandidateEvaluation,
  type AiDecision,
  type AiShadowEntry,
  type AiShadowLog,
} from "./ai/shadow_log.ts";

export {
  evaluateCandidatesWithAi,
  evaluatePreCloseTieBreaker,
  type AiFilterResult,
  type PreCloseTieBreakerItem,
  type PreCloseTieBreakerResult,
} from "./ai/eod_filter.ts";

export {
  buildDeterministicSwingTicket,
  followUpTenStocksWithNews,
  requestGeminiTenStockShortlist,
  type GeminiBuyVerdict,
  type GeminiShortlistPick,
  type GeminiTenStockFollowUpEval,
  type GeminiTenStockFollowUpResult,
  type GeminiTenStockShortlistResult,
} from "./ai/research_10.ts";

export {
  evaluateHoldingsSellOrHoldWithAi,
  type GeminiHoldingReviewInput,
  type GeminiHoldingSellOrHoldDecision,
  type GeminiHoldingsAdvisorResult,
} from "./ai/holdings_advisor.ts";

export {
  answerTelegramAnalystQuery,
  generateAndLogTradePostMortem,
} from "./ai/telegram_qa.ts";

export {
  adviseWatchlistSymbolWithGemini,
  type WatchlistGeminiAdvice,
} from "./ai/watchlist_advisor.ts";

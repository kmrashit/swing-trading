import {
  evaluateHoldingsSellOrHoldWithAi,
  followUpTenStocksWithNews,
  requestGeminiTenStockShortlist,
  type GeminiHoldingReviewInput,
} from "../ai_analyst.ts";
import {
  DEFAULT_JOURNAL_PATH,
  MAX_OPEN_POSITIONS,
  MIN_HOLD_DAYS,
} from "../common.ts";
import { countTradingDaysHeld } from "../hold_guard.ts";
import {
  closePositionInPortfolio,
  computeSandboxEquity,
  evaluatePortfolioExits,
  openPositionInPortfolio,
  type SandboxClosedTrade,
} from "../sandbox.ts";
import { round2 } from "../utils/math.ts";
import {
  STRATEGY_LABELS,
  type ArenaTrackStateLike,
  type StrategyCycleContext,
  type StrategyTrackPlugin,
} from "./types.ts";

async function runGeminiHoldingsReview(
  state: ArenaTrackStateLike,
  ctx: StrategyCycleContext
): Promise<SandboxClosedTrade[]> {
  if (ctx.skipAi) return [];

  const reviewCandidates: GeminiHoldingReviewInput[] = [];
  for (const pos of state.portfolio.open_positions) {
    const px = ctx.ltpMap[pos.symbol];
    if (px === undefined) continue;
    const daysHeld = countTradingDaysHeld(pos.entry_date, ctx.asOfDate);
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
    candlesBySymbol: ctx.candlesBySymbol,
    breadth: ctx.breadth,
    newsBySymbol: ctx.newsBySymbol,
    geminiFn: ctx.geminiFn,
    fetchNewsFn: ctx.fetchNewsFn,
  });

  if (!advisorRes.used_ai) return [];

  const aiClosed: SandboxClosedTrade[] = [];
  for (const d of advisorRes.decisions) {
    const ltp = ctx.ltpMap[d.symbol];
    if (ltp === undefined) continue;

    // Replace same-day review for same symbol (e.g., if pre-close ran earlier today)
    const filtered = ctx.geminiSellLogs.filter(
      (entry) => !(entry.date === ctx.asOfDate && entry.symbol === d.symbol)
    );
    ctx.geminiSellLogs.length = 0;
    ctx.geminiSellLogs.push(...filtered, {
      date: ctx.asOfDate,
      symbol: d.symbol,
      days_held: d.days_held,
      ltp: round2(ltp),
      unrealized_net_pnl_inr: d.unrealized_net_pnl_inr,
      regime: ctx.breadth.regime,
      decision: d.decision,
      confidence: d.confidence,
      trend_assessment: d.trend_assessment,
      rationale: d.rationale,
    });

    if (d.decision === "SELL") {
      const closed = closePositionInPortfolio(state.portfolio, {
        symbol: d.symbol,
        exitPrice: ltp,
        exitReason: "AI_SELL_TREND",
        exitDate: ctx.asOfDate,
        daysHeld: d.days_held,
      });
      if (closed.closed && closed.trade) {
        aiClosed.push(closed.trade);
      }
    }
  }

  if (ctx.geminiSellLogs.length > 120) {
    const trimmed = ctx.geminiSellLogs.slice(-120);
    ctx.geminiSellLogs.length = 0;
    ctx.geminiSellLogs.push(...trimmed);
  }
  return aiClosed;
}

export const geminiResearchStrategyPlugin: StrategyTrackPlugin = {
  id: "gemini_research",
  label: STRATEGY_LABELS.gemini_research,
  async runExits(state, ctx): Promise<SandboxClosedTrade[]> {
    const hardExits = evaluatePortfolioExits(state.portfolio, {
      ltpMap: ctx.ltpMap,
      asOfDate: ctx.asOfDate,
    }).closed_trades;
    const aiExits = await runGeminiHoldingsReview(state, ctx);
    return [...hardExits, ...aiExits];
  },
  async runEntries(state, ctx): Promise<number> {
    const gmPortfolio = state.portfolio;
    if (!ctx.allowEntries || ctx.skipAi || gmPortfolio.open_positions.length >= MAX_OPEN_POSITIONS) {
      return 0;
    }

    let gmOpened = 0;
    const eqNow = computeSandboxEquity(gmPortfolio, ctx.ltpMap);
    const shortlistRes = await requestGeminiTenStockShortlist({
      candlesBySymbol: ctx.candlesBySymbol,
      breadth: ctx.breadth,
      openSymbols: gmPortfolio.open_positions.map((p) => p.symbol),
      maxSlotBudgetInr: eqNow.compounding_slot_budget_inr,
      journalPath: ctx.journalPath ?? DEFAULT_JOURNAL_PATH,
      geminiFn: ctx.geminiFn,
    });

    if (shortlistRes.used_ai && shortlistRes.shortlist.length > 0) {
      const followRes = await followUpTenStocksWithNews({
        shortlist: shortlistRes.shortlist,
        candlesBySymbol: ctx.candlesBySymbol,
        breadth: ctx.breadth,
        openSymbols: gmPortfolio.open_positions.map((p) => p.symbol),
        availableCashInr: gmPortfolio.cash_inr,
        maxAllocationInr: eqNow.compounding_slot_budget_inr,
        maxRiskInr: eqNow.compounding_max_risk_inr,
        journalPath: ctx.journalPath ?? DEFAULT_JOURNAL_PATH,
        newsBySymbol: ctx.newsBySymbol,
        geminiFn: ctx.geminiFn,
        fetchNewsFn: ctx.fetchNewsFn,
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
            entryDate: ctx.asOfDate,
            notes: `Gemini BUY (${pick.confidence}/10): ${pick.why_buy}`.slice(0, 200),
            ltpMap: ctx.ltpMap,
          });
          if (opened.opened) {
            gmOpened += 1;
            enteredSyms.add(pick.symbol);
          }
        }
      }

      const filtered = ctx.geminiBuyLogs.filter((l) => l.date !== ctx.asOfDate);
      ctx.geminiBuyLogs.length = 0;
      ctx.geminiBuyLogs.push(...filtered, {
        date: ctx.asOfDate,
        regime: ctx.breadth.regime,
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
      const filtered = ctx.geminiBuyLogs.filter((l) => l.date !== ctx.asOfDate);
      ctx.geminiBuyLogs.length = 0;
      ctx.geminiBuyLogs.push(...filtered, {
        date: ctx.asOfDate,
        regime: ctx.breadth.regime,
        used_ai: false,
        shortlist_10: [],
        picks: [],
        fallback_reason: shortlistRes.fallback_reason ?? "Gemini shortlist unavailable",
      });
    }

    if (ctx.geminiBuyLogs.length > 60) {
      const trimmed = ctx.geminiBuyLogs.slice(-60);
      ctx.geminiBuyLogs.length = 0;
      ctx.geminiBuyLogs.push(...trimmed);
    }

    return gmOpened;
  },
};

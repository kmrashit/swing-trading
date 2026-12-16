import {
  DEFAULT_JOURNAL_PATH,
  MAX_OPEN_POSITIONS,
  TOTAL_CAPITAL_INR,
  mapWithConcurrency,
  normalizeNseSymbol,
} from "../common.ts";
import { type DailyCandle, type ScanCandidate } from "../eod_scan.ts";
import { queryJournal } from "../../.agents/skills/trader-memory-core/scripts/journal.ts";
import { summarizeRecentBars } from "./candle_summary.ts";
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_TIMEOUT_MS,
  callGemini,
  stripJsonFences,
} from "./gemini_client.ts";
import { fetchStockNewsHeadlines } from "./news_rss.ts";
import { type AiCandidateEvaluation, type AiDecision } from "./shadow_log.ts";

export interface AiFilterResult {
  used_ai: boolean;
  model: string;
  latency_ms: number;
  fallback_reason?: string;
  evaluations: AiCandidateEvaluation[];
}

export interface PreCloseTieBreakerItem {
  symbol: string;
  kind: "TIME_STOP_EXIT" | "PROVISIONAL_ENTRY";
  ltp: number;
  notes?: string;
}

export interface PreCloseTieBreakerResult {
  used_ai: boolean;
  notes_by_symbol: Record<string, { action_hint: string; rationale: string }>;
}

function buildFallbackEvaluations(candidates: ScanCandidate[]): AiCandidateEvaluation[] {
  return candidates.map((c) => ({
    symbol: c.symbol,
    decision: "APPROVE",
    confidence: 6,
    risk_flags: [],
    thesis: `Deterministic pass (score ${c.score}, vol ${c.volume_ratio}x).`,
    source: "FALLBACK",
  }));
}

/**
 * Second-stage AI setup & trap filter.
 * Evaluates top 3-6 scanner candidates using candle shape (wicks/exhaustion), open-slot sector overlap,
 * recent news headlines, and lessons from memory/journal.yaml.
 * Falls back deterministically to APPROVE if Gemini fails, times out (>8s), or hits 429.
 */
export async function evaluateCandidatesWithAi(params: {
  candidates: ScanCandidate[];
  candlesBySymbol: Map<string, DailyCandle[]>;
  openSymbols: string[];
  regime: string;
  pctAbove20Dma?: number;
  pctAbove50Dma?: number;
  journalPath?: string;
  newsBySymbol?: Record<string, string[]>;
  geminiFn?: typeof callGemini;
  fetchNewsFn?: typeof fetchStockNewsHeadlines;
}): Promise<AiFilterResult> {
  const topCandidates = params.candidates.slice(0, 6);
  if (topCandidates.length === 0) {
    return { used_ai: false, model: DEFAULT_GEMINI_MODEL, latency_ms: 0, evaluations: [] };
  }

  const fetchNewsFn = params.fetchNewsFn ?? fetchStockNewsHeadlines;
  let newsBySymbol = params.newsBySymbol;
  if (!newsBySymbol) {
    const fetched = await mapWithConcurrency(topCandidates, 3, async (c) => ({
      symbol: c.symbol,
      headlines: await fetchNewsFn(c.symbol, 3),
    }));
    newsBySymbol = {};
    for (const item of fetched) newsBySymbol[item.symbol] = item.headlines;
  }

  const recentLessons = queryJournal({
    journalPath: params.journalPath ?? DEFAULT_JOURNAL_PATH,
    limit: 8,
  });

  const payload = {
    capital_rules: {
      total_capital_inr: TOTAL_CAPITAL_INR,
      max_risk_per_trade_inr: 100,
      max_open_slots: MAX_OPEN_POSITIONS,
      hold_horizon_days: "3-15",
      open_positions_now: params.openSymbols,
    },
    market_regime: {
      regime: params.regime,
      pct_above_20dma: params.pctAbove20Dma ?? null,
      pct_above_50dma: params.pctAbove50Dma ?? null,
    },
    recent_journal_lessons: recentLessons.map((l) => ({
      symbol: l.symbol,
      event: l.event,
      decision: l.decision,
      summary: l.summary,
      tags: l.tags,
    })),
    candidates: topCandidates.map((c) => ({
      symbol: c.symbol,
      score: c.score,
      close: c.close,
      dma20: c.dma20,
      dma50: c.dma50,
      volume_ratio: c.volume_ratio,
      consolidation_range_pct: c.consolidation_range_pct,
      qty: c.qty,
      stop_loss: c.suggested_stop_loss,
      target: c.suggested_target,
      rr: c.risk_reward_ratio,
      recent_12_bars: summarizeRecentBars(params.candlesBySymbol.get(c.symbol) ?? [], 12),
      news_headlines: newsBySymbol?.[c.symbol] ?? [],
    })),
  };

  const prompt =
    "You are an NSE Cash-Equity (CNC) Swing Trading risk filter (3-15 day breakout swings).\n" +
    "Review ONLY the provided scanner candidates. Code already verified math/sizing.\n" +
    "Flag traps:\n" +
    "1) Exhaustion/rejection candles (large upper_wick_pct > 45% or weak close_in_range_pct < 40% on breakout day).\n" +
    "2) Sector/group overlap with open_positions_now OR approving multiple stocks in the exact same sector/conglomerate.\n" +
    "3) Corporate-event/earnings/regulatory traps in news_headlines.\n" +
    "4) Repeating mistakes listed in recent_journal_lessons.\n\n" +
    "Return STRICT JSON array with one object per candidate:\n" +
    '[{"symbol":"SYM.NS","decision":"APPROVE"|"WATCH"|"SKIP","confidence":1-10,"risk_flags":["..."],"thesis":"concise 1-sentence reason"}]\n\n' +
    JSON.stringify(payload);

  const geminiFn = params.geminiFn ?? callGemini;
  const res = await geminiFn({
    prompt,
    jsonMode: true,
    maxOutputTokens: 900,
    timeoutMs: DEFAULT_GEMINI_TIMEOUT_MS,
  });

  if (!res.ok) {
    return {
      used_ai: false,
      model: res.model,
      latency_ms: res.latency_ms,
      fallback_reason: res.error ?? "Gemini unavailable",
      evaluations: buildFallbackEvaluations(topCandidates),
    };
  }

  try {
    const parsedRaw = JSON.parse(stripJsonFences(res.text)) as unknown;
    const arr = Array.isArray(parsedRaw)
      ? parsedRaw
      : (parsedRaw as { evaluations?: unknown[] })?.evaluations;
    if (!Array.isArray(arr)) {
      throw new Error("Expected JSON array from Gemini.");
    }

    const bySym = new Map<string, AiCandidateEvaluation>();
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (typeof obj.symbol !== "string") continue;
      const sym = normalizeNseSymbol(obj.symbol);
      const rawDec = String(obj.decision ?? "WATCH").toUpperCase();
      const decision: AiDecision =
        rawDec === "APPROVE" || rawDec === "SKIP" || rawDec === "WATCH" ? rawDec : "WATCH";
      const confNum = Number(obj.confidence);
      const confidence = Number.isFinite(confNum)
        ? Math.max(1, Math.min(10, Math.round(confNum)))
        : 5;
      const risk_flags = Array.isArray(obj.risk_flags)
        ? obj.risk_flags.map((f) => String(f)).filter(Boolean).slice(0, 4)
        : [];
      const thesis = String(obj.thesis ?? "").trim() || "Evaluated by Gemini.";
      bySym.set(sym, { symbol: sym, decision, confidence, risk_flags, thesis, source: "AI" });
    }

    const evaluations = topCandidates.map(
      (c) =>
        bySym.get(c.symbol) ?? {
          symbol: c.symbol,
          decision: "WATCH" as AiDecision,
          confidence: 5,
          risk_flags: ["missing_ai_item"],
          thesis: "Not explicitly scored by AI; kept on watch.",
          source: "FALLBACK" as const,
        }
    );

    return {
      used_ai: true,
      model: res.model,
      latency_ms: res.latency_ms,
      evaluations,
    };
  } catch (err) {
    return {
      used_ai: false,
      model: res.model,
      latency_ms: res.latency_ms,
      fallback_reason: `Invalid AI JSON: ${String(err)}`,
      evaluations: buildFallbackEvaluations(topCandidates),
    };
  }
}

/**
 * Pre-close (15:05 IST) tie-breaker for 15d time-stops or provisional intraday breakouts.
 */
export async function evaluatePreCloseTieBreaker(params: {
  items: PreCloseTieBreakerItem[];
  candlesBySymbol: Map<string, DailyCandle[]>;
  regime: string;
  openSymbols: string[];
  geminiFn?: typeof callGemini;
}): Promise<PreCloseTieBreakerResult> {
  if (params.items.length === 0) {
    return { used_ai: false, notes_by_symbol: {} };
  }

  const payload = {
    regime: params.regime,
    open_symbols: params.openSymbols,
    items: params.items.slice(0, 5).map((item) => ({
      symbol: item.symbol,
      kind: item.kind,
      ltp: item.ltp,
      notes: item.notes ?? "",
      recent_8_bars: summarizeRecentBars(params.candlesBySymbol.get(item.symbol) ?? [], 8),
    })),
  };

  const prompt =
    "You are an NSE 15:05 IST pre-close CNC swing advisor (25 mins before market close).\n" +
    "For each item, provide a concise 1-2 line rationale on whether to act before close.\n" +
    'Return STRICT JSON array: [{"symbol":"SYM.NS","action_hint":"ENTER"|"EXIT"|"HOLD"|"SKIP","rationale":"..."}]\n' +
    JSON.stringify(payload);

  const geminiFn = params.geminiFn ?? callGemini;
  const res = await geminiFn({ prompt, jsonMode: true, maxOutputTokens: 500, timeoutMs: 7000 });
  if (!res.ok) {
    return { used_ai: false, notes_by_symbol: {} };
  }

  try {
    const arr = JSON.parse(stripJsonFences(res.text)) as Array<{
      symbol?: string;
      action_hint?: string;
      rationale?: string;
    }>;
    if (!Array.isArray(arr)) return { used_ai: false, notes_by_symbol: {} };

    const notes_by_symbol: Record<string, { action_hint: string; rationale: string }> = {};
    for (const row of arr) {
      if (!row?.symbol || !row.rationale) continue;
      notes_by_symbol[normalizeNseSymbol(row.symbol)] = {
        action_hint: String(row.action_hint ?? "REVIEW").toUpperCase(),
        rationale: String(row.rationale).trim().slice(0, 240),
      };
    }
    return { used_ai: Object.keys(notes_by_symbol).length > 0, notes_by_symbol };
  } catch {
    return { used_ai: false, notes_by_symbol: {} };
  }
}

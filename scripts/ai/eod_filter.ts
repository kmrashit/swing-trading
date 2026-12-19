import {
  DEFAULT_JOURNAL_PATH,
  MAX_OPEN_POSITIONS,
  TOTAL_CAPITAL_INR,
  mapWithConcurrency,
  normalizeNseSymbol,
} from "../common.ts";
import { type DailyCandle, type ScanCandidate } from "../eod_scan.ts";
import { queryJournal } from "../../.agents/skills/trader-memory-core/scripts/journal.ts";
import { compactHeadlines, formatCompactBars } from "./candle_summary.ts";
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
    limit: 5,
  });

  const payload: Record<string, unknown> = {
    regime: `${params.regime} (>20DMA:${params.pctAbove20Dma ?? "-"}%, >50DMA:${params.pctAbove50Dma ?? "-"}%)`,
    ...(params.openSymbols.length > 0
      ? { open: params.openSymbols.map((s) => s.replace(/\.NS$/, "")) }
      : {}),
    ...(recentLessons.length > 0
      ? { lessons: recentLessons.map((l) => l.summary.slice(0, 140)) }
      : {}),
    candidates: topCandidates.map((c) => {
      const news = compactHeadlines(newsBySymbol?.[c.symbol], 3, 90);
      return {
        sym: c.symbol,
        score: c.score,
        c: c.close,
        dma20: c.dma20,
        dma50: c.dma50,
        volR: c.volume_ratio,
        rngPct: c.consolidation_range_pct,
        qty: c.qty,
        sl: c.suggested_stop_loss,
        tgt: c.suggested_target,
        rr: c.risk_reward_ratio,
        bars: formatCompactBars(params.candlesBySymbol.get(c.symbol) ?? [], 8),
        ...(news.length > 0 ? { news } : {}),
      };
    }),
  };

  const prompt =
    `NSE CNC swing filter (3-15d, ₹${TOTAL_CAPITAL_INR} cap, ₹100 risk, max ${MAX_OPEN_POSITIONS} slots). Math/sizing verified.\n` +
    "Flag traps: 1) Exhaustion (UW%>45 or CIR%<40 on breakout), 2) Sector/group overlap with open or among picks, 3) Negative news/events, 4) Repeating lessons.\n" +
    "bars=MM-DD|O|H|L|C|Vol|UW%|CIR%.\n" +
    'Return STRICT JSON array: [{"symbol":"SYM.NS","decision":"APPROVE"|"WATCH"|"SKIP","confidence":1-10,"risk_flags":["..."],"thesis":"1-sentence reason"}]\n' +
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

  const payload: Record<string, unknown> = {
    regime: params.regime,
    ...(params.openSymbols.length > 0
      ? { open: params.openSymbols.map((s) => s.replace(/\.NS$/, "")) }
      : {}),
    items: params.items.slice(0, 5).map((item) => ({
      sym: item.symbol,
      kind: item.kind,
      ltp: item.ltp,
      ...(item.notes ? { notes: item.notes.slice(0, 120) } : {}),
      bars: formatCompactBars(params.candlesBySymbol.get(item.symbol) ?? [], 6),
    })),
  };

  const prompt =
    "NSE 15:05 IST pre-close CNC swing advisor (25m to close). bars=MM-DD|O|H|L|C|Vol|UW%|CIR%.\n" +
    'Give 1-2 line rationale per item. Return STRICT JSON array: [{"symbol":"SYM.NS","action_hint":"ENTER"|"EXIT"|"HOLD"|"SKIP","rationale":"..."}]\n' +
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

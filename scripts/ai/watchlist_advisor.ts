import { type DailyCandle } from "../eod_scan.ts";
import { round2 } from "../utils/math.ts";
import { formatCompactBars } from "./candle_summary.ts";
import { callGemini, stripJsonFences } from "./gemini_client.ts";

export interface WatchlistGeminiAdvice {
  symbol: string;
  action: "HOLD" | "SELL" | "ADJUST_TARGET";
  confidence: number;
  suggested_target: number | null;
  rationale: string;
  used_ai: boolean;
  latency_ms: number;
}

/**
 * Asks Gemini for a target-adjustment or sell suggestion on a watched/open stock
 * (especially useful for watchlist items originally picked by Gemini).
 */
export async function adviseWatchlistSymbolWithGemini(params: {
  symbol: string;
  currentPrice: number;
  entryOrTriggerPrice: number;
  stopLoss: number | null;
  target: number | null;
  source?: string;
  candles: DailyCandle[];
  geminiFn?: typeof callGemini;
}): Promise<WatchlistGeminiAdvice> {
  const { symbol, currentPrice, entryOrTriggerPrice, stopLoss, target, candles } = params;
  const riskDist = stopLoss && stopLoss > 0 && entryOrTriggerPrice > stopLoss ? entryOrTriggerPrice - stopLoss : null;

  const fallback = (reason: string): WatchlistGeminiAdvice => {
    let action: WatchlistGeminiAdvice["action"] = "HOLD";
    let suggestedTarget = target;
    let rationale = reason;
    if (stopLoss && currentPrice <= stopLoss) {
      action = "SELL";
      rationale = `Price ₹${currentPrice.toFixed(2)} breached stop-loss ₹${stopLoss.toFixed(2)}. Exit strictly.`;
    } else if (target && currentPrice >= target * 0.98) {
      action = "ADJUST_TARGET";
      suggestedTarget = round2(currentPrice * 1.04);
      rationale = `Price near target ₹${target.toFixed(2)} — consider booking partial or trailing target to ₹${suggestedTarget.toFixed(2)}.`;
    } else if (!target && riskDist) {
      action = "ADJUST_TARGET";
      suggestedTarget = round2(entryOrTriggerPrice + 2.5 * riskDist);
      rationale = `No target set — suggested 1:2.5 target at ₹${suggestedTarget.toFixed(2)}.`;
    }
    return {
      symbol,
      action,
      confidence: 5,
      suggested_target: suggestedTarget,
      rationale,
      used_ai: false,
      latency_ms: 0,
    };
  };

  if (candles.length === 0) {
    return fallback("No historical candles available in DuckDB for this symbol.");
  }

  const prompt =
    "NSE CNC swing advisor (3-15d holds, 1:2.5 min R:R). Review this watchlist/open stock and recent OHLCV bars (MM-DD|O|H|L|C|Vol|UW%|CIR%).\n" +
    "Decide HOLD (keep current plan), SELL (momentum broke/weak structure/near SL), or ADJUST_TARGET (momentum supports raising/setting target).\n" +
    'Return STRICT JSON object: {"action":"HOLD"|"SELL"|"ADJUST_TARGET","confidence":1-10,"suggested_target":number|null,"rationale":"<=25 words"}\n' +
    JSON.stringify({
      sym: symbol,
      source: params.source ?? "WATCHLIST",
      ltp: round2(currentPrice),
      entry_or_trigger: round2(entryOrTriggerPrice),
      sl: stopLoss,
      tgt: target,
      bars: formatCompactBars(candles, 10),
    });

  const geminiFn = params.geminiFn ?? callGemini;
  const res = await geminiFn({
    prompt,
    jsonMode: true,
    maxOutputTokens: 220,
    timeoutMs: 8_000,
  });

  if (!res.ok) {
    return { ...fallback(`Gemini unavailable (${res.error ?? "fallback"}).`), latency_ms: res.latency_ms };
  }

  try {
    const parsed = JSON.parse(stripJsonFences(res.text)) as Record<string, unknown>;
    const rawAction = String(parsed.action ?? "HOLD").toUpperCase();
    const action: WatchlistGeminiAdvice["action"] =
      rawAction === "SELL" ? "SELL" : rawAction === "ADJUST_TARGET" ? "ADJUST_TARGET" : "HOLD";
    const conf = Math.max(1, Math.min(10, Math.round(Number(parsed.confidence ?? 6))));
    const rawTgt = parsed.suggested_target;
    const suggestedTarget =
      rawTgt != null && Number.isFinite(Number(rawTgt)) && Number(rawTgt) > 0 ? round2(Number(rawTgt)) : target;
    return {
      symbol,
      action,
      confidence: conf,
      suggested_target: suggestedTarget,
      rationale: String(parsed.rationale ?? "").trim() || "Reviewed by Gemini.",
      used_ai: true,
      latency_ms: res.latency_ms,
    };
  } catch {
    return { ...fallback("Gemini returned invalid JSON."), latency_ms: res.latency_ms };
  }
}

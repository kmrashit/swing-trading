import { calculateZerodhaCncSellCharges } from "../charges.ts";
import { mapWithConcurrency, normalizeNseSymbol } from "../common.ts";
import { type DailyCandle } from "../eod_scan.ts";
import { round2 } from "../utils/math.ts";
import { compactHeadlines, formatCompactBars } from "./candle_summary.ts";
import { DEFAULT_GEMINI_MODEL, callGemini, stripJsonFences } from "./gemini_client.ts";
import { fetchStockNewsHeadlines } from "./news_rss.ts";

export interface GeminiHoldingReviewInput {
  symbol: string;
  qty: number;
  entry_price: number;
  entry_date: string;
  current_price: number;
  stop_loss: number;
  target: number;
  days_held: number;
  buy_charges_inr: number;
}

export interface GeminiHoldingSellOrHoldDecision {
  symbol: string;
  decision: "SELL" | "HOLD";
  confidence: number;
  trend_assessment: string;
  rationale: string;
  unrealized_net_pnl_inr: number;
  days_held: number;
}

export interface GeminiHoldingsAdvisorResult {
  used_ai: boolean;
  model: string;
  latency_ms: number;
  decisions: GeminiHoldingSellOrHoldDecision[];
  fallback_reason?: string;
}

/**
 * Shares currently open holdings (>= 3 trading days held) with Gemini along with market trends
 * and recent news to decide whether to SELL now or HOLD for target.
 */
export async function evaluateHoldingsSellOrHoldWithAi(params: {
  holdings: GeminiHoldingReviewInput[];
  candlesBySymbol: Map<string, DailyCandle[]>;
  breadth: { regime: string; pct_above_20dma: number; pct_above_50dma: number; as_of_date: string | null };
  newsBySymbol?: Record<string, string[]>;
  geminiFn?: typeof callGemini;
  fetchNewsFn?: typeof fetchStockNewsHeadlines;
}): Promise<GeminiHoldingsAdvisorResult> {
  if (params.holdings.length === 0) {
    return { used_ai: false, model: DEFAULT_GEMINI_MODEL, latency_ms: 0, decisions: [] };
  }

  const fetchNewsFn = params.fetchNewsFn ?? fetchStockNewsHeadlines;
  let newsBySymbol = params.newsBySymbol;
  if (!newsBySymbol) {
    const fetched = await mapWithConcurrency(params.holdings, 2, async (h) => ({
      symbol: h.symbol,
      headlines: await fetchNewsFn(h.symbol, 3),
    }));
    newsBySymbol = {};
    for (const f of fetched) newsBySymbol[f.symbol] = f.headlines;
  }

  const holdingMeta = new Map<string, { days_held: number; net_pnl: number }>();
  const payloadItems = params.holdings.map((h) => {
    const proceeds = round2(h.qty * h.current_price);
    const estSellFee = calculateZerodhaCncSellCharges(proceeds).total_inr;
    const netPnl = round2((h.current_price - h.entry_price) * h.qty - h.buy_charges_inr - estSellFee);
    holdingMeta.set(h.symbol, { days_held: h.days_held, net_pnl: netPnl });
    const news = compactHeadlines(newsBySymbol?.[h.symbol], 3, 90);
    return {
      sym: h.symbol,
      qty: h.qty,
      entry: h.entry_price,
      ltp: h.current_price,
      sl: h.stop_loss,
      tgt: h.target,
      days: h.days_held,
      netPnl,
      bars: formatCompactBars(params.candlesBySymbol.get(h.symbol) ?? [], 8),
      ...(news.length > 0 ? { news } : {}),
    };
  });

  const prompt =
    "NSE CNC swing portfolio advisor (3-15d holds, Zerodha fees ~₹22 round-trip). bars=MM-DD|O|H|L|C|Vol|UW%|CIR%.\n" +
    "Review open holdings (>=3d held) vs regime/breadth, bars, and news. Decide SELL now (weak breadth, breakdown, negative news, fading momentum) or HOLD for target.\n" +
    'Return STRICT JSON array: [{"symbol":"SYM.NS","decision":"SELL"|"HOLD","confidence":1-10,"trend_assessment":"...","rationale":"..."}]\n' +
    JSON.stringify({
      regime: `${params.breadth.regime} (>20DMA:${params.breadth.pct_above_20dma}%, >50DMA:${params.breadth.pct_above_50dma}%)`,
      holdings: payloadItems,
    });

  const geminiFn = params.geminiFn ?? callGemini;
  const res = await geminiFn({
    prompt,
    jsonMode: true,
    maxOutputTokens: 700,
    timeoutMs: 20_000,
  });

  if (!res.ok) {
    return {
      used_ai: false,
      model: res.model,
      latency_ms: res.latency_ms,
      decisions: [],
      fallback_reason: res.error ?? "Gemini unavailable",
    };
  }

  try {
    const raw = JSON.parse(stripJsonFences(res.text)) as unknown;
    const arr = Array.isArray(raw) ? raw : (raw as { decisions?: unknown[] })?.decisions;
    if (!Array.isArray(arr)) {
      throw new Error("Expected JSON array from Gemini sell/hold advisor.");
    }

    const decisions: GeminiHoldingSellOrHoldDecision[] = [];
    const seen = new Set<string>();
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (typeof obj.symbol !== "string") continue;
      const sym = normalizeNseSymbol(obj.symbol);
      const meta = holdingMeta.get(sym);
      if (!meta || seen.has(sym)) continue;
      seen.add(sym);

      const rawDec = String(obj.decision ?? "HOLD").toUpperCase();
      const decision: "SELL" | "HOLD" = rawDec === "SELL" ? "SELL" : "HOLD";
      const confNum = Number(obj.confidence);
      const confidence = Number.isFinite(confNum)
        ? Math.max(1, Math.min(10, Math.round(confNum)))
        : 5;

      decisions.push({
        symbol: sym,
        decision,
        confidence,
        trend_assessment:
          String(obj.trend_assessment ?? "").trim().slice(0, 180) || "Reviewed against market breadth.",
        rationale:
          String(obj.rationale ?? "").trim().slice(0, 240) || "Evaluated by Gemini advisor.",
        unrealized_net_pnl_inr: meta.net_pnl,
        days_held: meta.days_held,
      });
    }

    return {
      used_ai: decisions.length > 0,
      model: res.model,
      latency_ms: res.latency_ms,
      decisions,
      ...(decisions.length === 0 ? { fallback_reason: "No matching holding decisions returned." } : {}),
    };
  } catch (err) {
    return {
      used_ai: false,
      model: res.model,
      latency_ms: res.latency_ms,
      decisions: [],
      fallback_reason: `Invalid sell/hold JSON: ${String(err)}`,
    };
  }
}

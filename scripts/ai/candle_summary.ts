import { type DailyCandle } from "../eod_scan.ts";
import { round2 } from "../utils/math.ts";

/**
 * Summarizes the last `count` daily candles into compact JSON-friendly bar metrics
 * (OHLCV + upper wick % + close-in-range %) for Gemini prompts.
 */
export function summarizeRecentBars(
  candles: DailyCandle[],
  count = 12
): Array<Record<string, unknown>> {
  return candles.slice(-count).map((c) => {
    const o = Number(c.open);
    const h = Number(c.high);
    const l = Number(c.low);
    const cl = Number(c.close);
    const range = Math.max(0.01, h - l);
    const upperWickPct = round2(((h - Math.max(o, cl)) / range) * 100);
    const closeLocPct = round2(((cl - l) / range) * 100);
    return {
      d: String(c.date),
      o: round2(o),
      h: round2(h),
      l: round2(l),
      c: round2(cl),
      v: Number(c.volume),
      upper_wick_pct: upperWickPct,
      close_in_range_pct: closeLocPct,
    };
  });
}

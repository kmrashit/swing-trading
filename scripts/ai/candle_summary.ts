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

function formatCompactVolume(vol: number): string {
  if (!Number.isFinite(vol) || vol <= 0) return "0";
  if (vol >= 10_000) return `${Math.round(vol / 1000)}k`;
  if (vol >= 1000) return `${Math.round(vol / 100) / 10}k`;
  return String(Math.round(vol));
}

/**
 * Pipe-delimited bar formatter (`MM-DD|O|H|L|C|Vol|UW%|CIR%`) that cuts ~70% of input tokens
 * vs repeated JSON object keys while preserving OHLCV, upper-wick %, and close-in-range %.
 */
export function formatCompactBars(candles: DailyCandle[], count = 8): string[] {
  return candles.slice(-count).map((c) => {
    const dStr = String(c.date);
    const shortDate = /^\d{4}-\d{2}-\d{2}/.test(dStr) ? dStr.slice(5, 10) : dStr;
    const o = Number(c.open);
    const h = Number(c.high);
    const l = Number(c.low);
    const cl = Number(c.close);
    const range = Math.max(0.01, h - l);
    const uwPct = Math.round(((h - Math.max(o, cl)) / range) * 100);
    const cirPct = Math.round(((cl - l) / range) * 100);
    return `${shortDate}|${round2(o)}|${round2(h)}|${round2(l)}|${round2(cl)}|${formatCompactVolume(Number(c.volume))}|${uwPct}|${cirPct}`;
  });
}

/**
 * Trims news headlines (removing trailing `- Publisher` suffix when safe) to cap prompt bloat.
 */
export function compactHeadlines(
  headlines: string[] | undefined,
  limit = 3,
  maxChars = 90
): string[] {
  if (!headlines || headlines.length === 0) return [];
  return headlines
    .slice(0, limit)
    .map((raw) => {
      let s = String(raw).replace(/\s+/g, " ").trim();
      const dashIdx = s.lastIndexOf(" - ");
      if (dashIdx >= 25) {
        s = s.slice(0, dashIdx).trim();
      }
      return s.length > maxChars ? `${s.slice(0, maxChars - 1).trimEnd()}…` : s;
    })
    .filter(Boolean);
}

/**
 * Shared numeric and statistical helpers.
 */

/** Rounds a number to 2 decimal places using standard Math.round. */
export const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Computes the arithmetic mean of a non-empty numeric array. */
export const mean = (arr: readonly number[]): number =>
  arr.length === 0 ? 0 : arr.reduce((a, b) => a + b, 0) / arr.length;

/** Computes the population standard deviation of a numeric array. */
export const stddev = (arr: readonly number[]): number => {
  if (arr.length === 0) return 0;
  const avg = mean(arr);
  const variance = arr.reduce((sum, x) => sum + (x - avg) ** 2, 0) / arr.length;
  return Math.sqrt(variance);
};

/** Computes Wilder's RSI over the given period from a close price series. */
export function computeRsi(closes: readonly number[], period: number): number | null {
  if (closes.length <= period || period <= 0) return null;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff >= 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

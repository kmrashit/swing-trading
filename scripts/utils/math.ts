/**
 * Shared numeric and statistical helpers.
 */

/** Rounds a number to 2 decimal places using standard Math.round. */
export const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Computes the arithmetic mean of a non-empty numeric array. */
export const mean = (arr: readonly number[]): number =>
  arr.length === 0 ? 0 : arr.reduce((a, b) => a + b, 0) / arr.length;

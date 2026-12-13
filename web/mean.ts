/**
 * One running-mean step (`count` already includes this reading) for every web
 * average: divide before subtracting, so two finite 1e308 readings average to
 * 1e308 instead of summing to Infinity, and opposite-signed extremes average
 * to 0 instead of poisoning through an infinite difference. The plain form
 * still overflows when `mean` itself sits near the double limit (`MAX +
 * MAX/2`, or a rounding tip past it against an opposite extreme), so an
 * infinite step falls back to subtracting first (`mean` shrinks toward zero
 * before the reading's share is added), which stays finite for every pair of
 * finite extremes.
 */
export function meanStep(mean: number, count: number, value: number): number {
  const next = mean + value / count - mean / count;
  return Number.isFinite(next) ? next : mean - mean / count + value / count;
}

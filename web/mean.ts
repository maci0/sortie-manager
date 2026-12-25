/**
 * The mean after one more reading; `count` includes it. It divides before it subtracts, so that
 * readings near 1e308 do not overflow in a sum. If the mean itself is near the double limit even
 * that overflows, and it subtracts first, which stays finite for every pair of finite numbers.
 */
export function meanStep(mean: number, count: number, value: number): number {
  const next = mean + value / count - mean / count;
  return Number.isFinite(next) ? next : mean - mean / count + value / count;
}

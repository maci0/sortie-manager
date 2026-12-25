/** Seeded fuzz harness of the `tests/fuzz-*.test.ts` suites: env parsing and the PRNG. */

/** Reads FUZZ_SEED or FUZZ_ITERS. Anything but a safe non-negative integer without leading zeros throws, so a typo cannot run zero or unbounded iterations; unset or empty gives `fallback`. */
export function fuzzEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(process.env[name])}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(process.env[name])}`);
  if (String(n) !== raw) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(process.env[name])}`);
  return n;
}

/**
/**
 * Iteration count of a fuzz suite. Zero is a valid seed but not a valid count: no loop would run,
 * and every test of the file would pass having checked nothing.
 */
export function fuzzIters(fallback: number): number {
  const n = fuzzEnv("FUZZ_ITERS", fallback);
  if (n === 0) throw new Error(`FUZZ_ITERS must be a positive integer, got ${JSON.stringify(process.env.FUZZ_ITERS)} (zero iterations would pass every fuzz test without running it)`);
  return n;
}

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const pick = <T,>(rand: () => number, xs: readonly T[]): T => {
  const i = Math.floor(rand() * xs.length);
  if (!(i in xs)) throw new RangeError("Missing fuzz choice");
  return xs[i] as T;
};

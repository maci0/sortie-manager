/**
 * Shared seeded-fuzz harness for the `tests/fuzz-*.test.ts` suites: one
 * definition of the env parsing and the PRNG, instead of a copy per file
 * that can drift.
 */

/** FUZZ_SEED/FUZZ_ITERS parsed once here: anything else (non-numeric, negative, empty, or past safe-integer range) fails loudly instead of silently running zero or unbounded iterations. */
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
 * Iteration count for a fuzz suite: `fuzzEnv("FUZZ_ITERS", …)` plus the zero
 * refusal. `FUZZ_SEED=0` is a legitimate seed, but a zero iteration count
 * runs no loop at all — every test in the file passes having checked
 * nothing (15 of the 20 fuzz files did exactly that under `FUZZ_ITERS=0`),
 * so a gate that honours it reports a pass for checks that never ran.
 * Fails loudly naming the variable, like every other invalid value.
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

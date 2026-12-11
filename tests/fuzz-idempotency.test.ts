/**
 * Seeded stateful fuzzing for the dedup ledger (`src/idempotency.ts`).
 *
 * The ledger guards side effects money cannot undo lightly (provisioning a
 * machine per launch copy, installing binaries, removing a machine), so its
 * contract is a safety property over arbitrary interleavings, not a handful
 * of hand-picked sequences: within the TTL and cap, one key with one payload
 * runs its effect at most once and replays that result; one key with a
 * different payload never runs and never replays; a rejected run frees its
 * key; a claim refuses duplicates until released or expired, and a stale
 * holder cannot free its successor. The model below is written from that
 * contract, independently of the ledger's internals, and every operation is
 * checked against it after the fact. Set FUZZ_SEED / FUZZ_ITERS to replay or
 * extend; a failing iteration prints its seed and the operation trace.
 */
import { expect, test } from "bun:test";
import { DedupLedger, validIdempotencyKey, type DedupResult } from "../src/idempotency.ts";

/** FUZZ_SEED/FUZZ_ITERS parsed once here: anything else (non-numeric, negative, empty) fails loudly instead of silently running zero iterations. */
function fuzzEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(process.env[name])}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(process.env[name])}`);
  return n;
}
const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzEnv("FUZZ_ITERS", 300);

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T,>(rand: () => number, xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

const KEYS = ["k1", "k2", "k3", "__proto__", "a".repeat(40), ""] as const;
const HASHES = ["h1", "h2"] as const;

type ModelEntry =
  | { form: "result"; hash: string; value: string; at: number }
  | { form: "inflight"; hash: string; at: number }
  | { form: "claim"; hash: string; at: number; token: object };

test("fuzz: DedupLedger honours once/coalesce/claim against an independent model over random sequences", async () => {
  const rand = rng(SEED);
  for (let i = 0; i < ITERS; i++) {
    const ttlMs = pick(rand, [0, 1, 100, 1000] as const);
    const maxEntries = pick(rand, [1, 2, 3, 8] as const);
    let t = 0;
    const ledger = new DedupLedger<string>(ttlMs, maxEntries, () => t);
    const model = new Map<string, ModelEntry>();
    const trace: string[] = [`iter ${i} seed ${SEED} ttl ${ttlMs} max ${maxEntries}`];
    let effectCount = 0;
    const effects = new Map<string, number>();

    // Mirror of the ledger's retention cap: inserting past `maxEntries` evicts the oldest
    // settled entry; in-flight runs and claims are never evicted by the cap.
    const capEvict = () => {
      while (model.size >= maxEntries) {
        let victim: string | undefined;
        for (const [k, e] of model) {
          if (e.form === "result") { victim = k; break; }
        }
        if (victim === undefined) break;
        model.delete(victim);
      }
    };
    const expire = () => {
      // Model mirror of the documented retention: a settled/claim entry is gone once now-at >= ttl.
      for (const [k, e] of model) {
        if (e.form !== "inflight" && t - e.at >= ttlMs) model.delete(k);
      }
    };
    const settle = (key: string, value: string, coalesce: boolean) => {
      const e = model.get(key);
      if (!e || e.form !== "inflight") return;
      if (coalesce) model.delete(key);
      else model.set(key, { form: "result", hash: e.hash, value, at: e.at });
    };

    const ops = 1 + Math.floor(rand() * 14);
    for (let step = 0; step < ops; step++) {
      const guard = <U,>(label: string, p: Promise<U>): Promise<U> =>
        Promise.race([p, new Promise<U>((_, reject) => setTimeout(() => reject(new Error(`${label} hung past 2s\n${trace.join("\n")}`)), 2_000))]);
      const key = pick(rand, KEYS);
      const hash = pick(rand, HASHES);
      const op = pick(rand, ["once", "once", "coalesce", "claim", "release", "tick"] as const);
      expire();
      const pre = model.get(key);
      trace.push(`step ${step}: ${op} key=${JSON.stringify(key)} hash=${hash} t=${t} model=${pre ? `${pre.form}/${pre.hash}${pre.form === "result" ? "=" + pre.value : ""}@${pre.at}` : "absent"} size=${model.size}`);
      try {
        if (op === "tick") {
          t += pick(rand, [0, 1, 50, 500, 2000] as const);
          continue;
        }
        if (op === "once" || op === "coalesce") {
          const coalesce = op === "coalesce";
          const known = model.get(key);
          const shouldRun = known === undefined;
          const shouldMismatch = known !== undefined && (known.form === "claim" || known.hash !== hash);
          const tag = `effect-${++effectCount}`;
          let releaseRun!: (v: string) => void;
          let failRun!: (e: unknown) => void;
          const gate = new Promise<string>((resolve, reject) => {
            releaseRun = resolve;
            failRun = reject;
          });
          const p = (coalesce ? ledger.coalesce(key, hash, () => gate) : ledger.once(key, hash, () => gate)) as Promise<DedupResult<string>>;
          void p.catch(() => {});
          if (shouldRun) {
            capEvict();
            model.set(key, { form: "inflight", hash, at: t });
            effects.set(tag, (effects.get(tag) ?? 0) + 1);
            // A duplicate issued while this run is still in flight must join it, never run again.
            const dupTag = `dup-${++effectCount}`;
            const dupPromise = (coalesce ? ledger.coalesce(key, hash, async () => dupTag) : ledger.once(key, hash, async () => dupTag)) as Promise<DedupResult<string>>;
            const fail = rand() < 0.25;
            if (fail) failRun(new Error("boom"));
            else releaseRun(tag);
            const first = await guard("once/coalesce first", p).then(
              (r) => ({ ok: true as const, r }),
              (e: unknown) => ({ ok: false as const, e }),
            );
            const dup = await guard("duplicate", dupPromise).then(
              (r) => ({ ok: true as const, r }),
              (e: unknown) => ({ ok: false as const, e }),
            );
            if (fail) {
              expect(first.ok, `${trace.join("\n")}\nfirst should reject`).toBe(false);
              expect(dup.ok, `${trace.join("\n")}\nduplicate of a failed run should reject, never run`).toBe(false);
              model.delete(key);
            } else {
              expect(first, `${trace.join("\n")}\nfirst`).toEqual({ ok: true, r: { kind: "ran", value: tag } });
              expect(dup, `${trace.join("\n")}\nduplicate joins in-flight`).toEqual({ ok: true, r: { kind: "ran", value: tag } });
              settle(key, tag, coalesce);
            }
            expect(effects.get(dupTag) ?? 0, `${trace.join("\n")}\nduplicate effect never ran`).toBe(0);
          } else if (shouldMismatch) {
            // The gate is never opened: a mismatched call must not run its effect at all.
            const r = (await guard("mismatch", p)) as DedupResult<string>;
            expect(r, `${trace.join("\n")}\nmismatch`).toEqual({ kind: "mismatch" });
          } else {
            // Settled replay: the candidate run is not executed, the stored value comes back.
            const r = (await guard("replay", p)) as DedupResult<string>;
            const want = known!.form === "result" ? known.value : undefined;
            if (known!.form === "result" && want !== undefined) expect(r, `${trace.join("\n")}\nreplay`).toEqual({ kind: "ran", value: want });
            else throw new Error(`${trace.join("\n")}\nmodel invariant broken`);
          }
        } else if (op === "claim") {
          const known = model.get(key);
          const r = ledger.claim(key, hash);
          if (known === undefined) {
            expect(r.verdict, `${trace.join("\n")}\nclaim fresh`).toBe("claimed");
            if (r.verdict === "claimed") { capEvict(); model.set(key, { form: "claim", hash, at: t, token: r.token }); }
          } else if (known.hash !== hash) {
            expect(r.verdict, `${trace.join("\n")}\nclaim mismatch`).toBe("mismatch");
          } else {
            expect(r.verdict, `${trace.join("\n")}\nclaim hit`).toBe("hit");
          }
        } else {
          // release (both forms): with the live claim's token, a stale/forged token, or no token.
          const known = model.get(key);
          const stale = [...model.values()].filter((e): e is Extract<ModelEntry, { form: "claim" }> => e.form === "claim" && e.token !== (known?.form === "claim" ? known.token : undefined));
          const mode = pick(rand, ["live", "stale", "none"] as const);
          if (mode === "live" && known?.form === "claim") {
            ledger.release(key, known.token);
            model.delete(key);
          } else if (mode === "stale" && stale.length) {
            ledger.release(key, stale[0]!.token);
            // The model is unchanged: a forged release must not free a live claim.
          } else {
            ledger.release(key);
            if (known?.form === "claim") model.delete(key);
            else if (known === undefined) {
              // Releasing an absent key is a no-op.
            } else {
              // Unconditional release frees whatever stands (tests-only form).
              model.delete(key);
            }
          }
        }
      } catch (e) {
        if (e instanceof Error && (e.message.includes("expect") || e.message.startsWith("expect"))) throw e;
        throw new Error(`${trace.join("\n")}\nthrew: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      }
    }
    // No prototype pollution from hostile keys, ever.
    const proto = Object.prototype as Record<string, unknown>;
    for (const k of ["polluted", "h1", "effect-1"]) expect(proto[k], `iter ${i} polluted ${k}`).toBeUndefined();
  }
});

test("fuzz: validIdempotencyKey accepts exactly the bounded printable-token shape", () => {
  const rand = rng(SEED ^ 0x1de9);
  const alphabet = "abcXYZ019._- /\\\n\t\0é\"'=:;@#%";
  for (let i = 0; i < ITERS; i++) {
    let s = "";
    for (let j = 0, n = Math.floor(rand() * 140); j < n; j++) s += alphabet[Math.floor(rand() * alphabet.length)]!;
    const nulled = rand() < 0.15;
    const got = validIdempotencyKey(nulled ? null : s);
    const want = nulled || s.length < 1 || s.length > 128 || !/^[A-Za-z0-9._-]+$/.test(s) ? null : s;
    expect(got, `iter ${i} nulled=${nulled} s=${JSON.stringify(s)}`).toBe(want);
  }
});

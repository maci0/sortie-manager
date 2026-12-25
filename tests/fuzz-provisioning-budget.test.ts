/**
 * Seeded stateful fuzzing for the two launch-admission aggregates behind
 * `POST /api/launch`, `POST /api/provisioning` and the `/ws/launch` upgrade:
 * `Provisioning` (`src/provisioning.ts` — the queued-copy scheduler whose
 * slots terminals share, with idempotency-key/hash dedup, a 64-job / 80-queued
 * cap, queue-wait cancellation and 30 min settled retention) and
 * `LocalLaunchBudget` (`src/launch-budget.ts` — the serialized machine-count
 * reservation behind `reserveLaunch`). Fixed cases pin each rule alone
 * (`tests/provisioning.test.ts`, `tests/launch-budget.test.ts`); generated
 * multi-step sequences — submits, cancels, slot takes/releases, clock steps,
 * budget refusals, throwing/count-poisoned probes — were not, so a sequence
 * that double-frees a slot, over-admits a copy, loses a worker's cause, or
 * mints budget headroom from a bad count had no net.
 *
 * An independent model tracks each aggregate's documented contract: a submit
 * joins by key, or by hash while in flight (a keyed submit adopts its key
 * onto an unkeyed in-flight twin), mismatches on key-with-different-hash,
 * and only then is refused for budget, bad count, abort, or cap; copies run
 * only inside the parallel slot cap shared with terminals, each index once,
 * and a thrown worker becomes that copy's redacted failure; settled jobs
 * replay inside retention on the injected clock and sweep past it; a budget
 * reservation is admitted only when the serialized count plus held
 * reservations fits, fails closed on a bad/throwing count, and releases
 * exactly once. Scheduling transitions the model cannot predict blind (which
 * copy a freed slot starts) are read back from `list()` after a flush, then
 * the cross-checks pin what the scheduler must never do. Set FUZZ_SEED /
 * FUZZ_ITERS to replay; failures print both.
 */
import { expect, test } from "bun:test";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";
import { LocalLaunchBudget } from "../src/launch-budget.ts";
import { Provisioning } from "../src/provisioning.ts";
import type { SortieResult } from "../src/sortie.ts";
import { hasLoneSurrogate } from "../src/text.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(300);

const PARALLELS = [1, 2, 3, 4] as const;
const HASHES = ["hash-a", "hash-b", "hash-c"] as const;
const KEYS = [undefined, "key-a", "key-b"] as const;
const COUNTS = [1, 2, 3, 20, 21, 0, -1, 1.5, NaN, Infinity] as const;
const SESSION = "20261212-140000";
const RETAIN_MS = 30 * 60_000;
const CANCELLED_MSG = "Cancelled before provisioning started";

function badCount(v: number): boolean {
  return !Number.isInteger(v) || v < 1 || v > 20;
}

function leakCheck(s: string): void {
  expect(hasLoneSurrogate(s)).toBe(false);
}

type ModelCopy = { state: "cancelled" | "failed" | "queued" | "running" | "started"; message?: string; session?: string };
type ModelJob = {
  id: string;
  keys: Set<string>;
  hash: string;
  copies: ModelCopy[];
  settled?: number;
  outcome?: "ok" | "fail" | "throw";
  ran?: number[];
};

function modelView(jobs: ModelJob[]): { id: string; from: string; copies: ModelCopy[] }[] {
  return [...jobs].reverse().map((j) => ({
    id: j.id,
    from: "",
    copies: j.copies.map((c) => ({ ...c })),
  }));
}

test("fuzz: provisioning admits, joins, schedules and retains exactly as its model says", {
  timeout: 120_000,
}, async () => {
  const rand = rng(SEED ^ 0x51);
  const { restore } = captureStderr();
  try {
    for (let iter = 0; iter < ITERS; iter++) {
      const where = `iter ${iter} seed ${SEED}`;
      const parallel = pick(rand, PARALLELS);
      let t = 0;
      let seq = 0;
      const queue = new Provisioning(parallel, 60_000, () => t, () => `job-${++seq}`, () => 0);
      const jobs: ModelJob[] = [];
      const dones = new Map<string, Promise<SortieResult[]>>();
      const slots: Array<() => void> = [];
      const step = () => new Promise<void>((r) => setTimeout(r, 0));
      const flush = async () => {
        for (let k = 0; k < 3; k++) await step();
      };
      // Read the scheduler's observable state back into the model after a
      // flush, and pin the outcomes of jobs whose done has settled.
      const sync = async () => {
        await flush();
        const listed = queue.list();
        for (const entry of listed) {
          const mj = jobs.find((j) => j.id === entry.id);
          if (!mj) throw new Error(`${where} listed unknown job ${entry.id}`);
          for (let ci = 0; ci < entry.copies.length; ci++) {
            const real = entry.copies[ci] as ModelCopy;
            const mine = mj.copies[ci] as ModelCopy;
            if (real.state !== mine.state) Object.assign(mine, real);
            else if (real.message !== undefined) mine.message = real.message;
            else if (real.session !== undefined) mine.session = real.session;
            // list() omits absent optional fields; drop any stale model copy.
            if (real.message === undefined) delete mine.message;
            if (real.session === undefined) delete mine.session;
            if (real.session !== undefined) expect(real.session, `${where} session shape`).toBe(SESSION);
            if (real.message !== undefined) leakCheck(real.message);
          }
        }
        for (const mj of jobs) {
          const doneP = dones.get(mj.id);
          if (!doneP || mj.settled !== undefined) continue;
          let settled = false;
          void doneP.then(() => {
            settled = true;
          });
          await step();
          if (!settled) continue;
          mj.settled = t;
          const results = await doneP;
          expect(results.length, `${where} ${mj.id} result count`).toBe(mj.copies.length);
          const ranIdx = mj.ran ?? [];
          expect(new Set(ranIdx).size, `${where} ${mj.id} each index once`).toBe(ranIdx.length);
          for (let ci = 0; ci < results.length; ci++) {
            const r = results[ci] as SortieResult;
            const mine = mj.copies[ci] as ModelCopy;
            if (mine.state === "cancelled") {
              expect(r.ok, `${where} ${mj.id}[${ci}] cancelled stays failed`).toBe(false);
              continue;
            }
            if (mj.outcome === "ok") expect(r.ok, `${where} ${mj.id}[${ci}]`).toBe(true);
            if (mj.outcome === "fail") expect(r, `${where} ${mj.id}[${ci}]`).toMatchObject({ ok: false, kind: "backend" });
            if (mj.outcome === "throw") {
              expect(r, `${where} ${mj.id}[${ci}]`).toMatchObject({ ok: false, kind: "internal" });
              expect((r as { message: string }).message, `${where} cause kept`).toContain("backend credentials rotated");
              leakCheck((r as { message: string }).message);
            }
          }
        }
      };
      try {
        const ops = 4 + Math.floor(rand() * 10);
        for (let op = 0; op < ops; op++) {
          const action = Math.floor(rand() * 7);
          if (action === 0) {
            // Advance the retention clock, sometimes past a settled window; what already
            // settled did so before the step.
            await sync();
            t += pick(rand, [0, 60_000, RETAIN_MS + 1] as const);
            continue;
          }
          if (action === 1) {
            const slot = queue.terminalSlot();
            if (slot) slots.push(slot);
            continue;
          }
          if (action === 2 && slots.length) {
            const idx = Math.floor(rand() * slots.length);
            const rel = slots[idx] as () => void;
            slots.splice(idx, 1);
            rel();
            if (rand() < 0.3) rel(); // double free must never mint a slot
            continue;
          }
          if (action === 3) {
            await sync();
            const id = jobs.length && rand() < 0.8 ? (pick(rand, jobs) as ModelJob).id : "job-missing";
            const got = queue.cancel(id);
            const job = jobs.find((j) => j.id === id);
            expect(got, `${where} cancel ${id}`).toBe(job ? job.copies.filter((c) => c.state === "queued").length : null);
            if (job) {
              for (const c of job.copies) if (c.state === "queued") Object.assign(c, { state: "cancelled", message: CANCELLED_MSG });
            }
            continue;
          }
          if (action === 4) {
            await sync();
            expect(queue.list(), `${where} list`).toEqual(modelView(jobs));
            continue;
          }
          // Submit (actions 5-6): the model replays the documented join order.
          await sync();
          const hash = pick(rand, HASHES);
          const key = pick(rand, KEYS);
          const count = pick(rand, COUNTS);
          const admitted = rand() >= 0.2;
          // Retention sweep the model expects submit's own scan to perform.
          for (let j = jobs.length - 1; j >= 0; j--) {
            const mj = jobs[j] as ModelJob;
            if (mj.settled !== undefined && t - mj.settled >= RETAIN_MS) jobs.splice(j, 1);
          }
          const joining = (key ? jobs.find((j) => j.keys.has(key)) : undefined) ?? jobs.find((j) => j.hash === hash && j.settled === undefined);
          const outcome = pick(rand, ["ok", "fail", "throw"] as const);
          const ran: number[] = [];
          const run = async (index: number): Promise<SortieResult> => {
            ran.push(index);
            if (outcome === "throw") throw new Error("backend credentials rotated");
            if (outcome === "fail") return { ok: false, kind: "backend", message: "sortie boom", exitCode: 3 };
            return { ok: true, data: { id: SESSION } };
          };
          const got = queue.submit(hash, key, count, run, admitted);
          if (joining) {
            if (joining.hash !== hash) {
              expect(got, `${where} mismatch`).toEqual({ kind: "mismatch" });
            } else {
              if (got.kind !== "ok" || !got.replay || got.id !== joining.id) throw new Error(`${where} expected replay of ${joining.id}, got ${JSON.stringify(got)}`);
              if (key) joining.keys.add(key);
            }
          } else if (!admitted) {
            expect(got, `${where} budget`).toEqual({ kind: "budget" });
          } else if (badCount(count)) {
            expect(got, `${where} bad count`).toEqual({ kind: "full" });
          } else if (got.kind === "ok") {
            if (got.replay) throw new Error(`${where} fresh submit marked replay`);
            const mj: ModelJob = {
              id: got.id,
              keys: new Set(key ? [key] : []),
              hash,
              copies: Array.from({ length: count }, () => ({ state: "queued" }) as ModelCopy),
              outcome,
              ran,
            };
            jobs.push(mj);
            dones.set(got.id, got.done);
          } else {
            // A cap refusal (64 jobs / 80 queued) is the only remaining
            // verdict; this small queue cannot reach it, so any other shape fails.
            expect(got.kind, `${where} cap verdict`).toBe("full");
          }
          await sync();
          expect(queue.list(), `${where} list after submit`).toEqual(modelView(jobs));
        }
        // Drain: release every terminal slot and stop, so a leaked slot or
        // unsettled done fails here instead of hanging a later iteration.
        for (const rel of slots.splice(0)) rel();
        await sync();
        queue.stop();
        await flush();
        for (const [id, doneP] of dones) {
          const mine = jobs.find((j) => j.id === id);
          if (!mine) continue;
          const results = await Promise.race([
            doneP,
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`${where} ${id} never settled after stop`)), 2000)),
          ]);
          expect(results.length, `${where} ${id} final count`).toBe(mine.copies.length);
        }
        expect(queue.list().length, `${where} jobs bounded`).toBeLessThanOrEqual(64);
        for (const entry of queue.list()) {
          for (const c of entry.copies) {
            expect(["queued", "running", "started", "failed", "cancelled"]).toContain(c.state);
            if (c.message !== undefined) leakCheck(c.message);
          }
        }
      } finally {
        queue.stop();
      }
    }
  } finally {
    restore();
  }
});

const BUDGET_COUNTS = [1, 2, 3, 0, -1, 0.5, NaN, Infinity, -Infinity, 2 ** 53] as const;
const BUDGET_MAXES = [1, 2, 3, 0, -2, 1.5, NaN, Infinity] as const;
const BUDGET_CURRENTS = [0, 1, 2, 3, -1, 0.5, NaN, Infinity, 2 ** 53, null] as const;

function badBudgetArg(v: number): boolean {
  return !Number.isSafeInteger(v) || v < 1;
}

test("fuzz: launch budget admits only serialized fits, fails closed, and releases exactly once", {
  timeout: 120_000,
}, async () => {
  const rand = rng(SEED ^ 0x52);
  const { restore } = captureStderr();
  try {
    for (let iter = 0; iter < ITERS; iter++) {
      const where = `iter ${iter} seed ${SEED}`;
      const budget = new LocalLaunchBudget(() => 0);
      type Held = { release: () => void; count: number };
      const held: Held[] = [];
      let reservedModel = 0;
      // Held reservations can only be read back through admission outcomes, so
      // the model tracks them from the verdicts this loop itself admitted.
      const probes: Array<() => Promise<number | null>> = [
        async () => pick(rand, BUDGET_CURRENTS),
        async () => {
          throw new Error("info exploded");
        },
        async () => undefined as unknown as number,
      ];
      const ops = 4 + Math.floor(rand() * 8);
      for (let op = 0; op < ops; op++) {
        const action = Math.floor(rand() * 5);
        if (action === 0 && held.length) {
          const idx = Math.floor(rand() * held.length);
          const h = held[idx] as Held;
          held.splice(idx, 1);
          h.release();
          reservedModel -= h.count;
          if (rand() < 0.3) h.release(); // double release must not mint headroom
          continue;
        }
        const count = pick(rand, BUDGET_COUNTS);
        const max = pick(rand, BUDGET_MAXES);
        const probe = pick(rand, probes);
        const before = reservedModel;
        const got = await budget.reserve(count, max, probe);
        if (badBudgetArg(count) || badBudgetArg(max) || count > max) {
          expect(got, `${where} bad args`).toMatchObject({ status: 429 });
          continue;
        }
        if ("release" in got) {
          held.push({ release: got.release, count });
          reservedModel += count;
          // An admitted reservation fit the serialized count at its instant:
          // the probe value was a usable count and before + count <= max.
          expect(before + count, `${where} admitted fit`).toBeLessThanOrEqual(max);
        } else {
          // A refusal must be one of the two documented shapes, and never a
          // silent admission of a poisoned count past a full store.
          expect([429, 503]).toContain(got.status);
          leakCheck(got.message);
        }
      }
      for (const h of held.splice(0)) h.release();
      // After every release the budget is whole again: a clean count at a
      // fitting max admits, and a poisoned one still fails closed.
      const clean = await budget.reserve(1, 1, async () => 0);
      expect("release" in clean, `${where} whole after releases`).toBe(true);
      if ("release" in clean) clean.release();
      expect(await budget.reserve(1, 2, async () => null), `${where} null fails closed`).toMatchObject({ status: 503 });
    }
  } finally {
    restore();
  }
});

test("fuzz: launch budget counts a held reservation against concurrent reserves", async () => {
  const rand = rng(SEED ^ 0x53);
  for (let iter = 0; iter < Math.min(ITERS, 120); iter++) {
    const where = `iter ${iter} seed ${SEED}`;
    const budget = new LocalLaunchBudget(() => 0);
    const max = pick(rand, [2, 3, 4] as const);
    const gate = Promise.withResolvers<number>();
    const first = budget.reserve(1, max, () => gate.promise);
    const second = budget.reserve(1, max, async () => 1);
    gate.resolve(1);
    const [a, b] = await Promise.all([first, second]);
    // Serialized admission: the second reserve's count ran after the first
    // took its reservation, so with max=2 (current 1 + held 1 + claim 1 > 2)
    // it refuses; with room left it admits. Either way exactly the model's
    // reservation is held, never both counted against the same free slot.
    expect("release" in a, `${where} first admits`).toBe(true);
    if (max === 2) expect(b, `${where} second over budget`).toMatchObject({ status: 429 });
    else expect("release" in b, `${where} second fits`).toBe(true);
    if ("release" in a) a.release();
    if ("release" in b) b.release();
    const after = await budget.reserve(1, max, async () => 0);
    expect("release" in after, `${where} whole after concurrent releases`).toBe(true);
    if ("release" in after) after.release();
  }
});

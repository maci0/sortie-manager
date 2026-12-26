import { defined } from "../defined.ts";
import { pastMs } from "./clock.ts";
import { SESSION_ID } from "./session.ts";
import type { SortieResult } from "./sortie.ts";
import { errMessage } from "./error.ts";
import { errFields, logLine } from "./log.ts";
import { ridField } from "./requestctx.ts";
import { redact } from "./redact.ts";
import { MAX_TIMER_MS, REAL_TIMERS, type CollectTimers } from "./timers.ts";
import { tailChars } from "./text.ts";

/** Longer than sortie's own limits for a launch, an hour plus two minutes to undo a failed one: a client killed sooner leaves its machine and deploy key behind. */
export const PROVISION_RUNTIME_MS: number = 65 * 60_000;
/** How long a copy may wait for a free slot. */
const QUEUE_WAIT_MS = 10 * 60_000;
const RETAIN_MS = 30 * 60_000;
const MAX_JOBS = 64;

type Copy = { state: "queued" | "running" | "started" | "failed" | "cancelled"; result?: SortieResult };
type Job = {
  id: string;
  /** The folder of the checkout: what the page calls the batch. */
  from: string;
  key?: string;
  /** Every client key that joined this job in flight; the first is in `key`. A retry under one of
   * them replays the settled job and does not provision a second fleet. */
  keys?: Set<string>;
  hash: string;
  copies: Copy[];
  run?: (index: number, signal: AbortSignal) => Promise<SortieResult>;
  /** Called once for each copy that started, failed or was cancelled. */
  ended?: () => void;
  settled?: number;
  timer?: ReturnType<typeof setTimeout>;
  done: Promise<SortieResult[]>;
  resolve: (results: SortieResult[]) => void;
};
type ProvisionView = { id: string; from: string; copies: { state: Copy["state"]; message?: string; session?: string; warnings?: string[] }[] };

function failure(kind: string, message: string): SortieResult {
  return { ok: false, kind, message, exitCode: -1 };
}

/** `logged`: the cause of this failure is in the log already. */
type Settled = SortieResult & { logged?: boolean };

export class Provisioning {
  private readonly jobs = new Map<string, Job>();
  private readonly controller = new AbortController();
  private readonly parallel: number;
  private readonly waitMs: number;
  private readonly now: () => number;
  private readonly ts: () => number;
  private readonly mintId: () => string;
  private readonly timers: CollectTimers;
  private active = 0;
  private readonly claims = new Set<string>();

  // Clocks and ids a test can replace (`Config.now`, `Config.jobId`), so retention and listed job
  // ids repeat exactly; the ids are no credentials. `now` measures retention and is monotonic, so
  // it must never stamp a log line (see clock.ts): `ts`, the wall clock, does.
  constructor(parallel = 4, waitMs: number = QUEUE_WAIT_MS, now: () => number = () => performance.now(), mintId: () => string = () => Bun.randomUUIDv7(), ts: () => number = () => Date.now(), timers?: CollectTimers) {
    // A NaN `parallel` would admit any number of launches (`active >= NaN` is never true), and a
    // wait of zero or NaN would cancel every queued copy on the first timer tick.
    if (!Number.isSafeInteger(parallel) || parallel < 1) throw new Error("provisioning parallel must be a positive integer");
    // Past `MAX_TIMER_MS` a timer fires after 1 ms, which would cancel them too.
    if (!Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > MAX_TIMER_MS) throw new Error("provisioning wait must be a positive integer");
    this.parallel = parallel;
    this.waitMs = waitMs;
    this.now = now;
    this.ts = ts;
    this.mintId = mintId;
    this.timers = timers ?? REAL_TIMERS;
  }

  submit(hash: string, key: string | undefined, count: number, run: NonNullable<Job["run"]>, admitted = true, ended?: () => void, from = ""): { kind: "ok"; id: string; done: Promise<SortieResult[]>; replay?: true; joined?: true } | { kind: "full" | "mismatch" | "budget" } {
    let hashMatch: [string, Job] | undefined;
    for (const [id, j] of this.jobs) {
      if (j.settled !== undefined && pastMs(this.now(), j.settled, RETAIN_MS)) {
        this.jobs.delete(id);
        continue;
      }
      // The key is compared with every job, settled ones included, before any match by hash
      // counts: a key used again with another hash must answer `mismatch`, also when a job in
      // flight has the new hash.
      if (key && (j.key === key || j.keys?.has(key))) {
        if (j.hash !== hash) return { kind: "mismatch" };
        return { kind: "ok", id, done: j.done, replay: true };
      }
      // Cancelled copies never run, so a job with one cannot answer for a new submission.
      if (!hashMatch && j.hash === hash && j.settled === undefined && !j.copies.some((c) => c.state === "cancelled")) hashMatch = [id, j];
    }
    if (hashMatch) {
      const [id, j] = hashMatch;
      if (key && !j.key) j.key = key;
      if (key) { j.keys ??= new Set(); j.keys.add(key); }
      return { kind: "ok", id, done: j.done, replay: true, joined: true };
    }
    if (!admitted) return { kind: "budget" };
    if (!Number.isInteger(count) || count < 1 || count > 20 || this.controller.signal.aborted || this.jobs.size >= MAX_JOBS) return { kind: "full" };
    let queued = 0;
    for (const j of this.jobs.values()) for (const c of j.copies) if (c.state === "queued") queued++;
    if (queued + count > 80) return { kind: "full" };
    const id = this.mintId();
    const { promise: done, resolve } = Promise.withResolvers<SortieResult[]>();
    const job: Job = { id, from, ...(key ? { key } : {}), hash, copies: Array.from({ length: count }, () => ({ state: "queued" })), run, ...(ended ? { ended } : {}), done, resolve };
    this.jobs.set(id, job);
    job.timer = this.timers.setTimeout(() => this.cancel(id, "Provisioning queue wait limit reached"), this.waitMs);
    this.pump();
    return { kind: "ok", id, done };
  }

  list(): ProvisionView[] {
    return [...this.jobs.values()].reverse().map((job) => ({
      id: job.id,
      from: job.from,
      copies: job.copies.map(({ state, result }) => {
        if (!result) return { state };
        if (!result.ok) return { state, message: result.message };
        const id = (result.data as { id?: unknown } | null)?.id;
        const session = typeof id === "string" && SESSION_ID.test(id) ? id : undefined;
        const warnings = result.warnings?.length ? result.warnings : undefined;
        // The page shows a copy's message in place of its session.
        const message = warnings && [...(session ? [session] : []), warnings.join("; ")].join(": ");
        return { state, ...(session ? { session } : {}), ...(message ? { message } : {}), ...(warnings ? { warnings } : {}) };
      }),
    }));
  }

  /** Cancels the queued copies of a job. Returns how many, or null for an unknown job. */
  cancel(id: string, message = "Cancelled before provisioning started"): number | null {
    const job = this.jobs.get(id);
    if (!job) return null;
    let cancelled = 0;
    for (const copy of job.copies) {
      if (copy.state !== "queued") continue;
      cancelled++;
      copy.state = "cancelled";
      copy.result = failure("cancelled", message);
      job.ended?.();
    }
    this.settle(job);
    this.pump();
    return cancelled;
  }

  /** Claims `hash` before the caller awaits anything, so the same launch over the other transport cannot pass its own check meanwhile. Null when the hash is taken. The returned release may be called twice. */
  claimHash(hash: string, joinable = false): (() => void) | null {
    // An HTTP launch (`joinable`) joins a job in flight through `submit`, so it gets a release
    // that does nothing. A terminal launch cannot join a job and is refused.
    let inFlight = false;
    for (const job of this.jobs.values()) if (job.hash === hash && job.settled === undefined) { inFlight = true; break; }
    if (inFlight) return joinable ? () => {} : null;
    if (this.claims.has(hash)) return null;
    this.claims.add(hash);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.claims.delete(hash);
    };
  }

  terminalSlot(): (() => void) | null {
    // No await between the check and the claim.
    if (this.active >= this.parallel || this.controller.signal.aborted) return null;
    this.active++;
    let released = false;
    return () => {
      // Several ways to end a terminal reach this release: a second decrement would let more than
      // `parallel` launches run.
      if (released) return;
      released = true;
      this.active--;
      this.pump();
    };
  }

  stop(): void {
    this.controller.abort();
    for (const id of this.jobs.keys()) this.cancel(id, "Manager shut down before provisioning started");
  }

  private settle(job: Job): void {
    if (!job.copies.some((copy) => copy.state === "queued") && job.timer) {
      this.timers.clearTimeout(job.timer);
      delete job.timer;
    }
    if (job.settled !== undefined || job.copies.some((copy) => !copy.result)) return;
    job.settled = this.now();
    delete job.run;
    job.resolve(job.copies.map((copy) => defined(copy.result)));
  }

  private pump(): void {
    if (this.controller.signal.aborted) return;
    for (const job of this.jobs.values()) {
      if (job.settled !== undefined) continue;
      for (const [index, copy] of job.copies.entries()) {
        if (this.active >= this.parallel) return;
        if (copy.state !== "queued") continue;
        copy.state = "running";
        this.active++;
        void Promise.resolve().then(() => {
          // `settle` deletes `run`. Should a copy still be queued then, it fails here and gives
          // its slot back.
          const run = job.run;
          if (!run) throw new Error("provisioning worker missing after job settled");
          return run(index, this.controller.signal);
        }).catch((e: unknown) => {
          // The cause goes into the copy's message, redacted and cut like every remote text, and
          // into the log with job and copy.
          const cause = tailChars(redact(errMessage(e)), 500);
          logLine("warn", "provisioning copy failed", { ...ridField(), job: job.id, copy: index, ...errFields(e) }, undefined, this.ts);
          const failed: Settled = { ...failure("internal", cause ? `Provisioning worker failed: ${cause}` : "Provisioning worker failed"), logged: true };
          return failed;
        }).then((result: Settled) => {
          // A worker can return a failure without throwing: that one is logged here.
          const { logged, ...copyResult } = result;
          if (!copyResult.ok && !logged) logLine("warn", "provisioning copy failed", { ...ridField(), job: job.id, copy: index, kind: copyResult.kind, exitCode: copyResult.exitCode }, undefined, this.ts);
          copy.result = copyResult;
          copy.state = copyResult.ok ? "started" : "failed";
          job.ended?.();
          this.active--;
          this.settle(job);
          this.pump();
        });
      }
      this.settle(job);
    }
  }
}

import { defined } from "../defined.ts";
import { pastMs } from "./clock.ts";
import { SESSION_ID } from "./session.ts";
import type { SortieResult } from "./sortie.ts";
import { errFields, errMessage, logLine } from "./log.ts";
import { ridField } from "./requestctx.ts";
import { redact } from "./redact.ts";
import { MAX_TIMER_MS, type CollectTimers } from "./spawn.ts";
import { tailChars } from "./text.ts";

export const PROVISION_RUNTIME_MS: number = 10 * 60_000;
const RETAIN_MS = 30 * 60_000;
const MAX_JOBS = 64;

type Copy = { state: "queued" | "running" | "started" | "failed" | "cancelled"; result?: SortieResult };
type Job = {
  id: string;
  key?: string;
  /** Every client key that joined this job in flight (the first key in `key`): a
   * same-hash retry under a second key replays the settled job instead of
   * provisioning a second fleet when its own key was never stored. */
  keys?: Set<string>;
  hash: string;
  copies: Copy[];
  run?: (index: number, signal: AbortSignal) => Promise<SortieResult>;
  settled?: number;
  timer?: ReturnType<typeof setTimeout>;
  done: Promise<SortieResult[]>;
  resolve: (results: SortieResult[]) => void;
};
type ProvisionView = { id: string; copies: { state: Copy["state"]; message?: string; session?: string }[] };

function failure(kind: string, message: string): SortieResult {
  return { ok: false, kind, message, exitCode: -1 };
}

/** A settled copy that already logged its cause in the thrown arm (`logged`). */
type Settled = SortieResult & { logged?: boolean };

/** Timer seam for the queue-wait deadline: the one `CollectTimers` shape (`src/spawn.ts`), carried by `Config.timers`. Production real timers by default; a seeded test passes its simulated queue so advancing simulated time cancels a queued job instead of waiting real `waitMs`. A fake returns its own handle cast to `ReturnType<typeof setTimeout>`, as in `tests/spawn-clocks.test.ts`. */
export type ProvisionTimers = CollectTimers;

export class Provisioning {
  private readonly jobs = new Map<string, Job>();
  private readonly controller = new AbortController();
  private readonly parallel: number;
  private readonly waitMs: number;
  private readonly now: () => number;
  private readonly ts: () => number;
  private readonly mintId: () => string;
  private readonly timers: ProvisionTimers;
  private active = 0;
  private readonly claims = new Set<string>();

  // `now`/`mintId` are the injectable seams (mirroring `Config.now`/`Config.jobId`): production
  // defaults keep real monotonic time and crypto UUIDs; a test or simulation passes its clock
  // and a counter so retention expiry and listed job ids replay byte-for-byte. Neither is a credential.
  // `ts` is the wall clock stamping log lines — `now` above measures retention on a monotonic
  // clock and must never stamp a log line (see clock.ts); it defaults to the real wall clock
  // (ALS-bound per-request `ts` still wins inside a request via logLine's bound clock).
  constructor(parallel = 4, waitMs: number = PROVISION_RUNTIME_MS, now: () => number = () => performance.now(), mintId: () => string = () => crypto.randomUUID(), ts: () => number = () => Date.now(), timers?: ProvisionTimers) {
    // The slot cap and the queue-wait bound are this aggregate's own invariants, guarded here
    // like `bounded()` guards its parallel: a NaN parallel admits unlimited terminal slots
    // (`active >= NaN` never holds), a fractional one admits its ceiling, and a non-positive
    // or NaN wait cancels every queued copy on the first timer tick instead of after the wait.
    if (!Number.isSafeInteger(parallel) || parallel < 1) throw new Error("provisioning parallel must be a positive integer");
    // Past `MAX_TIMER_MS` the one queue-wait timer clamps to 1 ms and cancels queued copies at once.
    if (!Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > MAX_TIMER_MS) throw new Error("provisioning wait must be a positive integer");
    this.parallel = parallel;
    this.waitMs = waitMs;
    this.now = now;
    this.ts = ts;
    this.mintId = mintId;
    this.timers = timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) };
  }

  submit(hash: string, key: string | undefined, count: number, run: NonNullable<Job["run"]>, admitted = true): { kind: "ok"; id: string; done: Promise<SortieResult[]>; replay?: true } | { kind: "full" | "mismatch" | "budget" } {
    for (const [id, j] of this.jobs) {
      if (j.settled !== undefined && pastMs(this.now(), j.settled, RETAIN_MS)) this.jobs.delete(id);
      // Key and hash are separate scopes and either can join an overlapping job: a keyed
      // launch is held by the page across retries, so an unkeyed retry of the same spec
      // (second tab, curl) must join its in-flight copies, not provision a second fleet;
      // a keyed retry of an unkeyed in-flight job likewise joins it and adopts the key,
      // so a later keyed retry still replays the settled job within retention. Every
      // key that joins in flight is remembered, not only the first: a second tab's
      // distinct key must replay too, or its lost-response retry after settle would
      // provision a second fleet under the same logical operation.
      else if (key ? j.key === key || j.keys?.has(key) || (j.hash === hash && j.settled === undefined) : j.hash === hash && j.settled === undefined) {
        if (j.hash !== hash) return { kind: "mismatch" };
        if (key && !j.key) j.key = key;
        if (key) { j.keys ??= new Set(); j.keys.add(key); }
        return { kind: "ok", id, done: j.done, replay: true };
      }
    }
    if (!admitted) return { kind: "budget" };
    if (!Number.isInteger(count) || count < 1 || count > 20 || this.controller.signal.aborted || this.jobs.size >= MAX_JOBS) return { kind: "full" };
    // Queued-copy headroom counted in place: routing it through `list()` built the whole
    // view (reversed copy, per-copy map, session-id test) on every submit so a lone
    // `.filter` could count the queued states.
    let queued = 0;
    for (const j of this.jobs.values()) for (const c of j.copies) if (c.state === "queued") queued++;
    if (queued + count > 80) return { kind: "full" };
    const id = this.mintId();
    const { promise: done, resolve } = Promise.withResolvers<SortieResult[]>();
    const job: Job = { id, ...(key ? { key } : {}), hash, copies: Array.from({ length: count }, () => ({ state: "queued" })), run, done, resolve };
    this.jobs.set(id, job);
    job.timer = this.timers.setTimeout(() => this.cancel(id, "Provisioning queue wait limit reached"), this.waitMs);
    this.pump();
    return { kind: "ok", id, done };
  }

  list(): ProvisionView[] {
    return [...this.jobs.values()].reverse().map((job) => ({
      id: job.id,
      copies: job.copies.map(({ state, result }) => {
        if (!result) return { state };
        if (!result.ok) return { state, message: result.message };
        const id = (result.data as { id?: unknown } | null)?.id;
        return typeof id === "string" && SESSION_ID.test(id) ? { state, session: id } : { state };
      }),
    }));
  }

  cancel(id: string, message = "Cancelled before provisioning started"): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    for (const copy of job.copies) {
      if (copy.state !== "queued") continue;
      copy.state = "cancelled";
      copy.result = failure("cancelled", message);
    }
    this.settle(job);
    this.pump();
    return true;
  }

  /** A job with this spec hash is still running (not settled): the cross-transport
   * launch guard peeks it before an attached terminal starts a second machine for
   * a launch HTTP provisioning is already running. Read-only: joining/replaying a
   * terminal stream is impossible, so the caller refuses instead. */
  hasInFlight(hash: string): boolean {
    for (const job of this.jobs.values()) if (job.hash === hash && job.settled === undefined) return true;
    return false;
  }

  /** Claim `hash` in flight synchronously, before any await, so a concurrent duplicate on another transport cannot also pass its guard during the claimant's awaits. `release` is idempotent; a hash is claimable again once released. */
  claimHash(hash: string, joinable = false): (() => void) | null {
    // An in-flight job is joinable via submit()'s replay, not a duplicate: handing back a no-op release for it lets the HTTP caller join instead of 409ing. Only a bare claim (a claimant still in reserveLaunch, no job yet) refuses. A terminal launch cannot join a job, so its caller passes joinable=false and an in-flight job refuses.
    if (this.hasInFlight(hash)) return joinable ? () => {} : null;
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
    // Checked and claimed in this synchronous turn (see claimHash).
    if (this.active >= this.parallel || this.controller.signal.aborted) return null;
    this.active++;
    let released = false;
    return () => {
      // Idempotent: the WS open/close/exited paths can each reach this release for one
      // terminal; a second decrement would drive `active` negative and admit more than
      // `parallel` streams (the same guard the launch budget's release carries).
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
    if (!job.copies.some((copy) => copy.state === "queued") && job.timer) this.timers.clearTimeout(job.timer);
    if (job.settled !== undefined || job.copies.some((copy) => !copy.result)) return;
    job.settled = this.now();
    delete job.run;
    job.resolve(job.copies.map((copy) => defined(copy.result)));
  }

  private pump(): void {
    if (this.controller.signal.aborted) return;
    for (const job of this.jobs.values()) {
      for (const [index, copy] of job.copies.entries()) {
        if (this.active >= this.parallel) return;
        if (copy.state !== "queued") continue;
        copy.state = "running";
        this.active++;
        void Promise.resolve().then(() => {
          // A settled job deleted its run: a queued copy of it must fail visibly
          // (decrementing the lease below) instead of throwing on defined() and
          // silently leaking the slot. The catch names it like every worker error.
          const run = job.run;
          if (!run) throw new Error("provisioning worker missing after job settled");
          return run(index, this.controller.signal);
        }).catch((e: unknown) => {
          // A thrown worker error is the copy's answer, but its cause must not vanish: surface
          // it in the per-copy message (redacted, bounded like every remote line) and log it
          // with the job/copy so the operator can pivot from the UI state to the cause.
          const cause = tailChars(redact(errMessage(e)), 500);
          logLine("warn", "provisioning copy failed", { ...ridField(), job: job.id, copy: index, ...errFields(e) }, undefined, this.ts);
          const failed: Settled = { ...failure("internal", cause ? `Provisioning worker failed: ${cause}` : "Provisioning worker failed"), logged: true };
          return failed;
        }).then((result: Settled) => {
          // A worker may return an ordinary failed SortieResult without throwing
          // or logging (a bare test worker); count it here so every failed copy
          // reads on /metrics, pivoting by job/copy from this line. The thrown
          // arm above already named its cause, so it logs once.
          const { logged, ...copyResult } = result;
          if (!copyResult.ok && !logged) logLine("warn", "provisioning copy failed", { ...ridField(), job: job.id, copy: index, kind: copyResult.kind, exitCode: copyResult.exitCode }, undefined, this.ts);
          copy.result = copyResult;
          copy.state = copyResult.ok ? "started" : "failed";
          this.active--;
          this.settle(job);
          this.pump();
        });
      }
      this.settle(job);
    }
  }
}

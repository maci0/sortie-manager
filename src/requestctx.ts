/**
 * `src/server.ts` binds one store per request via `enterRequest`; `runInRequest` binds one
 * for a callback only, for tests. Deep calls (`sshProbe`, `sortieJSON`) can log failures with the response’s
 * `x-request-id` and count completed local calls in the serving registry without passing
 * either through helpers. Never share log context: a request store carries its rid and
 * clock, so two requests' lines never merge. Around that, one process-level default
 * (`bindProcessContext`, this process's one server) supplies the registry, the
 * log ring and the wall clock for work that outlives or precedes any request —
 * collector/terminal/desktop stream callbacks, provisioning retries, the global
 * escape handlers — which otherwise counted nothing, reached no ring a
 * `/api/logs` pivot could find, and stamped the real wall clock a seeded replay
 * cannot fix. The default adds no rid: background lines stay rid-less, named by
 * their own fields (`id`, `kind`, `job`). Startup before `startServer` and tests
 * without a server keep the old null context.
 *
 * A leaf module: it names the registry only through the structural
 * `SortieCounter` surface `sortie.ts` actually calls, so the log sink
 * (`log.ts`) and every other low-level consumer depend on this context,
 * never on the concrete `Registry` in `registry.ts` (its `sortie_manager_*`
 * series surface). `Registry` satisfies `SortieCounter` structurally.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { LogEntry } from "./logtypes.ts";

/** The one registry call dependency instrumentation makes: count one finished `sortie -o json` call. */
interface SortieCounter {
  sortieEnd(kind: string, outcome: string, seconds: number): void;
  unhandledEscape?(kind: string): void;
}

type CaptureLog = (entry: LogEntry) => void;
const requestContext = new AsyncLocalStorage<{ rid: string; reg: SortieCounter | null; captureLog?: CaptureLog; now?: () => number }>();

// This process's one server's registry + log ring + wall clock, bound once by `startServer` and cleared
// by its `stopAll`. Only a fallback: an ALS store (even a rid-less re-entered one) always wins.
let processReg: SortieCounter | null = null;
let processCapture: CaptureLog | undefined;
let processNow: (() => number) | undefined;

/** Bind the process default registry/ring/clock for background work (see module doc). Rebinding replaces it; `clearProcessContext` (server stop) drops it so a stopped server's counters never absorb a later process's lines. */
export function bindProcessContext(reg: SortieCounter | null, captureLog?: CaptureLog, now?: () => number): void {
  processReg = reg;
  processCapture = captureLog;
  processNow = now;
}

export function clearProcessContext(reg?: SortieCounter | null, captureLog?: CaptureLog, now?: () => number): void {
  // Identity-checked: a stop of an older server must not clear a successor's bind.
  if (reg !== undefined && processReg !== reg) return;
  if (captureLog !== undefined && processCapture !== captureLog) return;
  if (now !== undefined && processNow !== now) return;
  processReg = null;
  processCapture = undefined;
  processNow = undefined;
}

export function currentLogCapture(): CaptureLog | undefined {
  // An ALS store suppresses the process default even when it names no capture (the
  // `/api/logs` self-exclusion, a `runInRequest` lane): only a store-less execution
  // (background callback, escape handler) falls back, mirroring `currentRegistry`.
  const store = requestContext.getStore();
  return store ? store.captureLog : processCapture;
}

/** Snapshot of the current request store as a callback that re-enters it (`AsyncLocalStorage.snapshot`), for work handed to a queue from inside a request (`provisioning.submit` in `src/server.ts`): the job body then logs/counts under the asking request, not the process default. The store itself stays private to this leaf; callers name only the snapshot. */
export function snapshotRequestContext(): <T>(fn: () => T) => T {
  // Static `AsyncLocalStorage.snapshot()` (Bun/Node expose no instance method):
  // it captures the current store for every ALS instance, this leaf's included.
  return AsyncLocalStorage.snapshot();
}

export function runInRequest<T>(rid: string, reg: SortieCounter | null, fn: () => T, now?: () => number): T {
  return requestContext.run({ rid, reg, ...(now ? { now } : {}) }, fn);
}

/** The wall clock bound for this request, when the server bound one: deep `logLine` calls that cannot take `ts` still stamp the injected instant, so one seed replays every line. Outside a request store the process default (`bindProcessContext`) supplies it, so background lines replay too; an ALS store without a clock still wins (no clock), mirroring `currentRegistry`. */
export function currentLogClock(): (() => number) | undefined {
  const store = requestContext.getStore();
  return store ? store.now : processNow;
}

export function currentRequestId(): string | null {
  return requestContext.getStore()?.rid ?? null;
}

export function currentRegistry(): SortieCounter | null {
  // An ALS store with an explicit null reg (a re-entered test lane) suppresses the default:
  // only a store-less execution (background callback, escape handler) falls back.
  const store = requestContext.getStore();
  return store ? store.reg : processReg;
}

/**
 * `enterWith` twin of `runInRequest`, for the one monolithic `fetch` handler in `src/server.ts`:
 * binds rid + registry for the handler's own async execution and every continuation it spawns
 * (probes, timers, spawned-process callbacks), which is exactly the request's lifetime.
 */
export function enterRequest(rid: string, reg: SortieCounter | null, captureLog?: CaptureLog, now?: () => number): void {
  requestContext.enterWith({ rid, reg, ...(captureLog ? { captureLog } : {}), ...(now ? { now } : {}) });
}

// Bound rid as a log field, or nothing outside a request: WS streams and stream callbacks share one shape instead of re-spreading the null check per site. Empty rid (re-entered test lane) counts as unbound.
export function ridField(): { rid: string } | Record<string, never> {
  const rid = currentRequestId();
  return rid !== null && rid !== "" ? { rid } : {};
}

/**
 * Request-scoped context. `src/server.ts` binds one store per request with `enterRequest`;
 * `runInRequest` binds one for a callback only, for tests. Deep calls (`sshProbe`,
 * `sortieJSON`) can then log failures with the response's `x-request-id` and count calls in
 * the serving registry without either being passed through helpers. Each request has its own
 * store, so the lines of two requests never mix.
 *
 * Work outside any request (collector, terminal and desktop stream callbacks, the global
 * escape handlers) uses the process default that `bindProcessContext` sets for this process's
 * one server: the registry, the log ring and the wall clock. Without it those calls would
 * count nothing, their lines would be missing from `/api/logs`, and a replayed run would stamp
 * them with the real clock. The default carries no rid: background lines are found by their
 * own fields (`id`, `kind`, `job`). Startup before `startServer`, and tests without a server,
 * have no context at all.
 *
 * A leaf: it knows the registry only as `SortieCounter`, the calls it needs, so `log.ts` and
 * the other low-level modules do not depend on `registry.ts`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { LogEntry } from "./logtypes.ts";

/** The registry calls made through this context: one finished `sortie -o json` call, one uncaught escape. */
interface SortieCounter {
  sortieEnd(kind: string, outcome: string, seconds: number): void;
  unhandledEscape?(kind: string): void;
}

type CaptureLog = (entry: LogEntry) => void;
const requestContext = new AsyncLocalStorage<{ rid: string; reg: SortieCounter | null; captureLog?: CaptureLog; now?: () => number }>();

// The process default. Only a fallback: a request store always wins, even one without a rid.
let processReg: SortieCounter | null = null;
let processCapture: CaptureLog | undefined;
let processNow: (() => number) | undefined;

/** Sets the process default (see above), replacing an earlier one. `clearProcessContext` drops it when the server stops, so a stopped server's registry never counts later work. */
export function bindProcessContext(reg: SortieCounter | null, captureLog?: CaptureLog, now?: () => number): void {
  processReg = reg;
  processCapture = captureLog;
  processNow = now;
}

export function clearProcessContext(reg?: SortieCounter | null, captureLog?: CaptureLog, now?: () => number): void {
  // An older server that stops must not clear its successor's default.
  if (reg !== undefined && processReg !== reg) return;
  if (captureLog !== undefined && processCapture !== captureLog) return;
  if (now !== undefined && processNow !== now) return;
  processReg = null;
  processCapture = undefined;
  processNow = undefined;
}

export function currentLogCapture(): CaptureLog | undefined {
  // A request store without a capture (`/api/logs`, which keeps its own lines out;
  // `runInRequest`) means none: only code outside any store falls back to the process default.
  const store = requestContext.getStore();
  return store ? store.captureLog : processCapture;
}

/** Captures the current request store and returns a function that runs a callback inside it, for work queued from a request (`provisioning.submit` in `src/server.ts`): the job then logs and counts under the request that asked for it. */
export function snapshotRequestContext(): <T>(fn: () => T) => T {
  return AsyncLocalStorage.snapshot();
}

export function runInRequest<T>(rid: string, reg: SortieCounter | null, fn: () => T, now?: () => number): T {
  return requestContext.run({ rid, reg, ...(now ? { now } : {}) }, fn);
}

/** The wall clock for log lines whose caller cannot pass one, so a replayed run stamps every line alike. Falls back to the process default as `currentLogCapture` does. */
export function currentLogClock(): (() => number) | undefined {
  const store = requestContext.getStore();
  return store ? store.now : processNow;
}

export function currentRequestId(): string | null {
  return requestContext.getStore()?.rid ?? null;
}

export function currentRegistry(): SortieCounter | null {
  // As in `currentLogCapture`: a store with a null registry counts nowhere.
  const store = requestContext.getStore();
  return store ? store.reg : processReg;
}

/**
 * Binds the context for the rest of the calling async execution and everything it starts
 * (probes, timers, process callbacks): the lifetime of one request in the `fetch` handler of
 * `src/server.ts`.
 */
export function enterRequest(rid: string, reg: SortieCounter | null, captureLog?: CaptureLog, now?: () => number): void {
  requestContext.enterWith({ rid, reg, ...(captureLog ? { captureLog } : {}), ...(now ? { now } : {}) });
}

// The bound rid as a log field, or nothing outside a request. An empty rid counts as none.
export function ridField(): { rid: string } | Record<string, never> {
  const rid = currentRequestId();
  return rid !== null && rid !== "" ? { rid } : {};
}

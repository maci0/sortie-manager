/**
 * Request-scoped `AsyncLocalStorage` context (`enterRequest`, `runInRequest`) plus server-wide
 * fallback (`bindProcessContext`) for background streams/timers (no `rid`). Leaf referencing
 * registry as `SortieCounter` so `log.ts` stays independent of `registry.ts`.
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

/** Captures current request store to propagate `rid`/registry into queued async work (e.g. `provisioning.submit`). */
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

/** Binds request context for the rest of the current async execution (`fetch` handler lifetime). */
export function enterRequest(rid: string, reg: SortieCounter | null, captureLog?: CaptureLog, now?: () => number): void {
  requestContext.enterWith({ rid, reg, ...(captureLog ? { captureLog } : {}), ...(now ? { now } : {}) });
}

// The bound rid as a log field, or nothing outside a request. An empty rid counts as none.
export function ridField(): { rid: string } | Record<string, never> {
  const rid = currentRequestId();
  return rid !== null && rid !== "" ? { rid } : {};
}

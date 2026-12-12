/**
 * Request-scoped context bound once per `/api` or `/metrics` handling
 * (`runInRequest` / `enterRequest`, bound in `src/server.ts`), read by
 * dependency instrumentation deep in the call tree (`sshProbe`,
 * `sortieJSON`) so a failure line pivots on the response's `x-request-id`
 * and a finished local call lands on the serving registry without
 * threading either through every helper. Absent outside a request
 * (startup, WebSocket streams, tests). Request-scoped, never a shared log
 * context: one store, bound once per request.
 *
 * A leaf module: it names the registry only through the structural
 * `SortieCounter` surface `sortie.ts` actually calls, so the log sink
 * (`log.ts`) and every other low-level consumer depend on this context,
 * never on the concrete `Registry` in `registry.ts` (its `sortie_manager_*`
 * series surface). `Registry` satisfies `SortieCounter` structurally.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { LogEntry } from "./log-search.ts";

/** The one registry call dependency instrumentation makes: count one finished `sortie -o json` call. */
export interface SortieCounter {
  sortieEnd(kind: string, outcome: string, seconds: number): void;
}

type CaptureLog = (entry: LogEntry) => void;
const requestContext = new AsyncLocalStorage<{ rid: string; reg: SortieCounter | null; captureLog?: CaptureLog }>();

export function currentLogCapture(): CaptureLog | undefined {
  return requestContext.getStore()?.captureLog;
}

export function runInRequest<T>(rid: string, reg: SortieCounter | null, fn: () => T): T {
  return requestContext.run({ rid, reg }, fn);
}

export function currentRequestId(): string | null {
  return requestContext.getStore()?.rid ?? null;
}

export function currentRegistry(): SortieCounter | null {
  return requestContext.getStore()?.reg ?? null;
}

/**
 * `enterWith` twin of `runInRequest`, for the one monolithic `fetch` handler in `src/server.ts`:
 * binds rid + registry for the handler's own async execution and every continuation it spawns
 * (probes, timers, spawned-process callbacks), which is exactly the request's lifetime.
 */
export function enterRequest(rid: string, reg: SortieCounter | null, captureLog?: CaptureLog): void {
  requestContext.enterWith({ rid, reg, ...(captureLog ? { captureLog } : {}) });
}

// Bound rid as a log field, or nothing outside a request: WS streams and stream callbacks share one shape instead of re-spreading the null check per site. Empty rid (re-entered test lane) counts as unbound.
export function ridField(): { rid: string } | Record<string, never> {
  const rid = currentRequestId();
  return rid !== null && rid !== "" ? { rid } : {};
}

/**
 * `src/server.ts` binds one store per `/api` or `/metrics` request via `runInRequest` /
 * `enterRequest`. Deep calls (`sshProbe`, `sortieJSON`) can log failures with the response’s
 * `x-request-id` and count completed local calls in the serving registry without passing
 * either through helpers. Never share log context. Startup, WebSocket streams and tests lack
 * request context.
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
export interface SortieCounter {
  sortieEnd(kind: string, outcome: string, seconds: number): void;
  unhandledEscape?(kind: string): void;
}

type CaptureLog = (entry: LogEntry) => void;
const requestContext = new AsyncLocalStorage<{ rid: string; reg: SortieCounter | null; captureLog?: CaptureLog; now?: () => number }>();

export function currentLogCapture(): CaptureLog | undefined {
  return requestContext.getStore()?.captureLog;
}

export function runInRequest<T>(rid: string, reg: SortieCounter | null, fn: () => T, now?: () => number): T {
  return requestContext.run({ rid, reg, ...(now ? { now } : {}) }, fn);
}

/** The wall clock bound for this request, when the server bound one: deep `logLine` calls that cannot take `ts` still stamp the injected instant, so one seed replays every line. */
export function currentLogClock(): (() => number) | undefined {
  return requestContext.getStore()?.now;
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
export function enterRequest(rid: string, reg: SortieCounter | null, captureLog?: CaptureLog, now?: () => number): void {
  requestContext.enterWith({ rid, reg, ...(captureLog ? { captureLog } : {}), ...(now ? { now } : {}) });
}

// Bound rid as a log field, or nothing outside a request: WS streams and stream callbacks share one shape instead of re-spreading the null check per site. Empty rid (re-entered test lane) counts as unbound.
export function ridField(): { rid: string } | Record<string, never> {
  const rid = currentRequestId();
  return rid !== null && rid !== "" ? { rid } : {};
}

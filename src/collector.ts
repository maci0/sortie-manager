import { defined } from "../defined.ts";
/**
 * The telemetry Collector: one persistent `sortie ssh` stream per watched machine,
 * shared by every browser subscribed to it.
 * `src/server.ts` owns the WebSocket that feeds it; this module owns the stream lifecycle.
 */
import type { Subprocess } from "bun";
import { wallClock } from "./clock.ts";
import { childEnv } from "./childenv.ts";
import { splitFrames } from "./frames.ts";
import { errFields, logLine } from "./log.ts";
import { ridField } from "./requestctx.ts";
import { drainStderr, GROUP_SPAWN, killGroup, STDERR_KEEP } from "./spawn.ts";
import type { StreamKind } from "./registry.ts";
import { MAX_TIMER_MS, REAL_TIMERS, type CollectTimers } from "./timers.ts";
import { collectorScript, parseInfo, parseSample, toMetrics, type Info, type Metrics, type Sample, type StatsMode } from "./stats.ts";
import { requireSessionId } from "./session.ts";
import { redact } from "./redact.ts";
import { lastLines, tailChars } from "./text.ts";

/** The stats socket's payload shape; `src/server.ts` builds it and the Collector sends on it. `collector` pins the subscribed collector at open so `close` detaches from it (never a successor installed by a release) even after it leaves the server's map. */
export type StatsData = { kind: "stats"; id: string; mode: StatsMode; collector?: Collector };

/** The slice of `Config` (`config.ts`) `Collector` reads — sortie path, sample interval, stall seam, injected clock, timer queue (`CollectTimers`, `src/timers.ts`) — named structurally so this spawner never value-imports `config.ts` (its `bun:sqlite`/Nomad load chain). */
type CollectorConfig = { sortie: string; intervalS: number; stallMs?: number; now?: (() => number) | undefined; timers?: CollectTimers | undefined };

const STATS_RETRY_MS = 5_000;
const FRAME_TAIL_KEEP = 2 * 1024 * 1024;
/**
 * A healthy stream samples every intervalS (max 60 s). Rates need two samples and startup
 * may lag, so a fixed 60 s timeout killed healthy streams racing their second sample. Allow
 * two intervals plus 30 s headroom. With no parsed sample by then, kill the hung stream (SSH
 * connected but remote loop wedged) so the exit path reports `down` and retries instead of
 * hanging on "opening…".
 */
export function stallMsFor(intervalS: number): number {
  // Refuse a non-count interval here too, not only in `collectorScript`: `NaN` armed the
  // watchdog on a 1 ms timer that killed every healthy stream, and an unsafe one named a
  // deadline no caller chose (`2 * intervalS * 1000` past the safe range). The derived
  // deadline must stay a safe integer too: a max-safe interval passes the first check
  // but `2 * intervalS * 1000` rounds past it, naming a watchdog no caller chose. An
  // interval whose stall passes `MAX_TIMER_MS` names the same 1 ms firing by runtime
  // clamp, so refuse it too.
  if (!Number.isSafeInteger(intervalS) || intervalS < 1) throw new Error("interval must be a positive integer");
  const stallMs = Math.max(60_000, 2 * intervalS * 1000 + 30_000);
  if (!Number.isSafeInteger(stallMs) || stallMs > MAX_TIMER_MS) throw new Error("interval must be a positive integer");
  return stallMs;
}

/** One stats subscriber: the sending half is all the collector needs, plus an
 * optional close for a socket dropped after a send failure — without it a dead
 * socket whose close event never arrives stays subscribed (and counted live)
 * for the collector's life, pinning its fd past the peer's departure. */
type StatsSubscriber = { send?(s: string): void; close?: () => void };

/** All browsers watching a machine share one `sortie ssh` telemetry stream. */
export class Collector {
  readonly subs: Set<StatsSubscriber> = new Set<StatsSubscriber>();
  info: Info | null = null;
  last: Metrics | null = null;
  private prev: Sample | null = null;
  private proc: Subprocess<"ignore" | "pipe", "pipe", "pipe"> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  /** Stall watchdog for `this.proc`: armed on spawn, re-armed on each parsed sample, cleared on stop/exit. */
  private stall: ReturnType<typeof setTimeout> | null = null;
  /** Which stream's watchdog `this.stall` is: a superseded stream's exit path must not clear (or fire through) its successor's timer. */
  private stallProc: Subprocess<"ignore" | "pipe", "pipe", "pipe"> | null = null;
  /** Cancels this stream's stderr reader; set on spawn, run by stop() and by the exit path. */
  private stderrStop: (() => void) | null = null;
  private stopped = false;
  private mode: StatsMode = "full";
  private interactive = false;
  private armStallFn: (() => void) | null = null;
  waiting = false;
  // Consecutive failures since the stream last went healthy, so a flapping machine reads as
  // attempt N in the log instead of N identical "telemetry stream ended" lines. The first
  // failure logs at warn; repeats at debug (the metrics counter still counts every exit).
  // Reset on the first parsed sample: a stream that ran fine and later died is a new incident, not attempt 9.
  private failures = 0;
  private slots = 0;
  /** Fired on the 0→1 slot transition (`takeSlot`), the mirror of `onRelease`: a collector revived after `stop()` re-claims its server slot there instead of leaking the count `stop()` released. Returning false refuses the claim (server streaming cap reached since this collector last held a slot): `start()` then defers its spawn to the retry tick instead of overshooting the cap. */
  private readonly onClaim: (() => boolean) | null;
  private readonly timers: CollectTimers;
  private readonly cfg: CollectorConfig;
  private readonly onRelease: ((c: Collector) => void) | null;
  // Declared here, not as a parameter property: parameter properties are not erasable
  // syntax (tsconfig erasableSyntaxOnly). Optional on the metrics seam for bare test use.
  private readonly metrics?: { streamStart(): void; streamEnd(kind: StreamKind, outcome: string): void; streamRefused(kind: StreamKind): void } | undefined;
  private readonly observe: ((metrics: Metrics | null) => void) | undefined;
  readonly id: string;

  constructor(
    cfg: CollectorConfig,
    id: string,
    onRelease?: (c: Collector) => void,
    metrics?: { streamStart(): void; streamEnd(kind: StreamKind, outcome: string): void; streamRefused(kind: StreamKind): void },
    observe?: (metrics: Metrics | null) => void,
    onClaim?: () => boolean,
  ) {
    // The sample interval and stall bound are this stream's own invariants, guarded at
    // construction like `collectorScript` guards its splice: an interval the remote
    // script would refuse must not construct a collector whose watchdog then derives
    // from it, and a NaN stall arms the watchdog on a 1 ms timer. Production values
    // (config's 1..60 interval, tests' short stall) pass unchanged.
    if (!Number.isSafeInteger(cfg.intervalS) || cfg.intervalS < 1) throw new Error("interval must be a positive integer");
    // The derived stall is arm-checked here too: an interval past the timer ceiling would
    // otherwise construct, spawn, and only throw inside `armStall`.
    stallMsFor(cfg.intervalS);
    if (cfg.stallMs !== undefined && (!Number.isSafeInteger(cfg.stallMs) || cfg.stallMs < 1 || cfg.stallMs > MAX_TIMER_MS)) throw new Error("stall must be a positive integer");
    requireSessionId(id);
    this.cfg = cfg;
    this.id = id;
    this.onRelease = onRelease ?? null;
    this.onClaim = onClaim ?? null;
    this.timers = cfg.timers ?? REAL_TIMERS;
    this.metrics = metrics;
    this.observe = observe;
  }

  /** Claim one streaming slot at the first spawn; every exit path releases it once. The claim fires `onClaim` so server-side counting stays paired with `onRelease` across a stop→start revive. False means the server refused the claim at its cap: the slot stays unheld (`dropSlot` stays a no-op, pairing holds) and the caller defers. A bare-test collector has no `onClaim` and always claims. */
  private takeSlot(): boolean {
    if (this.slots === 1) return true;
    if (!this.onRelease) return true;
    if (this.onClaim && !this.onClaim()) return false;
    this.slots = 1;
    return true;
  }

  /**
   * Notify the history observer, isolating its failure: a throwing write (disk full, locked
   * or closed DB) must not escape into the spawn-fail return, the frame loop or the exit
   * path — there it would skip the `down` send and the retry, or crash `start()` callers
   * (`open()`, `watchHistory`) that already registered the watcher. Logged here so a dropped
   * sample/disconnect is diagnosable; the stream itself keeps running.
   */
  private notify(metrics: Metrics | null): void {
    try {
      this.observe?.(metrics);
    } catch (e) {
      logLine("warn", "telemetry history observe failed", { ...ridField(), id: this.id, ...errFields(e) }, undefined, wallClock(this.cfg));
    }
  }

  /** Release the streaming slot once the stream is gone for good: stopped, or a dead proc with no retry pending. */
  private dropSlot(): void {
    if (this.slots === 1) {
      this.slots = 0;
      this.onRelease?.(this);
    }
  }

  private send(msg: unknown) {
    let s: string | undefined;
    let dropped = false;
    for (const ws of [...this.subs]) {
      try {
        if (ws.send) {
          s ??= JSON.stringify(msg);
          ws.send(s);
        }
      } catch (e) {
        // Named, not silent: a persistently failing send is a dead socket the
        // close event never delivered, and the operator needs its cause here
        // (it otherwise reads as a stream that simply stopped).
        logLine("warn", "telemetry subscriber send failed, dropping it", { ...ridField(), id: this.id, ...errFields(e) }, undefined, wallClock(this.cfg));
        this.subs.delete(ws);
        // Closing here re-enters the server's close handler, which removes the
        // subscriber again (harmless: already gone) and stops the collector if
        // it was the last one — so a half-dead socket that failed its send is
        // released now, not only when its close event eventually arrives.
        try { ws.close?.(); } catch { /* already closing: the drop above stands */ }
        dropped = true;
      }
    }
    // A send failure can empty the subscriber set (every socket died without a
    // close event reaching us); mirror the close handler's last-subscriber stop
    // so the stream is not left running with nobody watching.
    if (dropped && this.subs.size === 0 && this.proc) this.stop();
  }

  /** Recurring snapshots block on shell input between requests. A detail resume permanently leaves that loop; between streams it sets what the pending retry starts. */
  resume(detail: boolean): void {
    if (!this.proc && detail) this.mode = "full";
    if (!this.interactive || !this.proc || (!detail && !this.waiting)) return;
    if (this.waiting) this.prev = this.last = null;
    this.waiting = false;
    if (detail) {
      this.interactive = false;
      this.mode = "full";
    }
    this.armStallFn?.();
    const proc = this.proc;
    const onErr = (e: unknown) => {
      logLine("warn", "telemetry stream resume failed", { ...ridField(), id: this.id, ...errFields(e) }, undefined, wallClock(this.cfg));
      if (this.proc === proc) killGroup(proc);
    };
    try {
      const wrote = defined(proc.stdin).write(detail ? "detail\n" : "next\n");
      if (typeof wrote !== "number") void wrote.catch(onErr);
      const flushed = defined(proc.stdin).flush();
      if (typeof flushed !== "number") void flushed.catch(onErr);
    } catch (e) {
      onErr(e);
    }
  }

  start(mode: StatsMode = this.mode): void {
    // One live stream per machine: a retry must not overlap a running proc, or two
    // readers race on prev/info/last and the orphaned proc is never tracked or killed.
    if (this.proc) return;
    if (this.retry) {
      this.timers.clearTimeout(this.retry);
      this.retry = null;
    }
    this.stopped = false;
    this.mode = mode;
    this.interactive = mode === "watch";
    this.waiting = false;
    if (!this.takeSlot()) {
      // The room check at construction (`streamRoom` in server.ts) passed when this collector
      // was created, but the cap has since filled: claiming here anyway overshot STREAMING_MAX
      // on every retry/revive. Defer to the same retry tick a dead stream uses; the slot frees
      // as streams exit, and a watcherless collector arms no timer (its next subscribe restarts it).
      // Counted like every other cap refusal: a collector that keeps deferring
      // while full must read on /metrics, not only as a repeated deferred line.
      this.metrics?.streamRefused("stats");
      logLine("warn", "telemetry stream deferred: streaming cap reached", { ...ridField(), id: this.id }, undefined, wallClock(this.cfg));
      this.send({ t: "down", message: "telemetry busy: streaming cap reached", retryMs: STATS_RETRY_MS });
      if (this.subs.size && !this.stopped) this.retry = this.timers.setTimeout(() => { this.retry = null; if (this.subs.size && !this.stopped) this.start(); }, STATS_RETRY_MS);
      return;
    }
    let proc: Subprocess<"ignore" | "pipe", "pipe", "pipe">;
    try {
      proc = Bun.spawn([this.cfg.sortie, "ssh", this.id, "--", collectorScript(this.cfg.intervalS, mode)], {
        stdin: this.interactive ? "pipe" : "ignore",
        stdout: "pipe",
        stderr: "pipe",
        ...GROUP_SPAWN,
        env: childEnv(process.env),
      });
    } catch (e) {
      // A spawn failure must not crash open(), which has already registered the watcher.
      // streamEnd("spawn") counts the attempt without ending a live gauge: streamStart
      // runs only on a successful spawn below, so this attempt claimed nothing to end.
      this.metrics?.streamEnd("telemetry", "spawn");
      this.failures++;
      logLine("warn", "telemetry spawn failed", { ...ridField(), id: this.id, attempt: this.failures, kind: "telemetry", outcome: "spawn", ...errFields(e) }, undefined, wallClock(this.cfg));
      // No stream ever started: nothing fresh to replay to a watcher joining in the retry window.
      this.info = null;
      this.last = null;
      this.prev = null;
      this.notify(null);
      this.send({ t: "down", message: `cannot run sortie ssh ${this.id}`, retryMs: STATS_RETRY_MS });
      if (this.subs.size && !this.stopped) this.retry = this.timers.setTimeout(() => { this.retry = null; if (this.subs.size && !this.stopped) this.start(); }, STATS_RETRY_MS);
      else this.dropSlot();
      return;
    }
    this.proc = proc;
    this.metrics?.streamStart();
    this.prev = null;
    // A restarted stream must not replay the previous stream's info/last to a new watcher
    // (server open() sends c.info/c.last on subscribe): clear both until fresh frames arrive.
    // A concurrent restart of the same stream (stop() then start() by a new subscriber while
    // this proc is still the live one) is prevented by the `if (this.proc) return` guard above.
    this.info = null;
    this.last = null;
    // Stall watchdog: killed on expiry, which settles proc.exited and runs the
    // down/retry path below. Identity-checked so a superseded stream's timer
    // cannot kill its replacement; cleared in stop() and on normal exit.
    // `stalled` lets that path name the kill instead of counting a second failure.
    let stalled = false;
    const armStall = () => {
      if (this.stall) this.timers.clearTimeout(this.stall);
      this.stallProc = proc;
      this.stall = this.timers.setTimeout(() => {
        if (this.stallProc === proc) this.stall = null;
        if (this.proc !== proc || this.stopped) return;
        stalled = true;
        this.failures++;
        // The first of a row: a machine that hangs for a day would log an error each minute.
        logLine(this.failures > 1 ? "debug" : "error", "telemetry stream stalled", { ...ridField(), id: this.id, attempt: this.failures, stallMs: this.cfg.stallMs ?? stallMsFor(this.cfg.intervalS) }, undefined, wallClock(this.cfg));
        killGroup(proc);
      }, this.cfg.stallMs ?? stallMsFor(this.cfg.intervalS));
    };
    this.armStallFn = armStall;
    armStall();
    const drained = drainStderr(proc.stderr, () => this.proc === proc, (e) => logLine("error", "telemetry stderr read failed", { ...ridField(), id: this.id, ...errFields(e) }, undefined, wallClock(this.cfg)));
    this.stderrStop = drained.cancel;
    void (async () => {
      let buf = "";
      try {
        for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream("utf-8"))) {
          if (this.proc !== proc) break; // superseded or stopped: fall through to the exit path so this stream's exit is still counted, but never write fresh state
          const { frames, rest } = splitFrames(buf + chunk);
          // A stream that never frames (a login banner, a hung ssh) must not buffer without bound.
          buf = rest.length > FRAME_TAIL_KEEP ? tailChars(rest, FRAME_TAIL_KEEP) : rest;
          for (const f of frames) {
            // `send()` can stop() this collector re-entrantly on its last dead subscriber,
            // and a stop followed by a fresh `start()` (a new watcher on the parked collector)
            // supersedes this proc mid-chunk: a stale frame must not resurrect cleared
            // state or replay into the new stream's senders. The chunk-top check alone
            // cannot see a stop that happens between frames of one chunk.
            if (this.proc !== proc) break;
            const info = parseInfo(f);
            if (info) {
              this.info = info;
              this.send({ t: "info", info });
              continue;
            }
            const sample = parseSample(f, this.prev, this.info?.pageKiB ?? null);
            if (!sample) continue;
            this.failures = 0;
            this.waiting = this.interactive && f.has("ready");
            if (this.waiting) {
              // Watch mode intentionally pauses on `read` until the next `resume()`: clear the
              // stall watchdog so idle watch streams are not killed between ticks.
              if (this.stall) {
                this.timers.clearTimeout(this.stall);
                this.stall = null;
              }
            } else {
              armStall();
            }
            this.last = toMetrics(sample, this.prev);
            this.prev = sample;
            this.notify(this.last);
            this.send({ t: "m", m: this.last });
          }
        }
      } catch (e) {
        // A stream torn down by stop() (or superseded) is expected; the exited path below decides whether to retry.
        if (this.proc === proc) logLine("error", "telemetry stream read failed", { ...ridField(), id: this.id, ...errFields(e) }, undefined, wallClock(this.cfg));
      }
      // `exited` can reject (a wait failure; see collectOutput in spawn.ts): settle
      // it with the exit code the runtime left (-1) so the wedge below cannot skip
      // the exit path — a rejection there left `this.proc` set forever, barring every
      // restart, and never sent `down` or scheduled the retry.
      let code = proc.exitCode ?? -1;
      try {
        code = await proc.exited;
      } catch (e) {
        if (this.proc === proc) logLine("error", "telemetry stream exited promise rejected", { ...ridField(), id: this.id, ...errFields(e) }, undefined, wallClock(this.cfg));
      }
      // The child is gone but a grandchild can hold its stderr pipe: cancel
      // this stream's reader (a successor keeps its own `stderrStop`).
      if (this.proc === proc) { this.stderrStop?.(); this.stderrStop = null; }
      // Only this stream's own watchdog is cleared here: a successor's (stop()+start()
      // while this proc exited) must keep its stall bound.
      if (this.stallProc === proc) {
        if (this.stall) this.timers.clearTimeout(this.stall);
        this.stall = null;
        this.stallProc = null;
      }
      // This stream started the gauge (streamStart above), so this exit is the one place
      // that ends it — on the stopped/superseded returns too, not only on the live-error
      // path below. Ending it only there leaked the live gauge by one per clean stop
      // (watch a machine, close the pane), permanently over-reporting streams_live.
      // Outcome names that ending: a stopped or superseded stream is done, not a failure.
      // `this.stopped` alone cannot name it: stop()+start() resets it for the successor
      // before this proc's exit lands here, which would count the old stream as "error".
      this.metrics?.streamEnd("telemetry", this.stopped || this.proc !== proc ? "ended" : "error");
      if (this.stopped) return;
      // Only the stream that still owns the collector may schedule the retry; a superseded
      // one must not clear the current proc. The dead proc is detached before the wait so
      // the retry's start() is not blocked by its own guard, nor by a re-entrant start().
      if (this.proc === proc) { this.proc = null; this.waiting = false; this.armStallFn = null; }
      else return;
      // Redacted here, not only by the log sink: `down` carries it to the page. Before the cut, which
      // could drop a credential's name and keep its value.
      const tail = tailChars(redact(lastLines(drained.text(), 3)), STDERR_KEEP);
      // The stream is down: drop its readings before `down` (and before the retry's
      // start clears them), or a re-subscribe during the 5 s retry window is replayed
      // the dead stream's last sample as if fresh (server open() replays c.info/c.last).
      this.info = null;
      this.last = null;
      this.prev = null;
      if (!stalled) this.failures++;
      // A stall already logged its watchdog `error` line, so its `ended` line is debug; a
      // first plain failure warns, repeats of a flapping stream go debug (counter still moves).
      logLine(stalled || this.failures > 1 ? "debug" : "warn", "telemetry stream ended", { ...ridField(), id: this.id, kind: "telemetry", outcome: stalled ? "error" : this.stopped ? "ended" : "error", exitCode: code, attempt: this.failures, stderr: tail || null, ...(stalled ? { stalled: true } : {}) }, undefined, wallClock(this.cfg));
      this.notify(null);
      this.send({ t: "down", message: stalled ? `telemetry stream stalled (no sample for ${this.cfg.stallMs ?? stallMsFor(this.cfg.intervalS)} ms)` : tail || `telemetry stream exited ${code}`, retryMs: STATS_RETRY_MS });
      if (this.retry) this.timers.clearTimeout(this.retry);
      if (this.subs.size && !this.stopped) {
        this.retry = this.timers.setTimeout(() => {
          this.retry = null;
          if (this.subs.size && !this.stopped) this.start();
        }, STATS_RETRY_MS);
      } else this.dropSlot();
    })();
  }

  stop(): void {
    this.stopped = true;
    this.waiting = false;
    this.armStallFn = null;
    // A stopped stream has no fresh state to replay: clearing here means a later watcher
    // on this collector (parked in the map after a send()-stop) cannot be replayed stale
    // info if its restart's spawn throws before `start` clears.
    this.info = null;
    this.last = null;
    if (this.retry) this.timers.clearTimeout(this.retry);
    this.retry = null;
    this.dropSlot();
    if (this.stall) this.timers.clearTimeout(this.stall);
    this.stall = null;
    this.stallProc = null;
    this.stderrStop?.();
    this.stderrStop = null;
    if (this.proc) killGroup(this.proc);
    this.proc = null;
  }
}


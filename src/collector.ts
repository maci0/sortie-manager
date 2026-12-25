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

/** The part of `Config` that `Collector` reads; `stallMs` is for tests. A structural type, so this module does not load `config.ts` and with it `bun:sqlite` and `nomad.ts`. */
type CollectorConfig = { sortie: string; intervalS: number; stallMs?: number; now?: (() => number) | undefined; timers?: CollectTimers | undefined };

const STATS_RETRY_MS = 5_000;
const FRAME_TAIL_KEEP = 2 * 1024 * 1024;
/**
 * How long a stream may go without a parsed sample before the watchdog kills it: two intervals
 * plus 30 s, at least 60 s. A healthy stream samples every intervalS (max 60 s), but rates need
 * two samples and startup may lag, so a fixed 60 s killed healthy streams before their second
 * sample. A stream that connected and then hung is killed so the exit path reports `down` and
 * retries, instead of leaving the page on "opening…".
 */
export function stallMsFor(intervalS: number): number {
  // NaN, or a stall past `MAX_TIMER_MS`, would arm the watchdog on a 1 ms timer that kills
  // every healthy stream. A max-safe interval passes the first check, but its stall does not.
  if (!Number.isSafeInteger(intervalS) || intervalS < 1) throw new Error("interval must be a positive integer");
  const stallMs = Math.max(60_000, 2 * intervalS * 1000 + 30_000);
  if (!Number.isSafeInteger(stallMs) || stallMs > MAX_TIMER_MS) throw new Error("interval must be a positive integer");
  return stallMs;
}

/** One stats subscriber. `close` is for a socket dropped after a failed send: its close event
 * may never arrive, and it would keep its fd and count as live for the collector's life. */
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
  // Consecutive failures since the last parsed sample, logged as `attempt`. The first of a row
  // logs at warn and repeats at debug, so a flapping machine does not fill the log; the metrics
  // counter still counts every exit.
  private failures = 0;
  private slots = 0;
  /** Fired when `takeSlot` claims the server's streaming slot, the mirror of `onRelease`. False refuses the claim because the cap is reached: `start()` then defers its spawn to the retry tick. */
  private readonly onClaim: (() => boolean) | null;
  private readonly timers: CollectTimers;
  private readonly cfg: CollectorConfig;
  private readonly onRelease: ((c: Collector) => void) | null;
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
    // Refuse a bad interval or stall here, before the spawn: `collectorScript` and `armStall`
    // would throw later, and a NaN `stallMs` would arm the watchdog on a 1 ms timer.
    if (!Number.isSafeInteger(cfg.intervalS) || cfg.intervalS < 1) throw new Error("interval must be a positive integer");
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

  /** Claim one streaming slot unless this collector already holds it; `dropSlot` releases it once. False means the server is at its cap: no slot is held then, and the caller defers. A collector without `onClaim` (tests) always claims. */
  private takeSlot(): boolean {
    if (this.slots === 1) return true;
    if (!this.onRelease) return true;
    if (this.onClaim && !this.onClaim()) return false;
    this.slots = 1;
    return true;
  }

  /**
   * Notify the history observer. A throwing write (disk full, locked or closed DB) is logged and
   * must not escape: it would skip the `down` send and the retry, or crash the callers of
   * `start()` (`open()`, `watchHistory`), which have already registered the watcher.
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
        // A failed send is a dead socket whose close event has not arrived.
        logLine("warn", "telemetry subscriber send failed, dropping it", { ...ridField(), id: this.id, ...errFields(e) }, undefined, wallClock(this.cfg));
        this.subs.delete(ws);
        // This re-enters the server's close handler, which removes the subscriber
        // again (harmless) and stops the collector if it was the last one.
        try { ws.close?.(); } catch { /* already closing: the drop above stands */ }
        dropped = true;
      }
    }
    // The failed sends may have emptied the subscriber set: stop as the close handler does
    // for the last one, or the stream runs on with nobody watching.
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
      // The cap has filled since this collector was created: defer to the retry tick a dead
      // stream uses. A collector without watchers arms no timer; its next subscriber starts it.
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
      // The outcome "spawn" counts the attempt and leaves the live gauge alone: streamStart
      // has not run.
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
    // server open() sends c.info/c.last to each new watcher: clear both until fresh frames
    // arrive, or it would replay the previous stream's readings.
    this.info = null;
    this.last = null;
    // Stall watchdog: on expiry it kills the group, which settles proc.exited and runs the
    // down/retry path below; `stalled` keeps that path from counting a second failure.
    // Identity-checked so a superseded stream's timer cannot kill its replacement.
    let stalled = false;
    const armStall = () => {
      if (this.stall) this.timers.clearTimeout(this.stall);
      this.stallProc = proc;
      this.stall = this.timers.setTimeout(() => {
        if (this.stallProc === proc) this.stall = null;
        if (this.proc !== proc || this.stopped) return;
        stalled = true;
        this.failures++;
        // An error only for the first of a row: a machine that hangs for a day would log one each minute.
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
            // Checked per frame too: `send()` stops this collector when its last subscriber
            // fails, and a new watcher may start() it again. A stale frame of this chunk must
            // then not restore cleared state or reach the new stream's watchers.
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
              // Watch mode pauses on `read` until the next `resume()`: the watchdog must not
              // kill an idle stream between ticks.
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
      // `exited` can reject (a wait failure; see collectOutput in spawn.ts). Go on with the
      // exit code the runtime left, or -1: skipping the exit path would leave `this.proc`
      // set, so no restart, no `down` and no retry would ever follow.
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
      // Every exit after streamStart ends the live gauge here, before the stopped and superseded
      // returns below, or each clean stop would leave streams_live one too high. A stopped or
      // superseded stream ended, it did not fail; `this.stopped` alone cannot tell, since
      // stop()+start() resets it for the successor before this exit lands here.
      this.metrics?.streamEnd("telemetry", this.stopped || this.proc !== proc ? "ended" : "error");
      if (this.stopped) return;
      // Only the stream that still owns the collector may schedule the retry. The dead proc is
      // detached first, so the guard in start() does not block the retry.
      if (this.proc === proc) { this.proc = null; this.waiting = false; this.armStallFn = null; }
      else return;
      // Redacted here because `down` carries it to the page, and before the cut, which could drop
      // a credential's name and keep its value.
      const tail = tailChars(redact(lastLines(drained.text(), 3)), STDERR_KEEP);
      // Drop the readings now, or a watcher that joins in the 5 s before the retry is replayed
      // the dead stream's last sample as if fresh.
      this.info = null;
      this.last = null;
      this.prev = null;
      if (!stalled) this.failures++;
      // A stall has already logged its watchdog line, so this one is debug.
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
    // The collector can stay in the server's map: a later watcher must not be replayed the
    // stopped stream's readings.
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


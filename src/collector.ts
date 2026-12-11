/**
 * The telemetry Collector: one persistent `sortie ssh` stream per watched machine,
 * shared by every browser subscribed to it, plus the component-update script run over ssh.
 * `src/server.ts` owns the WebSocket that feeds it; this module owns the stream lifecycle.
 */
import type { Subprocess } from "bun";
import type { Config } from "./config.ts";
import { SESSION_ID } from "./session.ts";
import { splitFrames } from "./frames.ts";
import { errFields, logLine } from "./log.ts";
import { GROUP_SPAWN, killGroup } from "./spawn.ts";
import { collectorScript, parseInfo, parseSample, toMetrics, type Info, type Metrics, type Sample } from "./stats.ts";
import { lastLines, tailChars } from "./text.ts";

/** The stats socket's payload shape; `src/server.ts` builds it and the Collector sends on it. */
export type StatsData = { kind: "stats"; id: string };

const STATS_RETRY_MS = 5_000;
const STDERR_KEEP = 2048;
const FRAME_TAIL_KEEP = 2 * 1024 * 1024;


/** All browsers watching a machine share one `sortie ssh` telemetry stream. */
export class Collector {
  readonly subs = new Set<{ send(s: string): void }>();
  info: Info | null = null;
  last: Metrics | null = null;
  private prev: Sample | null = null;
  private proc: Subprocess<"ignore", "pipe", "pipe"> | null = null;
  private retry: Timer | null = null;
  private stopped = false;
  // Consecutive failures since the stream last went healthy, so a flapping machine reads as
  // attempt N in the log instead of N identical "telemetry stream ended" lines. Reset on the
  // first parsed sample: a stream that ran fine and later died is a new incident, not attempt 9.
  private failures = 0;

  constructor(
    private readonly cfg: Config,
    readonly id: string,
  ) {}

  private send(msg: unknown) {
    const s = JSON.stringify(msg);
    let dropped = false;
    for (const ws of [...this.subs]) {
      try {
        ws.send(s);
      } catch {
        this.subs.delete(ws);
        dropped = true;
      }
    }
    // A send failure can empty the subscriber set (every socket died without a
    // close event reaching us); mirror the close handler's last-subscriber stop
    // so the stream is not left running with nobody watching.
    if (dropped && this.subs.size === 0 && this.proc) this.stop();
  }

  start() {
    // One live stream per machine: a retry must not overlap a running proc, or two
    // readers race on prev/info/last and the orphaned proc is never tracked or killed.
    if (this.proc) return;
    if (this.retry) {
      clearTimeout(this.retry);
      this.retry = null;
    }
    this.stopped = false;
    let proc: Subprocess<"ignore", "pipe", "pipe">;
    try {
      proc = Bun.spawn([this.cfg.sortie, "ssh", this.id, collectorScript(this.cfg.intervalS)], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        ...GROUP_SPAWN,
      });
    } catch (e) {
      // A spawn failure must not crash open(), which has already registered the watcher.
      this.failures++;
      logLine("error", "telemetry spawn failed", { id: this.id, attempt: this.failures, ...errFields(e) }, undefined, this.cfg.now ?? (() => Date.now()));
      this.send({ t: "down", message: `cannot run ${this.cfg.sortie} ssh ${this.id}: ${(e as Error).message}`, retryMs: STATS_RETRY_MS });
      if (this.subs.size && !this.stopped) this.retry = setTimeout(() => { this.retry = null; if (this.subs.size && !this.stopped) this.start(); }, STATS_RETRY_MS);
      return;
    }
    this.proc = proc;
    this.prev = null;
    // A restarted stream must not replay the previous stream's info/last to a new watcher
    // (server open() sends c.info/c.last on subscribe): clear both until fresh frames arrive.
    // A concurrent restart of the same stream (stop() then start() by a new subscriber while
    // this proc is still the live one) is prevented by the `if (this.proc) return` guard above.
    this.info = null;
    this.last = null;
    let stderr = "";
    void (async () => {
      try {
        for await (const chunk of proc.stderr.pipeThrough(new TextDecoderStream("utf-8"))) stderr = tailChars(stderr + chunk, STDERR_KEEP);
      } catch (e) {
        // A stream torn down by stop() (or superseded) is expected; only a live stream's failure is news.
        if (this.proc === proc) logLine("error", "telemetry stderr read failed", { id: this.id, ...errFields(e) }, undefined, this.cfg.now ?? (() => Date.now()));
      }
    })();
    void (async () => {
      let buf = "";
      try {
        for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream("utf-8"))) {
          if (this.proc !== proc) return; // superseded or stopped: a stale stream must not overwrite fresh state
          const { frames, rest } = splitFrames(buf + chunk);
          // A stream that never frames (a login banner, a hung ssh) must not buffer without bound.
          buf = rest.length > FRAME_TAIL_KEEP ? tailChars(rest, FRAME_TAIL_KEEP) : rest;
          for (const f of frames) {
            const info = parseInfo(f);
            if (info) {
              this.info = info;
              this.send({ t: "info", info });
              continue;
            }
            const sample = parseSample(f, this.prev, this.info?.pageKiB ?? null);
            if (!sample) continue;
            this.failures = 0;
            this.last = toMetrics(sample, this.prev);
            this.prev = sample;
            this.send({ t: "m", m: this.last });
          }
        }
      } catch (e) {
        // A stream torn down by stop() (or superseded) is expected; the exited path below decides whether to retry.
        if (this.proc === proc) logLine("error", "telemetry stream read failed", { id: this.id, ...errFields(e) }, undefined, this.cfg.now ?? (() => Date.now()));
      }
      const code = await proc.exited;
      if (this.stopped) return;
      // Only the stream that still owns the collector may schedule the retry; a superseded
      // one must not clear the current proc. The dead proc is detached before the wait so
      // the retry's start() is not blocked by its own guard, nor by a re-entrant start().
      if (this.proc === proc) this.proc = null;
      else return;
      const tail = tailChars(lastLines(stderr, 3), STDERR_KEEP);
      this.failures++;
      logLine("warn", "telemetry stream ended", { id: this.id, exitCode: code, attempt: this.failures, stderr: tail || null }, undefined, this.cfg.now ?? (() => Date.now()));
      this.send({ t: "down", message: tail || `telemetry stream exited ${code}`, retryMs: STATS_RETRY_MS });
      if (this.retry) clearTimeout(this.retry);
      this.retry = setTimeout(() => {
        this.retry = null;
        if (this.subs.size && !this.stopped) this.start();
      }, STATS_RETRY_MS);
    })();
  }

  stop() {
    this.stopped = true;
    // A stopped stream has no fresh state to replay: clearing here means a later watcher
    // on this collector (parked in the map after a send()-stop) cannot be replayed stale
    // info if its restart's spawn throws before `start` clears.
    this.info = null;
    this.last = null;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    if (this.proc) killGroup(this.proc);
    this.proc = null;
  }
}

/**
 * gauntlet and microagent both update themselves (checksum-verified, atomic rename);
 * a running gauntlet loop hot-reloads the new binary at its next review boundary.
 * Both always run; the exit status is non-zero when either failed.
 */
export function componentsScript(id: string, check: boolean): string {
  // Same guard as every other remote-script builder (scrapeScript, journalScript, probeScript):
  // `id` is spliced into the shell command, so refuse anything but sortie's id format here
  // rather than trusting every caller to have validated it first.
  if (!SESSION_ID.test(id)) throw new Error("invalid session id");
  const c = check ? " --check" : "";
  const d = `~/.sortie/${id}/bin`;
  return `${d}/gauntlet update${c}; g=$?; ${d}/microagent update${c} && exit $g`;
}


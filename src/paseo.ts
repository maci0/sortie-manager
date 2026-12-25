import { defined } from "../defined.ts";
import type { Subprocess } from "bun";
import { errFields, logLine } from "./log.ts";
import { redactedHead } from "./redact.ts";
import { ridField } from "./requestctx.ts";
import { SESSION_ID, requireSessionId } from "./session.ts";
import { childEnv } from "./childenv.ts";
import { cancelReader, GROUP_SPAWN, killGroup, releaseReader } from "./spawn.ts";
import { MAX_TIMER_MS, REAL_TIMERS, type CollectTimers } from "./timers.ts";

/**
 * Remote probe for the Paseo daemon under `~/.sortie/<id>/profile.pid`: resolves the
 * executable through `/proc/<pid>/exe` (falling back to `ls -l`), requires it under
 * `~/.sortie/paseo-bun/`, and prints `<build> <loopback port>` from `PASEO_LISTEN`.
 * With `agents`, also pins the build string to `<semver>-bun.<n>-<sha256>` and
 * appends `paseo agent ls --global --background --json` over loopback.
 */
export function paseoProbe(id: string, agents = false): string {
  requireSessionId(id);
  // `readlink` is absent on some BusyBox/musl images and /proc/<pid>/exe may
  // carry a " (deleted)" suffix for a replaced binary; fall back to the
  // `ls -l` target and strip that suffix either way. Capability probe, not
  // an OS check: either tool resolves the same link.
  return [
    // Grouped so a missing pid file's redirection error is silenced (stderr
    // redirect placed after `<` on a bare `read` still prints in dash/bash);
    // a vanished pid file is an expected answer (exit 1), never diagnostics.
    // `|| [ -n "$pid" ]`: POSIX `read` returns nonzero at EOF even when it
    // assigned `pid` (a pid file written without a trailing newline), so the
    // bare `|| exit 1` refused every such daemon; an empty assignment (empty
    // file, or no file — the redirection fails before `read` runs) still exits.
    // The trailing CR strip covers a CRLF pid file (Windows-edited profile),
    // which otherwise leaves `4242\r` for the digit check below to refuse.
    `cr=$(printf '\\r'); { IFS= read -r pid < "$HOME/.sortie/${id}/profile.pid" || [ -n "$pid" ]; } 2>/dev/null || exit 1; pid=\${pid%"$cr"}`,
    'case "$pid" in ""|*[!0-9]*) exit 1;; esac',
    'exe=$(readlink "/proc/$pid/exe" 2>/dev/null || ls -l "/proc/$pid/exe" 2>/dev/null | sed -n "s/.* -> //p") || exit 1',
    `exe=\${exe%" (deleted)"}`,
    // `/proc` names the file itself: compare below the directory a linked home leads to.
    'root=$(cd "$HOME/.sortie/paseo-bun" 2>/dev/null && pwd -P) || exit 1',
    'case "$exe" in "$root/"*/paseo-bun) ;; *) exit 1;; esac',
    `build=\${exe%/paseo-bun}`,
    `build=\${build##*/}`,
    'port=$(tr "\\000" "\\n" 2>/dev/null < "/proc/$pid/environ" | sed -n "s/^PASEO_LISTEN=127\\.0\\.0\\.1:\\([0-9][0-9]*\\)$/\\1/p")',
    'case "$port" in ""|*[!0-9]*|??????*) exit 1;; esac',
    '[ "$port" -ge 1 ] && [ "$port" -le 65535 ] || exit 1',
    'printf "%s %s\\n" "$build" "$port"',
    ...(agents ? [
      'case "$build" in *[!0-9a-fbun.-]*) exit 1;; esac',
      `printf '%s\\n' "$build" | LC_ALL=C grep -Eq '^[0-9]+[.][0-9]+[.][0-9]+-bun[.][0-9]+-[a-f0-9]{64}$' || exit 1`,
      // `timeout` is GNU/coreutils (or BusyBox) only; where it is absent the
      // bare command still runs and the server probe deadline bounds it.
      'if command -v timeout >/dev/null 2>&1; then timeout 5 "$exe" agent ls --host "127.0.0.1:$port" --global --background --json; else "$exe" agent ls --host "127.0.0.1:$port" --global --background --json; fi',
    ] : []),
  ].join("\n");
}

export function validPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function parsePaseoProbe(out: string): { version: string; port: number } | null {
  // Optional CR before LF: a CRLF-translating ssh/pty layer (or a `sortie`
  // shim on a Windows-edited checkout) must not read as "no daemon" here —
  // the same lone-CR-is-content / CRLF-pair rule `splitFrames` applies.
  const m = /^([0-9]+\.[0-9]+\.[0-9]+-bun\.[0-9]+)-[a-f0-9]{64} ([0-9]{1,5})\r?\n$/.exec(out);
  const port = Number(m?.[2]);
  return m && validPort(port) ? { version: defined(m[1]), port } : null;
}

type AgentCounts = { total: number; running: number };

export function parsePaseoAgents(out: string): AgentCounts | null {
  try {
    const rows: unknown = JSON.parse(out);
    if (!Array.isArray(rows) || rows.some(row => typeof row?.status !== "string")) return null;
    return { total: rows.length, running: rows.filter(row => row.status === "running").length };
  } catch {
    return null;
  }
}

type Tunnel = {
  proc?: Subprocess<"ignore", "ignore", "pipe">;
  port: number;
  ready: boolean;
  readyPromise: Promise<boolean>;
  cancel: () => void;
  /** Cancels the stderr pipe read: a grandchild that escaped the group kill (new session) can hold the pipe open past `stop()`, and a read left pending on it pins the stream, its lock, and this closure for that grandchild's life. */
  stopStderr?: () => void;
};

export class PaseoTunnels {
  private readonly tunnels = new Map<string, Tunnel>();
  private closed = false;

  private readonly sortie: string;
  private readonly timeout: number;
  private readonly ts: () => number;
  private readonly timers: CollectTimers;

  // `ts` stamps tunnel-failure log lines with the server's injected wall clock (ALS-bound
  // per-request clock still wins inside a request via logLine); default is the real clock.
  // `timers` is the readiness-deadline seam (`Config.timers` in production wiring): a seeded
  // replay advances its queue to stop a tunnel that never readies, instead of waiting real ms.
  constructor(sortie: string, timeout = 20_000, ts: () => number = () => Date.now(), timers: CollectTimers = REAL_TIMERS) {
    // The readiness bound is this aggregate's own invariant: a NaN/negative timeout arms a
    // 1 ms timer that stops every tunnel before it can ready, and an unsafe one names a
    // deadline no caller chose. Refuse at construction like `bounded()` refuses its parallel.
    // Past `MAX_TIMER_MS` the one readiness timer clamps to 1 ms and stops every tunnel at once.
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_TIMER_MS) throw new Error("paseo tunnel timeout must be a positive integer");
    this.sortie = sortie;
    this.timeout = timeout;
    this.ts = ts;
    this.timers = timers;
  }

  port(id: string): number | null {
    const tunnel = this.tunnels.get(id);
    return tunnel?.ready ? tunnel.port : null;
  }

  /** Sessions with a forward, starting or live. */
  ids(): string[] {
    return [...this.tunnels.keys()];
  }

  async start(id: string, local: number, remote: () => Promise<number | null>): Promise<boolean> {
    if (this.closed || !SESSION_ID.test(id) || !validPort(local)) return false;
    // Idempotent start: a retry (lost response, double-click) for the same requested
    // local port joins the live/pending forward instead of failing; a different port
    // for a session that already has a forward is refused, never a second forward.
    const existing = this.tunnels.get(id);
    if (existing) return existing.port === local ? existing.readyPromise : false;
    if (this.tunnels.size >= 16) return false;

    const ready = Promise.withResolvers<boolean>();
    const tunnel: Tunnel = { port: local, ready: false, readyPromise: ready.promise, cancel: () => ready.resolve(false) };
    this.tunnels.set(id, tunnel);
    // Identity-checked: a stale timer from a replaced tunnel must not stop its successor.
    const timer = this.timers.setTimeout(() => {
      if (this.tunnels.get(id) !== tunnel) return;
      if (!tunnel.ready) logLine("warn", "paseo tunnel not ready in time", { ...ridField(), id, localPort: local, timeoutMs: this.timeout }, undefined, this.ts);
      this.stop(id);
    }, this.timeout);
    void (async () => {
      try {
        const port = await remote();
        if (this.tunnels.get(id) !== tunnel) return;
        if (!validPort(port)) {
          // An unusable remote answer is named here: it otherwise reads only
          // as the caller's bare 502.
          logLine("warn", "paseo tunnel remote port invalid", { ...ridField(), id, localPort: local, remotePort: typeof port === "number" && Number.isFinite(port) ? port : null }, undefined, this.ts);
          this.stop(id);
          return;
        }
        const proc = Bun.spawn([this.sortie, "port", id, `${local}:${port}`], {
          stdin: "ignore", stdout: "ignore", stderr: "pipe", ...GROUP_SPAWN, env: childEnv(process.env),
        });
        tunnel.proc = proc;
        // A rejected `exited` (a wait failure) must still stop the tunnel: the
        // rejection arm stops it, so a dead forward cannot linger as ready.
        void proc.exited.then((code) => {
          if (this.tunnels.get(id) !== tunnel) return;
          // Named here, or the session loses its forward with no trace. One that
          // ended over its startup line was stopped there and does not get here.
          logLine("warn", tunnel.ready ? "paseo tunnel exited" : "paseo tunnel exited before it was ready", { ...ridField(), id, localPort: local, remotePort: port, exitCode: code }, undefined, this.ts);
          this.stop(id);
        }, (e: unknown) => {
          logLine("warn", "paseo tunnel exited promise rejected", { ...ridField(), id, ...errFields(e) }, undefined, this.ts);
          if (this.tunnels.get(id) === tunnel) this.stop(id);
        });

        // Drain CLI diagnostics without buffering them after the startup line.
        const expected = `==> 127.0.0.1:${local} -> 127.0.0.1:${port} on ${id}`;
        let line = "";
        const decoder = new TextDecoder("utf-8"); // CLI diagnostics are UTF-8; explicit like `spawn.ts`
        // Read through an explicit reader so `stop()` can cancel it: `pipeTo` has no
        // cancel handle, and a grandchild that escaped the group kill holding the
        // stderr pipe would otherwise keep this read (stream + lock + closure)
        // pending for its lifetime, one per stopped forward.
        const stderrReader = proc.stderr.getReader();
        // `cancelReader` frees the lock the reader holds once the cancel
        // settles, however the read loop ends (cancel included): a bare
        // cancel leaves the lock held and the stream pinned for the proc's
        // life. A cancel rejection is the already-ended stream, not a
        // failure; the loop's finally releases too (a repeat is a no-op).
        tunnel.stopStderr = () => { cancelReader(stderrReader); };
        await (async () => {
          try {
            for (;;) {
              const { done, value } = await stderrReader.read();
              if (done) break;
              if (tunnel.ready || this.tunnels.get(id) !== tunnel) continue;
              const end = value.indexOf(10);
            // Streamed like every other decoder here: a chunk cut inside a multi-byte
            // character must hold its bytes, not emit U+FFFD halves that no prefix
            // match could ever reassemble. `line` stays bounded: past the expected
            // text, the first chunk that differs ends the read.
              line += decoder.decode(end === -1 ? value : value.subarray(0, end), { stream: true });
              // A CRLF startup line (pty/ssh translation) carries one CR before
              // the LF: fold that pair out before the prefix/equality check,
              // as `splitFrames` does, or every forward reads as a mismatch.
              // Also hold a single trailing CR across a chunk boundary before
              // the LF arrives so CRLF split between chunks does not fail early.
              if (end !== -1 && line.endsWith("\r")) line = line.slice(0, -1);
              const prefix = end === -1 && line.endsWith("\r") ? line.slice(0, -1) : line;
              if (!expected.startsWith(prefix) || (end !== -1 && line !== expected)) {
                // Name the mismatch: a silent stop here left a failed start with
                // only the caller's 502. The line is a CLI error that can quote a URL.
                logLine("warn", "paseo tunnel startup line mismatch", { ...ridField(), id, localPort: local, remotePort: port, line: redactedHead(line, 256) }, undefined, this.ts);
                this.stop(id);
              } else if (end !== -1) {
                tunnel.ready = true;
                ready.resolve(true);
              }
            }
          } finally {
            releaseReader(stderrReader);
          }
        })();
      } catch (e) {
        // A failed forward is the caller's 502 answer, but its cause must not vanish:
        // name the session and the error so a refused probe or spawn failure pivots here.
        logLine("warn", "paseo tunnel failed", { ...ridField(), id, ...errFields(e) }, undefined, this.ts);
        if (this.tunnels.get(id) === tunnel) this.stop(id);
      }
    })();
    try {
      return await ready.promise;
    } finally {
      this.timers.clearTimeout(timer);
    }
  }

  stop(id: string): void {
    const tunnel = this.tunnels.get(id);
    if (!tunnel) return;
    this.tunnels.delete(id);
    tunnel.cancel();
    // Cancel the stderr read first: the group kill below may not close the pipe
    // (a grandchild in a new session can hold it), and a read left pending on it
    // pins the stream and the tunnel closure for that grandchild's life.
    tunnel.stopStderr?.();
    if (tunnel.proc && tunnel.proc.exitCode === null) killGroup(tunnel.proc);
  }

  stopAll(): void {
    this.closed = true;
    for (const id of this.tunnels.keys()) this.stop(id);
  }
}

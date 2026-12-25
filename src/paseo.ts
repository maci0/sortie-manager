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
  // Some BusyBox images have no `readlink`: the `ls -l` target serves there. /proc/<pid>/exe
  // carries the suffix " (deleted)" once the binary has been replaced.
  return [
    // Grouped, since a redirect of stderr after `<` on a bare `read` does not silence the error
    // of a missing pid file, which is an expected answer (exit 1). `|| [ -n "$pid" ]`: POSIX
    // `read` returns nonzero at EOF even when it has assigned `pid`, as for a file without a
    // trailing newline. A CRLF pid file leaves a CR, which the digit check below would refuse.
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
      // Without a `timeout` the server's probe deadline bounds the command.
      'if command -v timeout >/dev/null 2>&1; then timeout 5 "$exe" agent ls --host "127.0.0.1:$port" --global --background --json; else "$exe" agent ls --host "127.0.0.1:$port" --global --background --json; fi',
    ] : []),
  ].join("\n");
}

export function validPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function parsePaseoProbe(out: string): { version: string; port: number } | null {
  // Optional CR: an ssh or pty layer that turns LF into CRLF must not read as "no daemon".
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
  /** Cancels the stderr read. A grandchild in a new session escapes the group kill and can hold the pipe open: a read left pending on it would keep the stream and this tunnel for that grandchild's life. */
  stopStderr?: () => void;
};

export class PaseoTunnels {
  private readonly tunnels = new Map<string, Tunnel>();
  private closed = false;

  private readonly sortie: string;
  private readonly timeout: number;
  private readonly ts: () => number;
  private readonly timers: CollectTimers;

  // `timeout` is how long a forward may take to get ready. `ts` stamps failure log lines.
  // `timers` is `Config.timers`, so a replay fires the readiness deadline on simulated time.
  constructor(sortie: string, timeout = 20_000, ts: () => number = () => Date.now(), timers: CollectTimers = REAL_TIMERS) {
    // NaN, a negative timeout and one past `MAX_TIMER_MS` would fire after 1 ms and stop every
    // tunnel before it is ready.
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
    // A retry (lost response, double-click) for the same local port joins the forward that is
    // live or starting. Another port is refused: a session has one forward.
    const existing = this.tunnels.get(id);
    if (existing) return existing.port === local ? existing.readyPromise : false;
    if (this.tunnels.size >= 16) return false;

    const ready = Promise.withResolvers<boolean>();
    const tunnel: Tunnel = { port: local, ready: false, readyPromise: ready.promise, cancel: () => ready.resolve(false) };
    this.tunnels.set(id, tunnel);
    // Identity-checked: the timer of a replaced tunnel must not stop its successor.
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
          // The caller's 502 does not say why.
          logLine("warn", "paseo tunnel remote port invalid", { ...ridField(), id, localPort: local, remotePort: typeof port === "number" && Number.isFinite(port) ? port : null }, undefined, this.ts);
          this.stop(id);
          return;
        }
        const proc = Bun.spawn([this.sortie, "port", id, `${local}:${port}`], {
          stdin: "ignore", stdout: "ignore", stderr: "pipe", ...GROUP_SPAWN, env: childEnv(process.env),
        });
        tunnel.proc = proc;
        // A rejected `exited` (a wait failure) stops the tunnel too, or a dead forward would stay
        // listed as ready.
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
        const decoder = new TextDecoder("utf-8");
        // An explicit reader, so that `stop()` can cancel it; `pipeTo` has no handle for that.
        const stderrReader = proc.stderr.getReader();
        tunnel.stopStderr = () => { cancelReader(stderrReader); };
        await (async () => {
          try {
            for (;;) {
              const { done, value } = await stderrReader.read();
              if (done) break;
              if (tunnel.ready || this.tunnels.get(id) !== tunnel) continue;
              const end = value.indexOf(10);
              // `line` stays bounded: the first chunk that differs from the expected text stops the tunnel.
              line += decoder.decode(end === -1 ? value : value.subarray(0, end), { stream: true });
              // An ssh or pty layer can turn LF into CRLF: drop the CR before the comparison, also
              // one at the end of a chunk whose LF has yet to arrive.
              if (end !== -1 && line.endsWith("\r")) line = line.slice(0, -1);
              const prefix = end === -1 && line.endsWith("\r") ? line.slice(0, -1) : line;
              if (!expected.startsWith(prefix) || (end !== -1 && line !== expected)) {
                // Redacted: the line is a CLI error that can quote a URL.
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
    tunnel.stopStderr?.();
    if (tunnel.proc && tunnel.proc.exitCode === null) killGroup(tunnel.proc);
  }

  stopAll(): void {
    this.closed = true;
    for (const id of this.tunnels.keys()) this.stop(id);
  }
}

/**
 * Update gauntlet and microagent on one machine. Both always run, verify checksums and
 * rename atomically. Either failure gives nonzero status. A running gauntlet loop reloads at
 * the next review boundary. Pass `check` for checks only.
 */
import { requireSessionId } from "./session.ts";

/**
 * Wall-clock bound for one updater run, in seconds. The HTTP caller bounds the whole
 * two-binary run (`COMPONENTS_TIMEOUT_MS`, src/server.ts), but the terminal caller has no
 * bound: a hung download inside the updater would hold the terminal, its stream slot and its
 * dedup claim forever. The value exceeds the HTTP bound, so it never cuts a slow download
 * the HTTP caller still admits.
 *
 * Each binary runs under the remote `timeout` where one exists, else unbounded. Plain
 * `timeout N` is the spelling BusyBox also takes. `--foreground` is passed where it is known
 * (BusyBox has no such flag and needs none): without it GNU timeout moves the updater out of
 * the terminal's process group, and Ctrl-C does not reach it.
 */
export const COMPONENTS_TIMEOUT_S = 660;

/** One updater invocation, bounded by the remote `timeout` where present. */
function bounded(bin: string, check: boolean): string {
  const c = check ? " --check" : "";
  return `if command -v timeout >/dev/null 2>&1; then timeout $fg ${COMPONENTS_TIMEOUT_S} ${bin} update${c}; else ${bin} update${c}; fi`;
}

export function componentsScript(id: string, check: boolean): string {
  requireSessionId(id); // spliced into the shell command below
  const bin = `~/.sortie/${id}/bin`;
  return `fg=--foreground; timeout $fg 1 true 2>/dev/null || fg=; ${bounded(`${bin}/gauntlet`, check)}; g=$?; ${bounded(`${bin}/microagent`, check)} && exit $g`;
}

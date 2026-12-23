/**
 * Update gauntlet and microagent on one machine. Both always run, verify checksums and
 * rename atomically. Either failure gives nonzero status. A running gauntlet loop reloads at
 * the next review boundary. Pass `check` for checks only. Validate `id` against `SESSION_ID`
 * here before shell interpolation.
 */
import { requireSessionId } from "./session.ts";

/**
 * Per-binary wall bound for one updater run (seconds). The HTTP caller bounds the
 * whole two-binary run (`COMPONENTS_TIMEOUT_MS`, src/server.ts), but the terminal
 * caller has no bound: a wedged remote download (hung curl inside the updater)
 * with no `timeout` would pin the terminal, its stream slot and the dedup claim
 * (heartbeated for its life) forever. Each binary therefore runs under the remote
 * `timeout` where one exists (capability probe, never an assumed GNU flag: plain
 * `timeout N` is the spelling BusyBox timeout also takes, as in stats.ts). The
 * value exceeds the HTTP whole-run bound, so a healthy slow download the HTTP
 * caller admits is never cut by this leg; only a run already past every caller's
 * bound ends here. Without `timeout` the binary runs unbounded, as before.
 *
 * `--foreground` where it is known (not in BusyBox, which needs none): without it GNU timeout moves
 * the updater out of the terminal's process group, and Ctrl-C does not reach it.
 */
export const COMPONENTS_TIMEOUT_S = 660;

/** One updater invocation, bounded by the remote `timeout` where present. */
function bounded(bin: string, check: boolean): string {
  const c = check ? " --check" : "";
  return `if command -v timeout >/dev/null 2>&1; then timeout $fg ${COMPONENTS_TIMEOUT_S} ${bin} update${c}; else ${bin} update${c}; fi`;
}

export function componentsScript(id: string, check: boolean): string {
  // Same guard as every other remote-script builder (scrapeScript, journalScript, probeScript):
  // `id` is spliced into the shell command, so refuse anything but sortie's id format here
  // rather than trusting every caller to have validated it first.
  requireSessionId(id);
  const bin = `~/.sortie/${id}/bin`;
  return `fg=--foreground; timeout $fg 1 true 2>/dev/null || fg=; ${bounded(`${bin}/gauntlet`, check)}; g=$?; ${bounded(`${bin}/microagent`, check)} && exit $g`;
}

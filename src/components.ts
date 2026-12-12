/**
 * Update gauntlet and microagent on one machine. Both always run, verify checksums and
 * rename atomically. Either failure gives nonzero status. A running gauntlet loop reloads at
 * the next review boundary. Pass `check` for checks only. Validate `id` against `SESSION_ID`
 * here before shell interpolation.
 */
import { SESSION_ID } from "./session.ts";

export function componentsScript(id: string, check: boolean): string {
  // Same guard as every other remote-script builder (scrapeScript, journalScript, probeScript):
  // `id` is spliced into the shell command, so refuse anything but sortie's id format here
  // rather than trusting every caller to have validated it first.
  if (!SESSION_ID.test(id)) throw new Error("invalid session id");
  const c = check ? " --check" : "";
  const bin = `~/.sortie/${id}/bin`;
  return `${bin}/gauntlet update${c}; g=$?; ${bin}/microagent update${c} && exit $g`;
}

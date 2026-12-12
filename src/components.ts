/**
 * The remote command that updates gauntlet and microagent on one machine.
 * gauntlet and microagent both update themselves (checksum-verified, atomic rename);
 * a running gauntlet loop hot-reloads the new binary at its next review boundary.
 * Both always run; the exit status is non-zero when either failed.
 * Callers pass `check` for a check-only run; `id` must match `SESSION_ID`, guarded
 * here before the shell splice.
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

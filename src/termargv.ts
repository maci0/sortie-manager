import { SESSION_ID } from "./session.ts";
import { componentsScript } from "./components.ts";

/** Kept out of `launch.ts` so that the callers of `launchArgv` do not load the remote-script builders. */

/** Terminal `show` commit id: 7 to 40 lowercase hex digits, guarded before the remote shell splice in `termArgv`. */
const COMMIT_ID = /^[0-9a-f]{7,40}$/;

/** The browser supplies only `kind` and `mode`; every argv element is built here, never taken from the browser. The session id is checked for every kind: an unvalidated one becomes a sortie flag (`attach --help`) or an unintended ssh target. */
export function termArgv(kind: string, id: string, mode: string | null): string[] | null {
  if (!SESSION_ID.test(id)) return null;
  switch (kind) {
    case "attach":
      return ["attach", id];
    case "logs":
      return ["logs", id];
    case "shell":
      return ["ssh", id];
    case "session-shell":
      return ["ssh", id, "--", `cd "$HOME/.sortie/${id}" && exec "\${SHELL:-sh}" -l`];
    case "components":
      // Only check and update exist (the HTTP twin at `POST .../components` refuses the rest):
      // any other mode would silently run an update.
      return mode === "check" || mode === "update" ? ["ssh", id, "--", componentsScript(id, mode === "check")] : null;
    case "dmesg":
      // `--follow` and its short form `-w` are util-linux options. BusyBox and BSD
      // dmesg have neither: there the last leg prints the buffer once and exits.
      // The first two legs drop their stderr, so such a machine shows the buffer
      // without two usage errors before it.
      return ["ssh", id, "--", "dmesg --follow 2>/dev/null || dmesg -w 2>/dev/null || dmesg"];
    case "show":
      // mode is a commit id from the machine's own log; sortie ssh starts in the checkout for gauntlet.
      return mode !== null && COMMIT_ID.test(mode) ? ["ssh", id, "--", `git --no-pager show --stat --patch --color=always ${mode}`] : null;
    default:
      return null;
  }
}

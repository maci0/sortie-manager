import { SESSION_ID } from "./session.ts";
import { componentsScript } from "./components.ts";

/**
 * Terminal argv (`termArgv`): the browser supplies only kind/mode, the server builds
 * every argv element here, never accepting browser-supplied argv. Kept out of
 * `launch.ts` (the launch-form builder) so that module imports no remote-script
 * builder: `launchArgv` consumers (`copies.ts`, the launch routes) should not load
 * the components-update script through a terminal-only edge.
 */

/** Terminal `show` commit id: 7 to 40 lowercase hex digits, guarded before the remote shell splice in `termArgv`. */
const COMMIT_ID = /^[0-9a-f]{7,40}$/;

/** Terminal tabs supply only the kind. The server builds every argv. The session-id value object is enforced here, for every kind, not left to each caller: an unvalidated id becomes a sortie flag (`attach --help`) or an ssh target the builder never meant to admit. */
export function termArgv(kind: string, id: string, mode: string | null): string[] | null {
  if (!SESSION_ID.test(id)) return null;
  switch (kind) {
    case "attach":
      return ["attach", id];
    case "logs":
      return ["logs", id];
    case "shell":
      return ["ssh", "--", id];
    case "session-shell":
      return ["ssh", "--", id, `cd "$HOME/.sortie/${id}" && exec "\${SHELL:-sh}" -l`];
    case "components":
      // Only check and update exist (the HTTP twin at `POST .../components` refuses the rest):
      // any other mode would silently run an update.
      return mode === "check" || mode === "update" ? ["ssh", "--", id, componentsScript(id, mode === "check")] : null;
    case "dmesg":
      // `--follow` is util-linux dmesg only (BusyBox dmesg has no such flag and
      // errors out); `-w` is the POSIX/util-linux spelling BusyBox also lacks,
      // so try the long flag first, then the short one, then plain `dmesg`.
      // Where neither follows, the last leg prints the buffer once and exits —
      // a named, bounded answer instead of an instant usage error at connect
      // time. Each failing leg's usage stderr is suppressed, so a BusyBox or
      // BSD remote (plain `dmesg` only) shows the buffer, not two errors.
      return ["ssh", "--", id, "dmesg --follow 2>/dev/null || dmesg -w 2>/dev/null || dmesg"];
    case "show":
      // mode is a commit id from the machine's own log; sortie ssh starts in the checkout for gauntlet.
      return mode !== null && COMMIT_ID.test(mode) ? ["ssh", "--", id, `git --no-pager show --stat --patch --color=always ${mode}`] : null;
    default:
      return null;
  }
}

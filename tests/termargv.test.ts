import { expect, test } from "bun:test";
import { componentsScript } from "../src/components.ts";
import { termArgv } from "../src/termargv.ts";

test("termArgv builds server-owned argv for every valid kind, mode ignored except where specified", () => {
  const id = "20261211-122115";
  expect(termArgv("attach", id, null)).toEqual(["attach", id]);
  expect(termArgv("logs", id, null)).toEqual(["logs", id]);
  expect(termArgv("shell", id, null)).toEqual(["ssh", "--", id]);
  expect(termArgv("session-shell", id, "arbitrary command")).toEqual([
    "ssh", "--", id, `cd "$HOME/.sortie/20261211-122115" && exec "\${SHELL:-sh}" -l`,
  ]);
  expect(termArgv("session-shell", "$(bad)", null)).toBeNull();
  expect(termArgv("dmesg", id, null)).toEqual(["ssh", "--", id, "dmesg --follow 2>/dev/null || dmesg -w 2>/dev/null || dmesg"]);
  // A browser-supplied mode narrates nothing for kinds that take none: it must not
  // widen argv (the server builds every element; the browser supplies only kind).
  expect(termArgv("attach", id, "rm -rf /")).toEqual(["attach", id]);
  expect(termArgv("shell", id, "x;id")).toEqual(["ssh", "--", id]);
  expect(termArgv("dmesg", id, "check")).toEqual(["ssh", "--", id, "dmesg --follow 2>/dev/null || dmesg -w 2>/dev/null || dmesg"]);
});

test("termArgv show splices only a 7-to-40 lowercase-hex commit id, exactly at both boundaries", () => {
  const id = "20261211-122115";
  const show = (mode: string) => `git --no-pager show --stat --patch --color=always ${mode}`;
  expect(termArgv("show", id, "4be81c2")).toEqual(["ssh", "--", id, show("4be81c2")]); // 7: shortest accepted
  expect(termArgv("show", id, "a".repeat(40))).toEqual(["ssh", "--", id, show("a".repeat(40))]); // 40: longest accepted
  expect(termArgv("show", id, "0123456789abcdef")).toEqual(["ssh", "--", id, show("0123456789abcdef")]);
  // Just outside the window, and every shell shape, is refused (null -> 400), never spliced:
  // a relaxed COMMIT_ID (uppercase, 6 or 41 digits, `;`/space/`$()`) would put browser text
  // into the remote login shell via `sortie ssh ID <script>`.
  for (const bad of ["", "a".repeat(6), "a".repeat(41), "ABCDEF1", "4BE81C2", "4be81c2;id", "4be81c2 --output=x", "$(id)", "4be81c2\nid", " 4be81c2", "4be81c2 "]) {
    expect(termArgv("show", id, bad), JSON.stringify(bad)).toBeNull();
  }
  expect(termArgv("show", id, null)).toBeNull();
});

test("termArgv components runs only check or update, reusing componentsScript verbatim; anything else is refused", () => {
  const id = "20261211-122115";
  // Exact script, not a substring: a mode mapped to the wrong flag (check running an
  // update, or vice versa) must fail here even though both contain "gauntlet update".
  expect(termArgv("components", id, "check")).toEqual(["ssh", "--", id, componentsScript(id, true)]);
  expect(termArgv("components", id, "update")).toEqual(["ssh", "--", id, componentsScript(id, false)]);
  // Any other mode silently running an update is the bug this guard exists against.
  for (const bad of [null, "", "rm -rf", "CHECK", "check ", " update", "update;id"]) {
    expect(termArgv("components", id, bad), JSON.stringify(bad)).toBeNull();
  }
  // Unknown kinds are refused, not defaulted to ssh: a typo'd kind must not spawn a shell.
  for (const kind of ["", "rm", "SSH", "Attach", "show "]) {
    expect(termArgv(kind, id, null), JSON.stringify(kind)).toBeNull();
  }
  // The session-id shape is enforced by the builder for every kind, not left to the
  // caller: a flag-shaped id must not become sortie's option (`attach --help`) or an
  // ssh target, and components must refuse (null), not throw past the builder.
  for (const kind of ["attach", "logs", "shell", "session-shell", "components", "dmesg", "show"]) {
    expect(termArgv(kind, "--help", kind === "show" ? "abc1234" : kind === "components" ? "check" : null), kind).toBeNull();
    expect(termArgv(kind, "bad;id", kind === "show" ? "abc1234" : kind === "components" ? "check" : null), kind).toBeNull();
  }
});

import { expect, test } from "bun:test";
import { componentsScript } from "../src/components.ts";
import { termArgv } from "../src/termargv.ts";

test("termArgv builds the argv of every valid kind and ignores a mode that the kind does not take", () => {
  const id = "20261211-122115";
  expect(termArgv("attach", id, null)).toEqual(["attach", id]);
  expect(termArgv("logs", id, null)).toEqual(["logs", id]);
  expect(termArgv("shell", id, null)).toEqual(["ssh", id]);
  expect(termArgv("session-shell", id, "arbitrary command")).toEqual([
    "ssh", id, "--", `cd "$HOME/.sortie/20261211-122115" && exec "\${SHELL:-sh}" -l`,
  ]);
  expect(termArgv("session-shell", "$(bad)", null)).toBeNull();
  expect(termArgv("dmesg", id, null)).toEqual(["ssh", id, "--", "dmesg --follow 2>/dev/null || dmesg -w 2>/dev/null || dmesg"]);
  // The browser chooses the kind; a mode must not add arguments.
  expect(termArgv("attach", id, "rm -rf /")).toEqual(["attach", id]);
  expect(termArgv("shell", id, "x;id")).toEqual(["ssh", id]);
  expect(termArgv("dmesg", id, "check")).toEqual(["ssh", id, "--", "dmesg --follow 2>/dev/null || dmesg -w 2>/dev/null || dmesg"]);
});

test("termArgv show takes a commit id of 7 to 40 lowercase hex digits", () => {
  const id = "20261211-122115";
  const show = (mode: string) => `git --no-pager show --stat --patch --color=always ${mode}`;
  expect(termArgv("show", id, "4be81c2")).toEqual(["ssh", id, "--", show("4be81c2")]); // 7, the shortest
  expect(termArgv("show", id, "a".repeat(40))).toEqual(["ssh", id, "--", show("a".repeat(40))]); // 40, the longest
  expect(termArgv("show", id, "0123456789abcdef")).toEqual(["ssh", id, "--", show("0123456789abcdef")]);
  // Anything else is refused (null, so 400). The id goes into the login shell of the machine
  // by `sortie ssh ID -- <script>`.
  for (const bad of ["", "a".repeat(6), "a".repeat(41), "ABCDEF1", "4BE81C2", "4be81c2;id", "4be81c2 --output=x", "$(id)", "4be81c2\nid", " 4be81c2", "4be81c2 "]) {
    expect(termArgv("show", id, bad), JSON.stringify(bad)).toBeNull();
  }
  expect(termArgv("show", id, null)).toBeNull();
});

test("termArgv components runs the script of check or update and refuses anything else", () => {
  const id = "20261211-122115";
  // The whole script is compared, because both scripts contain "gauntlet update".
  expect(termArgv("components", id, "check")).toEqual(["ssh", id, "--", componentsScript(id, true)]);
  expect(termArgv("components", id, "update")).toEqual(["ssh", id, "--", componentsScript(id, false)]);
  // Another mode must not run an update.
  for (const bad of [null, "", "rm -rf", "CHECK", "check ", " update", "update;id"]) {
    expect(termArgv("components", id, bad), JSON.stringify(bad)).toBeNull();
  }
  // A mistyped kind must not open a shell.
  for (const kind of ["", "rm", "SSH", "Attach", "show "]) {
    expect(termArgv(kind, id, null), JSON.stringify(kind)).toBeNull();
  }
  // The builder checks the id for every kind: a flag must not become an option of
  // sortie (`attach --help`). For components it returns null too and does not throw.
  for (const kind of ["attach", "logs", "shell", "session-shell", "components", "dmesg", "show"]) {
    expect(termArgv(kind, "--help", kind === "show" ? "abc1234" : kind === "components" ? "check" : null), kind).toBeNull();
    expect(termArgv(kind, "bad;id", kind === "show" ? "abc1234" : kind === "components" ? "check" : null), kind).toBeNull();
  }
});

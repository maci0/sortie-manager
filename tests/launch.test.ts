import { expect, test } from "bun:test";
import { componentsScript } from "../src/components.ts";
import { launchArgv, termArgv } from "../src/launch.ts";
import { parseSchema, type Schema } from "../src/sortie.ts";

const schema: Schema = { version: "0.15.1", launch: "up", profiles: ["gauntlet", "k0s", "shell"], backends: ["agy", "grok", "provider", "ssh"] };
const runSchema: Schema = { ...schema, version: "0.17.0", launch: "run" };
const dir = import.meta.dir;

test("a full spec becomes one argv element per value", () => {
  const { argv, cwd } = launchArgv(
    { dir, backend: "ssh", host: "me@box:22", profile: "k0s", envFile: import.meta.path, keep: true, message: "x; rm -rf /", args: ["--labels", "a=b c"] },
    schema,
  );
  expect(cwd).toBe(dir);
  expect(argv).toEqual(["up", "--backend=ssh", "--host=me@box:22", "--profile=k0s", `--env-file=${import.meta.path}`, "--message=x; rm -rf /", "--keep", "--", "--labels", "a=b c"]);
});

test("unknown enum values, relative paths and cross-backend fields are refused", () => {
  for (const s of [schema, runSchema]) {
    expect(() => launchArgv({ dir, profile: "nope" }, s)).toThrow("profile must be one of");
    expect(() => launchArgv({ dir, backend: "aws" }, s)).toThrow("backend must be one of");
    expect(() => launchArgv({ dir: "relative" }, s)).toThrow("absolute");
    expect(() => launchArgv({ dir: "/nonexistent-sortie-manager" }, s)).toThrow("does not exist");
    expect(() => launchArgv({ dir, backend: "grok", host: "box" }, s)).toThrow("ssh backend only");
    expect(() => launchArgv({ dir, backend: "ssh" }, s)).toThrow("needs a host");
    expect(() => launchArgv({ dir, backend: "provider", provider: "Bad Name" }, s)).toThrow("lowercase");
    expect(() => launchArgv({ dir, profile: "shell", profileFile: import.meta.path }, s)).toThrow("not both");
    expect(() => launchArgv({ dir, profileFile: "relative.sh" }, s)).toThrow("absolute");
    expect(() => launchArgv({ dir, message: "a\u001bb" }, s)).toThrow("control or invisible characters");
    expect(() => launchArgv({ dir, message: "a\u0085b" }, s)).toThrow("control or invisible characters"); // C1 NEL
    expect(() => launchArgv({ dir, message: "bad\ud800" }, s)).toThrow("control or invisible characters"); // lone surrogate from JSON "\ud800"
    expect(() => launchArgv({ dir, message: "a\u200bb" }, s)).toThrow("control or invisible characters"); // zero-width space
    expect(() => launchArgv({ dir, backend: "ssh", host: "a\u200bb", profile: "shell" }, s)).toThrow("control or invisible characters");
    expect(() => launchArgv({ dir, message: "a\u202eb" }, s)).toThrow("control or invisible characters"); // bidi override
    expect(() => launchArgv({ dir, message: "a\u2066hidden\u2069b" }, s)).toThrow("control or invisible characters"); // bidi isolates U+2066/U+2069
    expect(() => launchArgv({ dir, args: ["a\ufeffb"] }, s)).toThrow("control or invisible characters"); // BOM/ZWNBSP inside a value
    expect(() => launchArgv({ dir, message: "a\uFE0Fb" }, s)).toThrow("control or invisible characters"); // variation selector VS16
    expect(() => launchArgv({ dir, message: "a\u{E0041}b" }, s)).toThrow("control or invisible characters"); // tag character
    expect(() => launchArgv({ dir, backend: "ssh", host: "a\u00ADb", profile: "shell" }, s)).toThrow("control or invisible characters"); // soft hyphen
    // ZWJ/ZWNJ stay allowed: scripts that need them inside a word are not controls.
    expect(launchArgv({ dir, profile: "shell", message: "a\u200db" }, s).argv.join(" ")).toContain("a\u200db");
    // At a host's edge ZWJ/ZWNJ join nothing and render as nothing, so the shown host would
    // differ from the host sortie receives; interior ones stay.
    expect(() => launchArgv({ dir, backend: "ssh", host: "\u200dbox.example", profile: "shell" }, s)).toThrow("zero-width joiner");
    expect(() => launchArgv({ dir, backend: "ssh", host: "box.example\u200c", profile: "shell" }, s)).toThrow("zero-width joiner");
    expect(launchArgv({ dir, backend: "ssh", host: "bo\u200dx.example", profile: "shell" }, s).argv.join(" ")).toContain("bo\u200dx.example");
    expect(() => launchArgv({ dir, args: "not a list" }, s)).toThrow("list");
    expect(() => launchArgv(null, s)).toThrow("JSON object");
  }
});

test("a minimal spec is just up", () => {
  expect(launchArgv({ dir }, schema).argv).toEqual(["up"]);
  expect(launchArgv({ dir, profileFile: import.meta.path }, schema).argv).toEqual(["up", `--profile-file=${import.meta.path}`]);
});

test("run puts options first, then the profile, then its arguments verbatim", () => {
  const { argv } = launchArgv(
    { dir, backend: "ssh", host: "me@box:22", profile: "k0s", envFile: import.meta.path, keep: true, detach: true, message: "x; rm -rf /", args: ["--", "--labels", "a=b c"] },
    runSchema,
  );
  // detach is not from the spec: every caller adds it after the command, so launchArgv never emits it.
  expect(argv).toEqual(["run", "--backend=ssh", "--host=me@box:22", `--env-file=${import.meta.path}`, "--message=x; rm -rf /", "--keep", "k0s", "--", "--labels", "a=b c"]);
  expect(() => launchArgv({ dir, backend: "grok", profile: "shell", providerOpts: ["size=s"] }, runSchema)).toThrow("provider backend only");
  expect(launchArgv({ dir, profile: "gauntlet" }, runSchema).argv).toEqual(["run", "gauntlet"]);
});

test("run takes a profile file as the PROFILE positional", () => {
  const { argv } = launchArgv({ dir, backend: "provider", provider: "box-1", providerOpts: ["size=s"], profileFile: import.meta.path, image: "alpine", args: ["-o", "json"] }, runSchema);
  expect(argv).toEqual(["run", "--backend=provider", "--provider=box-1", "--provider-opt=size=s", "--image=alpine", import.meta.path, "-o", "json"]);
});

test("field length counts code points, not UTF-16 units", () => {
  const message = "\u{1f600}".repeat(4096); // 8192 UTF-16 units, 4096 characters
  expect(launchArgv({ dir, message }, schema).argv).toContain(`--message=${message}`);
  expect(() => launchArgv({ dir, message: "\u{1f600}".repeat(4097) }, schema)).toThrow("longer than 4096 characters");
});

test("envFile and image refuse the gauntlet and shell profiles under both launch forms", () => {
  expect(() => launchArgv({ dir, profile: "shell", envFile: import.meta.path }, schema)).toThrow("script profiles only");
  expect(() => launchArgv({ dir, profile: "gauntlet", image: "alpine" }, schema)).toThrow("script profiles only");
  expect(() => launchArgv({ dir, profile: "shell", envFile: import.meta.path }, runSchema)).toThrow("script profiles only");
  expect(() => launchArgv({ dir, profile: "gauntlet", image: "alpine" }, runSchema)).toThrow("script profiles only");
});

test("run needs a profile or a profile file", () => {
  expect(() => launchArgv({ dir }, runSchema)).toThrow("choose a profile or a profile file");
});

test("termArgv builds server-owned argv for every valid kind, mode ignored except where specified", () => {
  const id = "20261211-122115";
  expect(termArgv("attach", id, null)).toEqual(["attach", id]);
  expect(termArgv("logs", id, null)).toEqual(["logs", id]);
  expect(termArgv("shell", id, null)).toEqual(["ssh", id, "--"]);
  expect(termArgv("session-shell", id, "arbitrary command")).toEqual([
    "ssh", id, "--", `cd "$HOME/.sortie/20261211-122115" && exec "\${SHELL:-sh}" -l`,
  ]);
  expect(termArgv("session-shell", "$(bad)", null)).toBeNull();
  expect(termArgv("dmesg", id, null)).toEqual(["ssh", id, "dmesg --follow"]);
  // A browser-supplied mode narrates nothing for kinds that take none: it must not
  // widen argv (the server builds every element; the browser supplies only kind).
  expect(termArgv("attach", id, "rm -rf /")).toEqual(["attach", id]);
  expect(termArgv("shell", id, "x;id")).toEqual(["ssh", id, "--"]);
  expect(termArgv("dmesg", id, "check")).toEqual(["ssh", id, "dmesg --follow"]);
});

test("termArgv show splices only a 7-to-40 lowercase-hex commit id, exactly at both boundaries", () => {
  const id = "20261211-122115";
  const show = (mode: string) => `git --no-pager show --stat --patch --color=always ${mode}`;
  expect(termArgv("show", id, "4be81c2")).toEqual(["ssh", id, show("4be81c2")]); // 7: shortest accepted
  expect(termArgv("show", id, "a".repeat(40))).toEqual(["ssh", id, show("a".repeat(40))]); // 40: longest accepted
  expect(termArgv("show", id, "0123456789abcdef")).toEqual(["ssh", id, show("0123456789abcdef")]);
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
  expect(termArgv("components", id, "check")).toEqual(["ssh", id, componentsScript(id, true)]);
  expect(termArgv("components", id, "update")).toEqual(["ssh", id, componentsScript(id, false)]);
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

const backend = { name: "--backend", enum: ["grok", "ssh"] };
const profile = { name: "--profile", enum: ["gauntlet", "shell"] };

test("parseSchema picks the launch command the installed sortie has", () => {
  // sortie 0.17: run takes a positional profile from the doctor --profile list.
  const run = { version: "0.17.0", commands: [{ name: "run", args: [backend, { name: "PROFILE" }] }, { name: "doctor", args: [backend, profile] }] };
  expect(parseSchema(run)).toEqual({ version: "0.17.0", launch: "run", profiles: ["gauntlet", "shell"], backends: ["grok", "ssh"] });
  const up = { version: "0.16.0", commands: [{ name: "up", args: [backend, profile] }, { name: "doctor", args: [backend, profile] }] };
  expect(parseSchema(up)).toEqual({ version: "0.16.0", launch: "up", profiles: ["gauntlet", "shell"], backends: ["grok", "ssh"] });
});

test("parseSchema fails loudly without a launch command or its enums", () => {
  expect(() => parseSchema({ version: "1", commands: [{ name: "ls" }] })).toThrow("no run or up command");
  expect(() => parseSchema({ commands: [{ name: "up", args: [backend, profile] }] })).toThrow("no version");
  expect(() => parseSchema({ version: "1", commands: [{ name: "run", args: [backend] }] })).toThrow("doctor has no --profile enum");
  expect(() => parseSchema({ version: "1", commands: [{ name: "up", args: [profile] }] })).toThrow("up has no --backend enum");
});

test("an NFD-spelled existing directory (macOS form) resolves to an openable spelling", async () => {
  const { mkdtempSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const nfc = mkdtempSync(join(resolve(tmpdir()), "café-"));
  const nfd = nfc.normalize("NFD");
  expect(nfd).not.toBe(nfc);
  // A byte-exact filesystem (Linux) opens only the stored NFC bytes; a
  // normalization-insensitive one (APFS) opens the NFD spelling as given.
  const insensitive = existsSync(nfd);
  const { cwd } = launchArgv({ dir: nfd, profile: "shell" }, runSchema);
  expect(cwd).toBe(insensitive ? nfd : nfc);
});

test("an NFC-spelled dir for an NFD-on-disk directory resolves to an openable spelling", async () => {
  const { mkdirSync, readdirSync, mkdtempSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const base = mkdtempSync(join(resolve(tmpdir()), "nfd-disk-"));
  const onDisk = join(base.normalize("NFD"), "sub-café"); // NFD bytes on disk
  mkdirSync(onDisk, { recursive: true });
  expect(readdirSync(base)).toEqual([onDisk.slice(base.length + 1)]);
  const nfc = onDisk.normalize("NFC");
  expect(nfc).not.toBe(onDisk);
  const insensitive = existsSync(nfc);
  const { cwd } = launchArgv({ dir: nfc, profile: "shell" }, runSchema);
  expect(cwd).toBe(insensitive ? nfc : onDisk);
});
test("an NFD spelling of a schema profile/backend matches by NFC identity and argv carries the schema spelling", () => {
  const accentedSchema: Schema = { version: "0.17.0", launch: "run", profiles: ["caf\u00e9", "shell"], backends: ["dock\u00e9r", "ssh"] };
  const nfd = "cafe\u0301";
  expect(nfd).not.toBe("caf\u00e9");
  expect(launchArgv({ dir, profile: nfd, backend: "docke\u0301r" }, accentedSchema).argv).toEqual(["run", "--backend=dock\u00e9r", "caf\u00e9"]);
  expect(() => launchArgv({ dir, profile: "nope" }, accentedSchema)).toThrow("profile must be one of");
});

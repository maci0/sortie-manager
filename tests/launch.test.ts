import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getuid } from "node:process";
import { launchArgv } from "../src/launch.ts";
import { parseSchema, type Schema } from "../src/sortie.ts";

const schema: Schema = { version: "0.31.0", profiles: ["gauntlet", "k0s", "shell"], backends: ["agy", "grok", "provider", "ssh"] };
const dir = import.meta.dir;

test("a full spec becomes one argv element per value", () => {
  const { argv, cwd } = launchArgv(
    { dir, backend: "grok", profile: "k0s", envFile: import.meta.path, keep: true, message: "x; rm -rf /", args: ["--labels", "a=b c"] },
    schema,
  );
  expect(cwd).toBe(dir);
  expect(argv).toEqual(["run", "--backend=grok", `--env-file=${import.meta.path}`, "--message=x; rm -rf /", "--keep", "k0s", "--labels", "a=b c"]);
});

test("a folder that cannot be entered is refused by name", () => {
  if (getuid?.() === 0) {
    console.error("SKIP launch folder without search permission: running as root (uid 0), every folder can be entered");
    return;
  }
  const shut = mkdtempSync(join(tmpdir(), "sortie-launch-shut-"));
  chmodSync(shut, 0o600);
  expect(() => launchArgv({ dir: shut, backend: "grok", profile: "shell" }, schema)).toThrow(`Checkout cannot be checked: ${shut}: EACCES`);
  chmodSync(shut, 0o100);
  expect(launchArgv({ dir: shut, backend: "grok", profile: "shell" }, schema).cwd).toBe(shut);
});

test("unknown enum values, relative paths and cross-backend fields are refused", () => {
  const s = schema;
  expect(() => launchArgv({ dir, profile: "nope" }, s)).toThrow("Profile must be one of");
  expect(() => launchArgv({ dir, backend: "aws" }, s)).toThrow("Backend must be one of");
  expect(() => launchArgv({ dir: "relative" }, s)).toThrow("absolute");
  expect(() => launchArgv({ dir: "/nonexistent-sortie-manager" }, s)).toThrow("does not exist");
  expect(() => launchArgv({ dir, backend: "grok", host: "box" }, s)).toThrow("ssh backend only");
  // sortie then reads SORTIE_HOST or its config.yaml, and refuses in its own words when neither names a
  // host.
  expect(launchArgv({ dir, backend: "ssh", profile: "shell" }, s).argv).toEqual(["run", "--backend=ssh", "shell"]);
  expect(() => launchArgv({ dir, backend: "provider", provider: "Bad Name" }, s)).toThrow("lowercase");
  expect(() => launchArgv({ dir, profile: "shell", profileFile: import.meta.path }, s)).toThrow("not both");
  expect(() => launchArgv({ dir, profileFile: "relative.sh" }, s)).toThrow("absolute");
  expect(() => launchArgv({ dir, message: "a\u001bb" }, s)).toThrow(": control or invisible characters are not allowed");
  expect(() => launchArgv({ dir, message: "a\u0085b" }, s)).toThrow(": control or invisible characters are not allowed"); // C1 NEL
  expect(() => launchArgv({ dir, message: "bad\ud800" }, s)).toThrow(": control or invisible characters are not allowed"); // lone surrogate from JSON "\ud800"
  expect(() => launchArgv({ dir, message: "a\u200bb" }, s)).toThrow(": control or invisible characters are not allowed"); // zero-width space
  expect(() => launchArgv({ dir, backend: "ssh", host: "a\u200bb", profile: "shell" }, s)).toThrow(": control or invisible characters are not allowed");
  expect(() => launchArgv({ dir, message: "a\u202eb" }, s)).toThrow(": control or invisible characters are not allowed"); // bidi override
  expect(() => launchArgv({ dir, message: "a\u2066hidden\u2069b" }, s)).toThrow(": control or invisible characters are not allowed"); // bidi isolates U+2066/U+2069
  expect(() => launchArgv({ dir, args: ["a\ufeffb"] }, s)).toThrow(": control or invisible characters are not allowed"); // BOM/ZWNBSP inside a value
  expect(() => launchArgv({ dir, message: "a\uFE0Fb" }, s)).toThrow(": control or invisible characters are not allowed"); // variation selector VS16
  // Behind an emoji it is what the keyboard typed.
  for (const emoji of ["\u2764\uFE0F", "\u2764\uFE0E", "1\uFE0F\u20E3", "\u{1F441}\uFE0F\u200D\u{1F5E8}\uFE0F"]) {
    expect(launchArgv({ dir, profile: "shell", message: `ok ${emoji} go` }, s).argv).toContain(`--message=ok ${emoji} go`);
  }
  for (const bad of ["1\uFE0F", "\u2764\uFE0F\uFE0F", "\uFE0F", "\u2764\u200B"]) expect(() => launchArgv({ dir, message: bad }, s)).toThrow(": control or invisible characters are not allowed");
  expect(() => launchArgv({ dir, message: "a\u{E0041}b" }, s)).toThrow(": control or invisible characters are not allowed"); // tag character
  expect(() => launchArgv({ dir, backend: "ssh", host: "a\u00ADb", profile: "shell" }, s)).toThrow(": control or invisible characters are not allowed"); // soft hyphen
  // Some scripts need ZWJ and ZWNJ inside a word, so they are allowed.
  expect(launchArgv({ dir, profile: "shell", message: "a\u200db" }, s).argv.join(" ")).toContain("a\u200db");
  // At the edge of a host they join nothing and show nothing, so the shown host would not
  // be the one that sortie gets. Inside it they stay.
  expect(() => launchArgv({ dir, backend: "ssh", host: "\u200dbox.example", profile: "shell" }, s)).toThrow("zero-width joiner");
  expect(() => launchArgv({ dir, backend: "ssh", host: "box.example\u200c", profile: "shell" }, s)).toThrow("zero-width joiner");
  expect(launchArgv({ dir, backend: "ssh", host: "bo\u200dx.example", profile: "shell" }, s).argv.join(" ")).toContain("bo\u200dx.example");
  expect(() => launchArgv({ dir, args: "not a list" }, s)).toThrow("list");
  expect(() => launchArgv(null, s)).toThrow("JSON object");
  // `1` or `"true"` from a JSON client asks to keep the VM. Read as "do not keep", it would
  // launch a machine whose checkout is destroyed on exit. Null is present and wrong, as in
  // the list below.
  for (const keep of [1, 0, "true", "yes", null, {}, []] as const) {
    expect(() => launchArgv({ dir, profile: "k0s", keep }, s)).toThrow("keep must be a boolean");
  }
  // Folded to "", such an item would add an empty argument that the caller never gave.
  // An explicit "" is an argument.
  for (const bad of [[null], [1], [true], [{}], [[]]] as const) {
    expect(() => launchArgv({ dir, profile: "k0s", args: bad }, s)).toThrow("Profile argument 1 must be text");
    expect(() => launchArgv({ dir, profile: "k0s", providerOpts: bad }, s)).toThrow("Provider option 1 must be text");
  }
  expect(launchArgv({ dir, profile: "k0s", args: [""] }, s).argv).toEqual(["run", "k0s", ""]);
});

test("run puts options first, then the profile, then its arguments verbatim", () => {
  const { argv } = launchArgv(
    { dir, backend: "grok", profile: "k0s", envFile: import.meta.path, keep: true, detach: true, message: "x; rm -rf /", args: ["--", "--labels", "a=b c"] },
    schema,
  );
  // Every caller adds --detach itself, after the command.
  expect(argv).toEqual(["run", "--backend=grok", `--env-file=${import.meta.path}`, "--message=x; rm -rf /", "--keep", "k0s", "--", "--labels", "a=b c"]);
  expect(launchArgv({ dir, backend: "ssh", host: "me@box:22", profile: "k0s" }, schema).argv).toEqual(["run", "--backend=ssh", "--host=me@box:22", "k0s"]);
  expect(() => launchArgv({ dir, backend: "ssh", host: "me@box:22", profile: "k0s", message: "hello" }, schema)).toThrow("cloud backends only");
  expect(() => launchArgv({ dir, backend: "provider", profile: "k0s", message: "hello" }, schema)).toThrow("cloud backends only");
  expect(() => launchArgv({ dir, backend: "grok", profile: "shell", providerOpts: ["size=s"] }, schema)).toThrow("provider backend only");
  expect(launchArgv({ dir, profile: "gauntlet" }, schema).argv).toEqual(["run", "gauntlet"]);
});

test("run takes a profile file as the PROFILE positional", () => {
  const { argv } = launchArgv({ dir, backend: "provider", provider: "box-1", providerOpts: ["size=s"], profileFile: import.meta.path, image: "alpine", args: ["-o", "json"] }, schema);
  expect(argv).toEqual(["run", "--backend=provider", "--provider=box-1", "--provider-opt=size=s", "--image=alpine", import.meta.path, "-o", "json"]);
});

test("field length counts graphemes: a ZWJ sequence is one character", () => {
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
  expect(launchArgv({ dir, profile: "k0s", args: [family.repeat(4096)] }, schema).argv).toContain(family.repeat(4096));
  expect(() => launchArgv({ dir, profile: "k0s", args: [family.repeat(4097)] }, schema)).toThrow("longer than 4096 characters");
  const grinning = "\u{1f600}".repeat(4096); // 8192 UTF-16 units, 4096 characters
  expect(launchArgv({ dir, profile: "k0s", args: [grinning] }, schema).argv).toContain(grinning);
  expect(() => launchArgv({ dir, profile: "k0s", args: ["\u{1f600}".repeat(4097)] }, schema)).toThrow("longer than 4096 characters");
});

test("the agent message ends at sortie's own limit of 4000 bytes", () => {
  const spec = (message: string) => ({ dir, backend: "grok", profile: "gauntlet", message });
  for (const fits of ["x".repeat(4000), "é".repeat(2000), "a\r\n".repeat(2000)]) expect(launchArgv(spec(fits), schema).argv).toContain(`--message=${fits.replaceAll("\r\n", "\n")}`);
  expect(() => launchArgv(spec("x".repeat(4001)), schema)).toThrow("Instructions: 4001 bytes, over the 4000-byte limit");
  expect(() => launchArgv(spec("é".repeat(2001)), schema)).toThrow("Instructions: 4002 bytes, over the 4000-byte limit");
});

test("envFile refuses shell and image refuses gauntlet and shell", () => {
  expect(() => launchArgv({ dir, profile: "shell", envFile: import.meta.path }, schema)).toThrow("script profiles only");
  expect(() => launchArgv({ dir, profile: "gauntlet", image: "alpine" }, schema)).toThrow("script profiles only");
});

test("run needs a profile or a profile file", () => {
  expect(() => launchArgv({ dir }, schema)).toThrow("Choose a profile or a profile file");
});

const backend = { name: "--backend", enum: ["grok", "ssh"] };
const profile = { name: "--profile", enum: ["gauntlet", "shell"] };

test("parseSchema reads the run command and rejects schemas without it", () => {
  const run = { version: "0.31.0", commands: [{ name: "run", args: [backend, { name: "PROFILE" }] }, { name: "doctor", args: [backend, profile] }] };
  expect(parseSchema(run)).toEqual({ version: "0.31.0", profiles: ["gauntlet", "shell"], backends: ["grok", "ssh"] });
  const upOnly = { version: "0.16.0", commands: [{ name: "up", args: [backend, profile] }, { name: "doctor", args: [backend, profile] }] };
  expect(() => parseSchema(upOnly)).toThrow("no run command");
});

test("parseSchema names the missing command, version or enum", () => {
  expect(() => parseSchema({ version: "1", commands: [{ name: "ls" }] })).toThrow("no run command");
  expect(() => parseSchema({ commands: [{ name: "run", args: [backend] }] })).toThrow("no version");
  expect(() => parseSchema({ version: "1", commands: [{ name: "run", args: [backend] }] })).toThrow("doctor has no --profile enum");
  expect(() => parseSchema({ version: "1", commands: [{ name: "run", args: [] }, { name: "doctor", args: [profile] }] })).toThrow("run has no --backend enum");
});

test("an NFD-spelled existing directory (macOS form) resolves to a spelling that opens", async () => {
  const { mkdtempSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const nfc = mkdtempSync(join(resolve(tmpdir()), "café-"));
  const nfd = nfc.normalize("NFD");
  expect(nfd).not.toBe(nfc);
  // Linux opens only the stored NFC bytes. APFS ignores normalization and opens
  // the NFD spelling as given.
  const insensitive = existsSync(nfd);
  const { cwd } = launchArgv({ dir: nfd, profile: "shell" }, schema);
  expect(cwd).toBe(insensitive ? nfd : nfc);
});

test("an NFC-spelled dir for an NFD-on-disk directory resolves to a spelling that opens", async () => {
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
  const { cwd } = launchArgv({ dir: nfc, profile: "shell" }, schema);
  expect(cwd).toBe(insensitive ? nfc : onDisk);
});
test("an NFD spelling of a schema profile/backend matches, and argv has the schema's spelling", () => {
  const accentedSchema: Schema = { version: "0.31.0", profiles: ["caf\u00e9", "shell"], backends: ["dock\u00e9r", "ssh"] };
  const nfd = "cafe\u0301";
  expect(nfd).not.toBe("caf\u00e9");
  expect(launchArgv({ dir, profile: nfd, backend: "docke\u0301r" }, accentedSchema).argv).toEqual(["run", "--backend=dock\u00e9r", "caf\u00e9"]);
  expect(() => launchArgv({ dir, profile: "nope" }, accentedSchema)).toThrow("Profile must be one of");
});

test("sortie 0.31 schema capabilities and run validation: name, labels, rendezvous (incl. boot), gauntlet envFile, no-arg profiles", () => {
  const doc = {
    version: "0.31.0",
    commands: [
      {
        name: "run",
        args: [
          { name: "--backend", enum: ["agy", "grok", "provider", "ssh"] },
          { name: "--ttl" },
          { name: "--name" },
          { name: "--label" },
          { name: "--rendezvous", enum: ["ntfy", "gitref", "tailnet", "boot"] },
          { name: "PROFILE" },
        ],
      },
      { name: "doctor", args: [{ name: "--profile", enum: ["gauntlet", "shell", "docker", "k0s", "geekbench", "paseo", "ollama"] }] },
    ],
  };
  const s = parseSchema(doc);
  expect(s).toEqual({
    version: "0.31.0",
    workloadTTL: true,
    sessionName: true,
    labels: true,
    rendezvous: ["ntfy", "gitref", "tailnet", "boot"],
    profiles: ["gauntlet", "shell", "docker", "k0s", "geekbench", "paseo", "ollama"],
    backends: ["agy", "grok", "provider", "ssh"],
  });
  expect(
    launchArgv(
      { dir, backend: "grok", profile: "gauntlet", envFile: import.meta.path, name: "worker-1", labels: ["role=worker", "project=demo"], rendezvous: "boot" },
      s,
    ).argv,
  ).toEqual([
    "run", "--backend=grok", `--env-file=${import.meta.path}`, "--name=worker-1", "--label=role=worker", "--label=project=demo", "--rendezvous=boot", "gauntlet",
  ]);
  expect(() => launchArgv({ dir, backend: "grok", profile: "gauntlet", name: "bc-reserved" }, s)).toThrow("not with bc-");
  expect(() => launchArgv({ dir, backend: "grok", profile: "gauntlet", name: "worker-1" }, s, { ttlLimit: undefined, count: 2 })).toThrow("set Machines to 1");
  expect(() => launchArgv({ dir, backend: "grok", profile: "gauntlet", labels: ["badlabel"] }, s)).toThrow("Label 1 must be KEY=VALUE");
  expect(() => launchArgv({ dir, backend: "agy", profile: "gauntlet", rendezvous: "tailnet" }, s)).toThrow("grok backend");
  expect(() => launchArgv({ dir, backend: "agy", profile: "gauntlet", rendezvous: "boot" }, s)).toThrow("grok backend");
  expect(() => launchArgv({ dir, backend: "ssh", host: "box", profile: "gauntlet", rendezvous: "ntfy" }, s)).toThrow("cloud backends only");
  // sortie 0.33 adds tailcat, its new default, on both cloud backends.
  const s33 = { ...s, rendezvous: ["tailcat", ...(s.rendezvous ?? [])] };
  expect(launchArgv({ dir, backend: "agy", profile: "gauntlet", rendezvous: "tailcat" }, s33).argv).toEqual(["run", "--backend=agy", "--rendezvous=tailcat", "gauntlet"]);
  expect(() => launchArgv({ dir, backend: "grok", profile: "docker", image: "alpine" }, s)).toThrow("script profiles only");
  for (const noArg of ["shell", "docker", "geekbench", "paseo", "ollama"]) {
    expect(() => launchArgv({ dir, backend: "grok", profile: noArg, args: ["--x"] }, s)).toThrow("takes no arguments");
  }
});

test("a cloud agent message keeps its line breaks and tabs, as sortie run --message takes them", () => {
  const argvFor = (message: string) => launchArgv({ dir, backend: "grok", profile: "gauntlet", message }, schema).argv;
  expect(argvFor("run the review\n\tthen stop")).toEqual(["run", "--backend=grok", "--message=run the review\n\tthen stop", "gauntlet"]);
  // sortie refuses CR, so a CRLF break (a form post, an imported preset) goes out as LF.
  expect(argvFor("one\r\ntwo")).toContain("--message=one\ntwo");
  for (const bad of ["a\rb", "a\u001b\nb", "a\u0000b", "a\u200b\nb"]) {
    expect(() => argvFor(bad), JSON.stringify(bad)).toThrow("Instructions: control or invisible characters are not allowed");
  }
  expect(() => argvFor("\n".repeat(4097))).toThrow("longer than 4096 characters");
  // The message alone is prose: a line break anywhere else is refused.
  expect(() => launchArgv({ dir, profile: "k0s", args: ["a\nb"] }, schema)).toThrow("Profile argument 1: control");
  expect(() => launchArgv({ dir, profile: "k0s", image: "a\nb" }, schema)).toThrow("Container image: control");
});

test("a symlinked profile file reaches sortie as its target, which sortie opens without following links", async () => {
  const { mkdtempSync, realpathSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const d = realpathSync(mkdtempSync(join(resolve(tmpdir()), "sortie-link-")));
  writeFileSync(join(d, "target.sh"), "#!/bin/sh\necho hi\n");
  symlinkSync("target.sh", join(d, "linked.sh"));
  expect(launchArgv({ dir, profileFile: join(d, "linked.sh") }, schema).argv).toEqual(["run", join(d, "target.sh")]);
  // An env file holds secrets, and sortie refuses a symlink there. Its refusal must stand.
  expect(launchArgv({ dir, profileFile: join(d, "target.sh"), envFile: join(d, "linked.sh") }, schema).argv).toEqual(["run", `--env-file=${join(d, "linked.sh")}`, join(d, "target.sh")]);
});

test("parseSchema reads sortie 0.39 capabilities and launchArgv validates Grok holdMode", () => {
  const s39 = parseSchema({
    version: "0.39.0",
    commands: [
      {
        name: "run",
        args: [
          { name: "--backend", enum: ["grok", "agy", "ssh"] },
          { name: "--no-hold" },
          { name: "--hold" },
        ],
      },
      { name: "doctor", args: [{ name: "--profile", enum: ["gauntlet", "shell"] }, { name: "--all" }] },
      { name: "pause", args: [{ name: "ID" }] },
      { name: "resume", args: [{ name: "ID" }] },
      { name: "rename", args: [{ name: "ID" }, { name: "NAME" }] },
      { name: "recover", args: [{ name: "--scan" }, { name: "ID" }] },
      { name: "usage", args: [{ name: "ID" }] },
    ],
  });
  expect(s39).toEqual({
    version: "0.39.0",
    noHold: true,
    hold: true,
    pause: true,
    resume: true,
    rename: true,
    recover: true,
    usage: true,
    doctorAll: true,
    profiles: ["gauntlet", "shell"],
    backends: ["grok", "agy", "ssh"],
  });
  expect(launchArgv({ dir, backend: "grok", profile: "gauntlet", holdMode: "no-hold" }, s39).argv).toEqual([
    "run", "--backend=grok", "--no-hold", "gauntlet",
  ]);
  expect(launchArgv({ dir, backend: "grok", profile: "gauntlet", holdMode: "hold" }, s39).argv).toEqual([
    "run", "--backend=grok", "--hold", "gauntlet",
  ]);
  expect(() => launchArgv({ dir, backend: "ssh", host: "box", profile: "gauntlet", holdMode: "no-hold" }, s39)).toThrow("grok backend only");
  expect(() => launchArgv({ dir, backend: "grok", profile: "gauntlet", holdMode: "bogus" }, s39)).toThrow("Agent hold must be");
  expect(() => launchArgv({ dir, backend: "grok", profile: "gauntlet", holdMode: "no-hold" }, schema)).toThrow("run --no-hold");
  expect(() => launchArgv({ dir, backend: "grok", profile: "gauntlet", holdMode: "hold" }, schema)).toThrow("run --hold");
});

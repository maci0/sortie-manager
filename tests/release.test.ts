import { codepoint } from "../codepoint.ts";
import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

// package.json is the source of the version. SECURITY.md, the threat model and
// CHANGELOG.md repeat it in prose, and 0.3.0 shipped without a changelog.
test("package.json, SECURITY.md, the threat model and the changelog name the same version", () => {
  expect(read("CHANGELOG.md")).toContain("## [Unreleased]\n\n");
  const pkg = JSON.parse(read("package.json")) as { version: string };
  expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
  const heading = new RegExp(`^## \\[${pkg.version.replaceAll(".", "\\.")}\\] - \\d{4}-\\d{2}-\\d{2}$`, "m");
  expect(read("CHANGELOG.md")).toMatch(heading);
  expect(read("SECURITY.md")).toContain(`running version (${pkg.version})`);
  expect(read("docs/THREAT_MODEL.md")).toContain(`against the code at release ${pkg.version}`);
});

test("the docs that restate the version name the single source", () => {
  expect(read("CHANGELOG.md")).toContain("a test fails when they drift");
});

const notes011 = /^## \[0\.11\.0\] - 2026-12-13\n\n([\s\S]*?)\n## \[/m.exec(read("CHANGELOG.md"))?.[1] ?? "";

// The CHANGELOG header promises that every break is labelled Breaking, with
// before and after. Here: spawn errors became the bare `cannot run sortie`, and
// /api/meta lost `profilesDir`. The threat model must not list a removed field
// as served.
test("0.11.0 wire breaks are labelled Breaking and the threat model stops serving the removed field", () => {
  expect(notes011).toContain("### Breaking changes");
  expect(notes011).toContain("**Breaking:");
  expect(notes011).toMatch(/cannot run sortie/);
  expect(notes011).toContain("profilesDir");
  const threat = read("docs/THREAT_MODEL.md");
  expect(threat).not.toContain("**profiles directory path**");
  expect(threat).not.toContain("`/api/meta` reveals\nthe profiles path");
  expect(threat).not.toContain("`GET /api/meta` reveals the profiles directory");
  // The field is gone from the code too.
  const metaRoute = read("src/server.ts").match(/if \(m === "GET" && route === "meta"\) \{[^}]*\}/)?.[0] ?? "";
  expect(metaRoute).not.toContain("profilesDir");
});

// Error rows lost their `stack` field, and the timeout message no longer
// contains the launch argv.
test("0.11.0 stack-field and timeout-message breaks are labelled Breaking", () => {
  expect(notes011).toContain("**Breaking: error log rows no longer carry a `stack` field");
  expect(notes011).toContain("names only the command");
  expect(notes011).toContain("parse the command, not the argv");
  for (const doc of [read("SECURITY.md"), read("docs/THREAT_MODEL.md")]) {
    expect(doc).not.toContain("error messages/stacks");
    expect(doc).not.toContain("error message/stack");
    expect(doc).not.toContain("+ error stacks");
    expect(doc).toContain("no `stack` field");
  }
  // In the code: errFields returns no stack, the log ring drops one, and the
  // timeout message names only args[0].
  expect(read("src/log.ts")).toContain("export function errFields(e: unknown): { error: string }");
  expect(read("src/log-search.ts")).toContain('key === "stack"');
  const joined = "sortie $" + "{args.join(";
  expect(read("src/sortie.ts")).toContain("args[0]");
  expect(read("src/sortie.ts")).not.toContain(joined);
});

// The history schema pin refuses a mismatched file at startup, with a
// compatibility window of one release. The Paseo DELETE answers 409 without a
// paseo session in the fleet. A profile save whose preservation copy fails is
// refused, and SORTIE_MANAGER_NOMAD must be an absolute path.
test("0.11.0 history-pin, Paseo-stop and profile-save breaks are labelled Breaking", () => {
  expect(notes011).toContain("history databases are schema-pinned, with a one-release compat window");
  expect(notes011).toContain("is adopted and restamped on first open");
  expect(notes011).toContain("now requires a paseo session in the fleet");
  expect(notes011).toContain("answers 409 before any tunnel lookup");
  expect(notes011).toContain("preservation copy fails now refuses (400)");
  expect(notes011).toContain("must be absolute");
  expect(read("src/history.ts")).toContain("PRE_PIN_TABLES");
  expect(read("src/profiles.ts")).toContain("profile overwrite preservation failed, save refused");
});

// Spans past the OTLP per-minute budget are dropped. A Nomad catalog with an
// unknown top-level key, or with an inline token in a file that others can
// read, is refused at startup. So are inexact XDG_CONFIG_HOME/HOME spellings
// and invisible characters in config values.
test("0.11.0 OTLP-minute, Nomad-catalog and inexact-config breaks are labelled Breaking", () => {
  expect(notes011).toContain(
    "**Breaking: OTLP ingest past the per-minute accepted-span budget now drops spans instead of evicting stored spans to admit them.** Before: 0.10.0 capped one request's walk but put no bound on accepted spans across requests",
  );
  expect(notes011).toContain("**Breaking: a Nomad catalog with an unknown top-level key, or an inline");
  expect(notes011).toContain("**Breaking: inexact `XDG_CONFIG_HOME`/`HOME` spellings with a value now abort startup.** Before: 0.10.0 read only the exact");
  expect(notes011).toContain("**Breaking: config keys and free-text values carrying invisible/control characters now refuse at startup.** Before: 0.10.0 silently ran on defaults");
  expect(read("src/agent-telemetry.ts")).toContain("MAX_MINUTE_SCOPED_SPANS");
  expect(notes011).toContain("**Breaking: an inline Nomad `token` that is not a non-empty string free");
  expect(read("src/nomad.ts")).toContain("CATALOG_KEYS");
  // An inline token that is not a string, is empty, or holds control characters
  // or a lone surrogate is refused like any other malformed field.
  expect(read("src/nomad.ts")).toContain('cfg.token === ""');
  expect(read("src/config.ts")).toContain("contains control or invisible characters");
});

// The breaks stand in two groups because the long Fixed block lies between
// them, and two headings of the same name would read as one section. The text
// must not claim breaks that never happened: POST never accepted a read action,
// and the 0.10.0 server parsed no CLI arguments.
test("0.11.0 groups breaks under one continued heading and Nomad/CLI claims match the code", () => {
  const breakingHeads = [...notes011.matchAll(/^### Breaking changes.*$/gm)].map((m) => m[0]);
  expect(breakingHeads).toEqual(["### Breaking changes", "### Breaking changes (continued)"]);
  expect(notes011).not.toContain("allocs`/`logs` answered 202");
  expect(notes011).not.toContain("answered help/version exit 0 ignoring trailing arguments");
  expect(notes011).toContain("POST /api/nomad` never accepted a read action");
  expect(notes011).toContain("parsed no CLI arguments");
  // In the code: POST accepts only run and stop, reads are GET only, and only
  // the write branch answers 202.
  const server = read("src/server.ts");
  expect(server).toContain('!(action === "status" && m === "GET"');
  expect(server).toContain("json(done.value, 202)");
  expect(server).toContain("json(result, 200");
});

// `GET /api/sessions` lost `deploy_key`. A `keep` that is no boolean and an
// `args` or `providerOpts` item that is no string are refused (0.10.0 read only
// `keep === true` and turned bad items into ""). A direct
// `bun scripts/sbom.ts <path>` refuses to overwrite, while `make sbom` and
// `bun run sbom` remove their fixed output first: the entry must not say that
// those exit 1.
test("0.11.0 deploy_key, launch-spec and SBOM-regen breaks are labelled Breaking", () => {
  expect(notes011).toContain("**Breaking: `GET /api/sessions` no longer carries `deploy_key` per item.**");
  expect(notes011).toContain("passed each machine's sortie `deploy_key` through untouched");
  expect(notes011).toContain("**Breaking: a launch spec with a present non-boolean `keep`, or a");
  expect(notes011).toContain("read only `keep === true`");
  expect(notes011).toContain("direct `bun scripts/sbom.ts <path>` over an existing file now exits 1");
  expect(notes011).not.toContain("a second `make sbom` over an existing `sbom.cdx.json` now exits 1");
  expect(read("src/server.ts")).toContain("deploy_key: _drop");
  expect(read("src/launch.ts")).toContain("must be a boolean");
  expect(read("scripts/sbom.ts")).toContain("O_EXCL");
  expect(read("Makefile")).toContain("rm -f sbom.cdx.json");
  const sbomScript = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts.sbom ?? "";
  expect(sbomScript).toContain("rm -f sbom.cdx.json");
});

// The Origin gate for reads and writes with the 7-day session, the refusal of
// separator variants in config keys, the OTLP bearer throttle, and the refusal
// of a zero-byte --backup-history source.
test("0.11.0 Origin-gate, config-separator, OTLP-throttle and backup breaks are labelled Breaking", () => {
  expect(notes011).toContain("**Breaking: cookie routes now refuse a present foreign `Origin`");
  expect(notes011).toContain("the session cookie expires server-side after 7");
  expect(notes011).toContain("`GET /metrics` needs");
  expect(notes011).toContain("**Breaking: separator-variant `SORTIE_MANAGER_*` keys");
  expect(notes011).toContain("**Breaking: the OTLP ingest bearer throttles like sign-in");
  expect(notes011).toContain("**Breaking: `--backup-history` refuses a zero-byte history source");
  // The code does what the entries say.
  const server = read("src/server.ts");
  expect(server).toContain("SESSION_MAX_MS");
  expect(server).toContain("crossSiteFetch");
  expect(server).toContain("OTLP_MAX_FAILURES");
  expect(server).toContain("history backup source is empty");
  expect(read("src/childenv.ts")).toContain("foldedManagerKey");
  expect(read("src/config.ts")).toContain("foldedManagerKey");
  expect(read("SECURITY.md")).toContain("OTLP_MAX_FAILURES");
  expect(read("docs/THREAT_MODEL.md")).toContain("OTLP_MAX_FAILURES");
  expect(read("docs/THREAT_MODEL.md")).toContain("every 400 (`bad`)");
});

// A Nomad catalog with a lone surrogate anywhere, or with a job key that folds
// to stop, token, Namespace or Region, is refused; 0.10.0 checked only the
// exact fields. So is a `sortie schema` with a blank version or a
// whitespace-only profile or backend.
test("0.11.0 Nomad-surrogate, Nomad job-key and blank-schema breaks are labelled Breaking", () => {
  expect(notes011).toContain("**Breaking: a Nomad catalog carrying a lone surrogate anywhere now");
  expect(notes011).toContain("validated only the exact `Stop`/`Namespace`/`Region` fields");
  expect(notes011).toContain("**Breaking: a `sortie schema` with a blank `version` or a");
  expect(notes011).toContain("refused only an empty member");
  const nomad = read("src/nomad.ts");
  expect(nomad).toContain("hasLoneSurrogate");
  expect(nomad).toContain('folded === "stop"');
  expect(read("src/sortie.ts")).toContain('d.version.trim() === ""');
  expect(read("src/sortie.ts")).toContain('v.trim() === ""');
});

test("docs that list the refused-login reasons list every reason the server logs", () => {
  const server = read("src/server.ts");
  expect(server).toContain('logLine("warn", "login refused", { rid, reason }');
  const reasons = [...server.matchAll(/\brefuseLogin\("([^"]+)"\)/g)].map((m) => m[1] ?? "");
  expect(reasons).toContain("throttled");
  for (const doc of ["SECURITY.md", "README.md", "docs/THREAT_MODEL.md"]) {
    // A list opens with `throttled` and closes at the parenthesis or comma after its last item.
    const lists = [...read(doc).matchAll(/`throttled`(?:\s*[/,]\s*`[a-z ]+`)+/g)].map((m) => m[0]);
    expect(lists.length, `${doc} reason lists`).toBeGreaterThan(0);
    for (const list of lists) for (const reason of reasons) expect(list, doc).toContain(`\`${reason}\``);
  }
});

// SECURITY.md and the threat model once called doctor reports, launch-copy
// results and sortie's answers unredacted after the code redacted them. The
// claims are checked against the code paths, so an unredacted display path
// fails here.
test("redaction claims in SECURITY.md and threat model match the shipped paths", () => {
  const security = read("SECURITY.md");
  const threat = read("docs/THREAT_MODEL.md");
  for (const doc of [security, threat]) {
    expect(doc).not.toContain("launch-copy results (`POST /api/launch` returns");
    expect(doc).not.toContain("stdout passthrough payloads (session/meta data, not error strings)");
    expect(doc).not.toContain("Not redacted: launch-copy");
  }
  expect(security).toContain("`redactDeep`");
  expect(threat).toContain("cleanDoctorReport");
  expect(threat).toContain("cleanLaunchResult");
  // The code redacts all of them.
  expect(read("src/server.ts")).toContain("redactDeep(cleanDoctorReport(");
  expect(read("src/server.ts")).toContain("redactDeep(r.data)");
  expect(read("src/copies.ts")).toContain("redactDeep(r.data)");
  expect(read("src/sortie.ts")).toContain("export function cleanLaunchResult");
});

// 0.4.0 shipped with version and heading bumped but its breaks still under
// [Unreleased]. Entries may wait there between releases; under a tag they would
// ship unrecorded.
test("current version is the newest released heading; a tagged HEAD carries no Unreleased entries", () => {
  const md = read("CHANGELOG.md");
  const pkg = JSON.parse(read("package.json")) as { version: string };
  const released = [...md.matchAll(/^## \[([^\]]+)\] - \d{4}-\d{2}-\d{2}$/gm)].map((m) => m[1]);
  expect(released.length).toBeGreaterThan(0);
  expect(released[0]).toBe(pkg.version);
  let tagged = false;
  try {
    execFileSync("git", ["describe", "--tags", "--exact-match", "HEAD"], { cwd: root, stdio: "ignore" });
    tagged = true;
  } catch {
    // Between releases HEAD has no tag, and [Unreleased] may hold entries.
  }
  if (!tagged) {
    console.error("SKIP tagged-HEAD Unreleased guard: HEAD is not tagged (staged [Unreleased] entries are expected)");
    return;
  }
  // A new working entry must neither hide a bad tag nor invalidate a good one.
  const taggedNotes = execFileSync("git", ["show", "HEAD:CHANGELOG.md"], { cwd: root, encoding: "utf8" });
  const unreleased = /^## \[Unreleased\]\n\n([\s\S]*?)^## \[/m.exec(taggedNotes)?.[1];
  expect(unreleased?.trim(), "[Unreleased] must be empty at a tagged HEAD").toBe("");
});

// Commits once changed src/ and web/ without an entry, so [Unreleased] no
// longer described the tree. The walk goes from HEAD back to the newest commit
// that touched CHANGELOG.md; older history was reconciled under [0.4.0]. It is
// skipped where git or the history is missing (packed export, shallow clone).
test("every src/web commit since the last changelog touch also touched CHANGELOG.md", () => {
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  let log: string;
  try {
    // With rename detection a move prints as one line with both paths, of which
    // only the new one is read, so a move out of src/ would pass. --no-renames
    // prints a delete and an add.
    log = git("log", "--format=%H", "--name-status", "--no-renames", "HEAD");
  } catch {
    console.error("SKIP changelog-touch guard: git log unavailable (packed export or shallow clone); CI pins fetch-depth: 0 so it runs there");
    return;
  }
  if (!log) {
    console.error("SKIP changelog-touch guard: git log is empty (no history reachable from HEAD)");
    return;
  }
  // A 40-digit hash starts a commit, and the `<status>\t<path>` lines after it
  // are its files. git prints a blank line before each hash, so a split at
  // blank lines would glue the hash to the commit before.
  const commits: { hash: string; files: string[] }[] = [];
  for (const line of log.split("\n")) {
    if (/^[0-9a-f]{40}$/.test(line)) {
      commits.push({ hash: line, files: [] });
    } else if (line && commits.length) {
      defined(commits[commits.length - 1]).files.push(line.split("\t").pop() ?? line);
    }
  }
  const stopAt = commits.findIndex((c) => c.files.includes("CHANGELOG.md"));
  if (stopAt >= 0) commits.length = stopAt + 1;
  if (commits.length === 0) {
    console.error("SKIP changelog-touch guard: no commits parsed from git log");
    return;
  }
  for (const c of commits.slice(0, -1)) {
    const touchesCode = c.files.some((f) => f.startsWith("src/") || f.startsWith("web/"));
    if (touchesCode && !c.files.includes("CHANGELOG.md")) {
      throw new Error(`commit ${c.hash.slice(0, 7)} touched src/web without CHANGELOG.md (files: ${c.files.join(", ")}); add an [Unreleased] entry in the same commit`);
    }
  }
});

// A tag without a heading is a release without notes, as 0.2.0 and 0.3.0 were.
// The tag of the current version is cut after the bump commit, so it is
// compared with package.json only when HEAD itself is tagged. Skipped where git
// or tags are missing (packed export, shallow clone).
test("every version tag has a changelog heading; a tagged HEAD matches package.json", () => {
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  let tags: string[];
  try {
    tags = git("tag", "-l", "v*").split("\n").map((t) => t.trim()).filter(Boolean);
  } catch {
    console.error("SKIP version-tag guard: git tag unavailable (packed export); CI pins fetch-depth: 0 so it runs there");
    return;
  }
  if (tags.length === 0) {
    console.error("SKIP version-tag guard: no v* tags in this checkout (nothing to check headings against yet)");
    return;
  }
  const md = read("CHANGELOG.md");
  const released = [...md.matchAll(/^## \[([^\]]+)\] - \d{4}-\d{2}-\d{2}$/gm)].map((m) => m[1]);
  for (const t of tags) expect(released, `changelog heading for ${t}`).toContain(t.slice(1));
  // Only this probe may end in a skip: with the expect inside the try, a wrong
  // version at a tagged HEAD would read as "not tagged" and pass.
  let atHead: string;
  try {
    atHead = git("describe", "--tags", "--exact-match", "HEAD");
  } catch {
    console.error("SKIP tagged-HEAD version guard: HEAD is not tagged (the release tag lands after the bump commit)");
    return;
  }
  const pkg = JSON.parse(read("package.json")) as { version: string };
  expect(atHead, "tagged HEAD vs package.json").toBe(`v${pkg.version}`);
});

// Direct dependencies are exact versions (no range, tag or URL) and every
// lockfile entry has a sha512 hash, transitives included, so a frozen install
// cannot resolve anything the manifest does not name.
test("dependencies are exact-pinned and the lockfile is integrity-checked", () => {
  const pkg = JSON.parse(read("package.json")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  const direct = { ...pkg.dependencies, ...pkg.devDependencies };
  expect(Object.keys(direct).length).toBeGreaterThan(0);
  for (const [name, range] of Object.entries(direct)) {
    expect(range, `${name}: ${range}`).toMatch(/^\d+\.\d+\.\d+$/);
  }
  const lock = read("bun.lock");
  for (const name of Object.keys(direct)) {
    expect(lock, `${name} in bun.lock`).toContain(`"${name}":`);
  }
  const entries = [...lock.matchAll(/"[^"]+": \[[^\]]+\]/g)].map((m) => m[0]);
  expect(entries.length).toBeGreaterThan(0);
  for (const entry of entries) {
    expect(entry, entry.slice(0, 80)).toContain('"sha512-');
  }
  expect(lock).not.toMatch(/"(?:registry|resolved)":\s*"https?:\/\//);
});

// three ships no types, so the type check needs `@types/three`. Nothing here
// imports its runtime dependencies (rapier3d-compat, tween.js, fflate,
// meshoptimizer): `overrides` aliases each to the types-only `@types/stats.js`,
// which saves a 7.5 MB physics engine and a `prepare` script. A dropped
// override must fail here.
test("types-only transitives of @types/three are overridden to declaration files", () => {
  const pkg = JSON.parse(read("package.json")) as { overrides?: Record<string, Record<string, string>> };
  const three = pkg.overrides?.["@types/three"] ?? {};
  for (const name of ["@dimforge/rapier3d-compat", "@tweenjs/tween.js", "fflate", "meshoptimizer"]) {
    expect(three[name], `@types/three override for ${name}`).toBe("npm:@types/stats.js@0.17.4");
  }
  const lock = read("bun.lock");
  for (const name of ["@dimforge/rapier3d-compat", "@tweenjs/tween.js", "fflate", "meshoptimizer"]) {
    expect(lock, `${name} resolves to @types/stats.js in bun.lock`).toContain(`"${name}": ["@types/stats.js@0.17.4"`);
  }
});

// Upstream ranges (`*`, `>=`, `~`) of type-only packages are overridden with
// the versions in bun.lock, so a regenerated lockfile cannot move to a release
// nobody reviewed. bun.lock still repeats the upstream ranges in
// packages[*].dependencies; the overrides and the sha512 hashes decide.
test("floating transitive ranges are overridden to exact versions", () => {
  const pkg = JSON.parse(read("package.json")) as { license?: string; overrides?: Record<string, Record<string, string>> };
  expect(pkg.license, "package.json license").toBe("UNLICENSED");
  const expected: Record<string, Record<string, string>> = {
    "@types/three": { "@types/stats.js": "0.17.4", "@types/webxr": "0.5.24" },
    "bun-types": { "@types/node": "26.6.12", "undici-types": "8.9.0" },
    "@types/node": { "undici-types": "8.9.0" },
  };
  for (const [parent, pins] of Object.entries(expected)) {
    for (const [name, version] of Object.entries(pins)) {
      expect(pkg.overrides?.[parent]?.[name], `${parent} override for ${name}`).toBe(version);
      expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    }
  }
  const lock = read("bun.lock");
  for (const [name, version] of [["@types/node", "26.6.12"], ["undici-types", "8.9.0"], ["@types/webxr", "0.5.24"]] as const) {
    expect(lock, `${name}@${version} in bun.lock`).toContain(`"${name}": ["${name}@${version}"`);
  }
  const notice = read("NOTICE");
  const lockPkgs = [...lock.matchAll(/^ {4}"([^"]+)": \[/gm)].flatMap((m) => (m[1] === undefined ? [] : [m[1]]));
  expect(lockPkgs.length).toBeGreaterThan(0);
  for (const name of lockPkgs) {
    const aliased = ["@dimforge/rapier3d-compat", "@tweenjs/tween.js", "fflate", "meshoptimizer"];
    const base = aliased.includes(name) ? "@types/stats.js" : name;
    expect(notice, `${name} in NOTICE`).toContain(base);
  }
  expect(notice).toContain("playwright 1.61.0");
  // No Dependabot entry covers the PEP 723 pin, so NOTICE must not say that one
  // does.
  expect(notice).not.toContain("proposes bumps for bun, the\n  PEP 723 Playwright pin");
  expect(notice).toContain("PEP 723 Playwright pin and the");
  expect(notice).toContain("bumped by hand");
});

// A package in node_modules that bun.lock does not name has no integrity hash,
// no SBOM component, no NOTICE entry and no Dependabot bump. No locked package
// is specific to a platform, so a missing one means a partial install.
test("installed packages are exactly the lockfile set (no undeclared extras)", () => {
  const lockPkgs = new Set([...read("bun.lock").matchAll(/^ {4}"([^"]+)": \[/gm)].flatMap((m) => (m[1] === undefined ? [] : [m[1]])));
  expect(lockPkgs.size, "locked packages found").toBeGreaterThan(0);
  const nm = join(root, "node_modules");
  const installed: string[] = [];
  for (const entry of readdirSync(nm)) {
    if (entry === ".bin" || entry.startsWith(".")) continue;
    if (entry.startsWith("@") && statSync(join(nm, entry)).isDirectory()) {
      for (const sub of readdirSync(join(nm, entry))) {
        if (existsSync(join(nm, entry, sub, "package.json"))) installed.push(`${entry}/${sub}`);
      }
    } else if (existsSync(join(nm, entry, "package.json"))) {
      installed.push(entry);
    }
  }
  expect(installed.length, "installed packages found").toBeGreaterThan(0);
  for (const name of installed) {
    expect(lockPkgs.has(name), `${name} installed but not in bun.lock`).toBe(true);
  }
  for (const name of lockPkgs) expect(installed, `${name} in bun.lock but not installed`).toContain(name);
});

// web/fonts/ redistributes the B612 files without node_modules, so the license
// texts must be there too, byte for byte those of the pinned packages.
test("font license texts travel with the redistributed font copies", () => {
  const same = (a: string, b: string) => readFileSync(join(root, a)).equals(readFileSync(join(root, b)));
  expect(same("web/fonts/OFL-B612.txt", "node_modules/@fontsource/b612/LICENSE")).toBe(true);
  expect(same("web/fonts/OFL-B612-Mono.txt", "node_modules/@fontsource/b612-mono/LICENSE")).toBe(true);
  expect(read("NOTICE")).toContain("OFL-B612.txt");
});

// The harness pins are the one dependency tree outside bun.lock. Playwright's
// own transitives are pinned too: its ranges (`pyee<14,>=13`,
// `greenlet<4,>=3.1.1`, pyee's unbounded typing-extensions) would float to
// unreviewed releases.
test("the harness pins agree in run.py, NOTICE, the docs and the SBOM, and Dependabot has the ecosystems it can update", () => {
  const run = read("tests/browser/run.py");
  const pin = /playwright==([^"']+)/.exec(run)?.[1] ?? "";
  expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
  expect(read("NOTICE")).toContain(`playwright ${pin}`);
  expect(read("docs/browser-e2e.md")).toContain(`playwright==${pin}`);
  for (const spec of ["pyee==13.0.1", "greenlet==3.5.6", "typing-extensions==4.16.0"]) {
    expect(run, spec).toContain(`"${spec}"`);
    const [name, version] = spec.split("==") as [string, string];
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(read("NOTICE"), name).toContain(`${name} ${version}`);
    expect(read("docs/browser-e2e.md"), spec).toContain(spec);
  }
  const sbomGen = read("scripts/sbom.ts");
  // The generator reads every `name==version` pin and maps its license, so a
  // pinned transitive cannot be missing from the inventory.
  expect(sbomGen).toContain("pwPins");
  expect(sbomGen).toContain("([A-Za-z0-9._-]+)==([0-9]");
  for (const name of ["playwright", "pyee", "greenlet", "typing-extensions"]) {
    expect(sbomGen, name).toContain(name);
  }
  // package.json and bun.lock are read as fatal UTF-8 without a BOM, as every
  // other JSON file is.
  expect(sbomGen).toContain('new TextDecoder("utf-8", { fatal: true })');
  // The licenses come from node_modules, so the target needs check-deps.
  expect(read("Makefile")).toContain("sbom: check-bun check-deps");
  expect(read("Makefile")).toContain("LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} bun --no-env-file scripts/sbom.ts");
  // A changed lockfile format fails the generator instead of giving a partial
  // inventory, and the order does not depend on the host's locale.
  expect(sbomGen).toContain("pkgLines");
  expect(sbomGen).toContain("refusing to emit a partial inventory");
  expect(sbomGen).not.toContain(".localeCompare(");
  // The generator never overwrites, and its help and the changelog say what to do instead.
  expect(sbomGen).toContain("O_EXCL");
  expect(sbomGen).toContain("never overwritten: remove it first");
  expect(read("CHANGELOG.md")).toContain("**Breaking (SBOM regeneration):**");
  // The wrappers write only the fixed default path and remove it first, so a
  // second `make verify` regenerates the file and does not exit 1 on it.
  expect(read("Makefile")).toContain("sbom: check-bun check-deps\n\t@_t0=$$(date +%s); rm -f sbom.cdx.json");
  expect(read("Makefile")).not.toContain("refuses to clobber an existing output (wx): make clean");
  expect(read("CHANGELOG.md")).toContain("`make verify` now re-runs over an existing `sbom.cdx.json`");
  expect(read(".gitignore")).toContain("sbom.cdx.json");
  // Without this, a lockfile-format break in scripts/sbom.ts would merge green.
  expect(read(".github/workflows/ci.yml"), "CI runs make sbom").toContain("make sbom");
  const dep = read(".github/dependabot.yml");
  for (const eco of ["package-ecosystem: bun", "package-ecosystem: github-actions"]) {
    expect(dep, eco).toContain(eco);
  }
  // Neither updater can bump the PEP 723 pins (dependabot-core#11946; no
  // uv.lock), so an entry would look like coverage and never open a PR.
  expect(dep).not.toContain("package-ecosystem: pip");
  expect(dep).not.toContain("package-ecosystem: uv");
  expect(dep).toContain("dependabot-core#11946");
  // A pattern that names no package of this tree groups nothing.
  const pkg = JSON.parse(read("package.json")) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
  const direct = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
  const patterns = [...dep.matchAll(/patterns: \[(.*)\]/g)].flatMap((m) => [...defined(m[1]).matchAll(/"([^"]+)"/g)].map((p) => defined(p[1])));
  expect(patterns.length).toBeGreaterThan(0);
  for (const p of patterns) {
    expect(direct.some((name) => new Bun.Glob(p === "*" ? "**" : p).match(name)), `dependabot pattern ${p}`).toBe(true);
  }
  // Dependabot's default, written out so that widening it is a reviewed change.
  expect(dep).toContain("insecure-external-code-execution: deny");
  // `npm` would bump package.json and leave bun.lock behind, the lockfile CI
  // installs from.
  expect(dep).not.toContain("package-ecosystem: npm");
  expect(dep).not.toContain("package-ecosystem: pip");
  // The file says that the toolchain pins have no coverage, so that its entries
  // do not seem to give it.
  expect(dep).toContain("`.tool-versions` (bun/uv/python) and `.bun-version`");
  expect(dep).toContain("no Dependabot ecosystem reads those files");
});

// A type-only transitive is reachable only through dev tooling; without a scope
// every scanner reads it as a required runtime dependency. CycloneDX has no
// `development` scope, so it is `excluded` plus the npm taxonomy's property.
test("sbom scopes dev-reached transitives as excluded, production unscoped", () => {
  const out = join(tmpdir(), `sbom-scope-${process.pid}.json`);
  try {
    execFileSync(process.execPath, [join(root, "scripts/sbom.ts"), out], { cwd: root, encoding: "utf8", timeout: 60_000 });
    const sbom = JSON.parse(readFileSync(out, "utf8")) as {
      components: { name: string; scope?: string; purl: string; "bom-ref": string; hashes?: { alg: string; content: string }[]; licenses?: { license?: { id?: string; name?: string }; expression?: string }[]; properties?: { name: string; value: string }[] }[];
      metadata?: { component?: { "bom-ref"?: string; licenses?: { license?: { id?: string; name?: string } }[] } };
    };
    const pkg = JSON.parse(read("package.json")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    // The 1.6 schema closes `component` (`additionalProperties: false`) and
    // enumerates `scope`: one camel-cased or invented value fails the whole BOM.
    const fields = new Set(["type", "bom-ref", "name", "version", "scope", "hashes", "licenses", "purl", "properties"]);
    for (const c of [...sbom.components, sbom.metadata?.component ?? {}]) {
      expect(Object.keys(c).filter((k) => !fields.has(k)), "fields outside the CycloneDX component").toEqual([]);
      expect(c["bom-ref"], "bom-ref").toStartWith("pkg:");
    }
    for (const c of sbom.components) expect([undefined, "required", "optional", "excluded"], `${c.name} scope value`).toContain(c.scope);
    const byName = new Map(sbom.components.map((c) => [c.name, c.scope]));
    const development = new Set(sbom.components.filter((c) => c.properties?.some((p) => p.name === "cdx:npm:package:development" && p.value === "true")).map((c) => c.name));
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      expect(byName.get(name), `${name} production scope`).toBeUndefined();
      expect(development.has(name), `${name} development property`).toBe(false);
    }
    for (const name of Object.keys(pkg.devDependencies ?? {})) {
      expect(byName.get(name), `${name} dev scope`).toBe("excluded");
      expect(development.has(name), `${name} development property`).toBe(true);
    }
    // One representative transitive per dev-only family.
    for (const name of ["bun-types", "undici-types", "@types/node", "@types/webxr", "@types/stats.js"]) {
      expect(byName.get(name), `${name} transitive dev scope`).toBe("excluded");
      expect(development.has(name), `${name} development property`).toBe(true);
    }
    expect(byName.get("playwright"), "playwright scope").toBe("excluded");
    // Every PEP 723 pin is listed, not only playwright.
    for (const name of ["pyee", "greenlet", "typing-extensions"]) {
      expect(byName.get(name), `${name} scope`).toBe("excluded");
    }
    // An aliased lock key has the purl of its target: `pkg:npm/fflate@0.17.4`
    // would name a tarball that was never downloaded (0.17.4 is the version of
    // stats.js).
    const byBomRef = new Map(sbom.components.map((c) => [c["bom-ref"], c.purl]));
    for (const name of ["@dimforge/rapier3d-compat", "@tweenjs/tween.js", "fflate", "meshoptimizer"]) {
      expect(byBomRef.get(`pkg:npm/${name.replace("@", "%40")}@0.17.4`), `${name} aliased purl`).toBe("pkg:npm/%40types/stats.js@0.17.4");
    }
    // CycloneDX 1.6 wants the hash in hex, not the lockfile's base64, and only
    // SPDX identifiers as a license `id`. Strict validators reject the whole
    // BOM otherwise.
    for (const c of sbom.components) {
      for (const h of c.hashes ?? []) {
        expect(h.content, `${c.name} hash`).toMatch(/^[0-9a-fA-F]{128}$/);
      }
      for (const l of c.licenses ?? []) {
        expect(l.license?.id, `${c.name} license id`).not.toBe("UNLICENSED");
        expect(l.license?.id, `${c.name} license id`).not.toBe("NOASSERTION");
      }
    }
    const rootLic = sbom.metadata?.component?.licenses?.[0]?.license;
    expect(rootLic?.id, "root license id").toBeUndefined();
    expect(rootLic?.name, "root license name").toBe("UNLICENSED");
    // The inventory names the Bun that parsed the lockfile, so that a rebuild
    // can use the same.
    const tools = (sbom.metadata as { tools?: { name: string; version: string }[] } | undefined)?.tools;
    expect(tools?.find((t) => t.name === "bun")?.version, "sbom bun buildinfo").toBe(read(".bun-version").trim());
  } finally {
    rmSync(out, { force: true });
  }
});

test("the sbom is byte-identical under another locale, time zone and epoch", () => {
  // CI uploads this file: a timestamp, host or path in it would make the
  // artifact unreproducible.
  const a = join(tmpdir(), `sbom-repro-a-${process.pid}.json`);
  const b = join(tmpdir(), `sbom-repro-b-${process.pid}.json`);
  const cOut = join(tmpdir(), `sbom-repro-c-${process.pid}.json`);
  try {
    const { SOURCE_DATE_EPOCH: _drop, ...noEpoch } = process.env;
    execFileSync(process.execPath, [join(root, "scripts/sbom.ts"), a], { cwd: root, encoding: "utf8", timeout: 60_000, env: { ...process.env, LC_ALL: "C", TZ: "UTC", SOURCE_DATE_EPOCH: "0" } });
    execFileSync(process.execPath, [join(root, "scripts/sbom.ts"), b], { cwd: root, encoding: "utf8", timeout: 60_000, env: { ...process.env, LC_ALL: "en_US.UTF-8", TZ: "Pacific/Kiritimati", SOURCE_DATE_EPOCH: "999999999" } });
    // An unset epoch counts as 0, as in `${SOURCE_DATE_EPOCH:-0}`, and not as
    // the wall clock.
    execFileSync(process.execPath, [join(root, "scripts/sbom.ts"), cOut], { cwd: root, encoding: "utf8", timeout: 60_000, env: { ...noEpoch, LC_ALL: "C", TZ: "UTC" } });
    expect(readFileSync(b, "utf8"), "sbom double-build bytes").toBe(readFileSync(a, "utf8"));
    expect(readFileSync(cOut, "utf8"), "sbom unset-epoch bytes").toBe(readFileSync(a, "utf8"));
    // The zip of the CI artifact reads its entry times from the filesystem, so
    // the mtime follows the epoch too.
    expect(statSync(a).mtime.getTime(), "sbom a mtime from epoch").toBe(0);
    expect(statSync(b).mtime.getTime(), "sbom b mtime from epoch").toBe(999999999000);
    expect(statSync(cOut).mtime.getTime(), "sbom unset-epoch mtime defaults to 0").toBe(0);
  } finally {
    rmSync(a, { force: true });
    rmSync(b, { force: true });
    rmSync(cOut, { force: true });
  }
});

test("sbom falls back to epoch 0 for a SOURCE_DATE_EPOCH past the Date range instead of failing the write", () => {
  // 9999999999999 is a safe integer in seconds, but its milliseconds exceed the
  // Date range (±8.64e15). utimesSync threw on that Invalid Date after the
  // inventory was written, and the run exited 1.
  const out = join(tmpdir(), `sbom-huge-epoch-${process.pid}.json`);
  try {
    execFileSync(process.execPath, [join(root, "scripts/sbom.ts"), out], { cwd: root, encoding: "utf8", timeout: 60_000, env: { ...process.env, LC_ALL: "C", TZ: "UTC", SOURCE_DATE_EPOCH: "9999999999999" } });
    expect(statSync(out).mtime.getTime(), "sbom huge-epoch mtime falls back to 0").toBe(0);
  } finally {
    rmSync(out, { force: true });
  }
});

test("sbom refuses a bare clone instead of emitting NOASSERTION licenses", () => {
  // `bun scripts/sbom.ts` is a documented entry point without check-deps. On a
  // clone without an install it once exited 0 with NOASSERTION on most
  // components.
  const alt = mkdtempSync(join(tmpdir(), "sortie-manager-sbom-bare-"));
  try {
    cpSync(join(root, "scripts"), join(alt, "scripts"), { recursive: true });
    cpSync(join(root, "src"), join(alt, "src"), { recursive: true });
    for (const f of ["package.json", "bun.lock", "codepoint.ts", "defined.ts", "instant.ts", "invisible.ts", "grapheme.ts", "launchlimits.ts"]) cpSync(join(root, f), join(alt, f));
    cpSync(join(root, "tests", "browser"), join(alt, "tests", "browser"), { recursive: true });
    const out = join(alt, "sbom.cdx.json");
    const res = spawnSync(process.execPath, [join(alt, "scripts", "sbom.ts"), out], { cwd: alt, encoding: "utf8", timeout: 60_000 });
    expect(res.status, "bare-clone sbom exit").toBe(1);
    expect(res.stderr).toContain("make install");
    expect(existsSync(out), "bare-clone sbom writes nothing").toBe(false);
  } finally {
    rmSync(alt, { recursive: true, force: true });
  }
  expect(read("scripts/sbom.ts")).toContain("run 'make install' first");
});

// The running server builds the page, so a production install needs the fontsource packages: they
// stay in `dependencies`. The 0.4.0 entry once said the opposite, and that `@types/three` was gone.
test("changelog dependency claims match package.json", () => {
  const pkg = JSON.parse(read("package.json")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  const md = read("CHANGELOG.md");
  expect(pkg.devDependencies?.["@types/three"]).toBe("0.187.0");
  expect(md).toContain("`@types/three` 0.187.0 stays a dev dependency");
  expect(pkg.dependencies?.["@fontsource/b612"]).toBe("5.3.1");
  expect(pkg.dependencies?.["@fontsource/b612-mono"]).toBe("5.3.1");
  expect(md).toContain("stay production");
});

// web/xterm.css and web/fonts/*.woff2 are copies from the pinned packages. A
// bump that does not copy them again fails here.
test("vendored web assets match their pinned packages byte for byte", () => {
  const same = (a: string, b: string) => readFileSync(join(root, a)).equals(readFileSync(join(root, b)));
  expect(same("web/xterm.css", "node_modules/@xterm/xterm/css/xterm.css")).toBe(true);
  expect(same("web/fonts/b612-latin-400-normal.woff2", "node_modules/@fontsource/b612/files/b612-latin-400-normal.woff2")).toBe(true);
  expect(same("web/fonts/b612-latin-700-normal.woff2", "node_modules/@fontsource/b612/files/b612-latin-700-normal.woff2")).toBe(true);
  expect(same("web/fonts/b612-mono-latin-400-normal.woff2", "node_modules/@fontsource/b612-mono/files/b612-mono-latin-400-normal.woff2")).toBe(true);
  // The font fallback serves the copies, like xterm.css, so a production install
  // needs the packages when the page is built and not again when a font is
  // requested.
  const server = read("src/server.ts");
  expect(server).toContain('"web", "fonts", file');
  expect(server).not.toContain('"node_modules", "@fontsource"');
});

// make reads the pin from .bun-version; a copy that differs would build and
// test under another bun.
test("bun pins agree: .bun-version, packageManager, engines, .tool-versions", () => {
  const pkg = JSON.parse(read("package.json")) as { packageManager?: string; engines?: { bun?: string } };
  const pinned = read(".bun-version").trim();
  expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
  expect(pkg.packageManager).toBe(`bun@${pinned}`);
  expect(pkg.engines?.bun).toBe(pinned);
  expect(read(".tool-versions")).toContain(`bun ${pinned}`);
  // `make test-browser` refuses any uv but this one, so mise and asdf must
  // install it.
  expect(read(".tool-versions")).toContain("uv 0.14.0");
});

// `trustedDependencies: []` replaces Bun's built-in list of packages that may
// run install scripts; no locked package needs one. The registry is the one in
// bunfig.toml, not that of a user or global config. The audit is part of
// `check`, so CI cannot skip it.
test("no dependency may run install scripts, the registry is pinned here and check runs the audit", () => {
  const pkg = JSON.parse(read("package.json")) as { trustedDependencies?: string[]; scripts?: Record<string, string> };
  expect(pkg.trustedDependencies).toEqual([]);
  expect(read("bunfig.toml")).toContain('[install]');
  expect(read("bunfig.toml")).toContain('registry = "https://registry.npmjs.org"');
  expect(read("bun.lock")).toContain('"trustedDependencies": []');
  // 7 days: a release that was compromised today cannot enter through a
  // regenerated lockfile.
  expect(read("bunfig.toml")).toContain("minimumReleaseAge = 604800");
  // `bun test` without make names `make install` on a clean clone.
  expect(read("bunfig.toml")).toContain("preload");
  expect(read("tests/preload.ts")).toContain("make install");
  // BUN_CONFIG_REGISTRY overrides bunfig.toml, so the recipe passes the
  // registry itself.
  expect(read("Makefile")).toContain("--registry=https://registry.npmjs.org");
  expect(pkg.scripts?.check).toContain("bun --no-env-file audit");
  // `check` parses the browser harness, or a syntax error would fail only
  // `make test-browser`. The encoding is explicit because python3 in a C locale
  // can read the file as ASCII and stop at the first other byte.
  expect(pkg.scripts?.check).toContain("python3 -c \"import ast; ast.parse(open('tests/browser/run.py', encoding='utf-8').read())\"");
  // No gate type-checks the Python, so every function must at least carry its
  // annotations.
  const browserSrc = read("tests/browser/run.py");
  const browserFuncs = [...browserSrc.matchAll(/^def (\w+)\(([^)]*)\)\s*(?:->\s*([^:]+))?:/gmu)];
  expect(browserFuncs.length, "browser harness functions found").toBeGreaterThan(0);
  for (const [, name, params = "", ret] of browserFuncs) {
    expect(ret, `browser ${name} return annotation`).toBeTruthy();
    if (params.trim()) {
      for (const arg of params.split(",").map((a) => a.trim()).filter(Boolean)) {
        expect(arg, `browser ${name} argument ${arg} annotated`).toMatch(/:\s*\S/);
      }
    }
  }
  // No bytecode in the tree, even if this leg imports the harness one day: a
  // `.pyc` was committed once.
  expect(pkg.scripts?.check).toContain("PYTHONDONTWRITEBYTECODE=1 PYTHONPYCACHEPREFIX=.scratch/pycache python3 -c");
  // Each leg prints its wall time from a subshell that exits with the leg's own
  // code, so a failed leg still stops the chain.
  for (const leg of ["typecheck", "test", "audit", "shell lint"]) {
    expect(pkg.scripts?.check, `check leg ${leg} is timed`).toContain(`gate-step: ${leg} $(( $(date +%s) - _t0 ))s`);
  }
  expect(pkg.scripts?.check).toContain("exit $_rc");
  expect(read(".github/workflows/ci.yml")).toContain("make check");
  // Bun loads `.env*` from the current directory before any script runs: a
  // stray file there could change the registry, the locale or the time zone of
  // the gate. Only `bun start` keeps that.
  expect(read("Makefile")).toContain("bun --no-env-file install");
  expect(read("Makefile")).toContain("bun --no-env-file test");
  expect(read("Makefile")).toContain("bun --no-env-file scripts/sbom.ts");
  for (const [name, script] of Object.entries((JSON.parse(read("package.json")) as { scripts?: Record<string, string> }).scripts ?? {})) {
    if (name === "start" || name === "demo") continue; // demo mirrors `bun start`: operator .env auto-load kept, like make demo
    // These two call make, whose recipes seal every bun call.
    if (name === "test-one" || name === "shellcheck") continue;
    expect(script, `package.json ${name} seals env files`).toContain("--no-env-file");
  }
});

test("validation uses Bun's built-in linter and formatter with pinned rules", () => {
  const make = read("Makefile");
  const pkg = JSON.parse(read("package.json"));
  expect(pkg.devDependencies["@biomejs/biome"]).toBeUndefined();
  expect(pkg.devDependencies.typescript).toBeUndefined();
  expect(pkg.scripts.validate).toContain("bun --no-env-file lint --no-script --max-warnings=0");
  expect(pkg.scripts.fmt).toContain("bun --no-env-file fmt --no-script");
  // The tree is not kept in this format: without a file named, fmt would rewrite all of it.
  expect(make).toContain("bun --no-env-file run fmt $(FILE)");
  const dir = mkdtempSync(join(tmpdir(), "fmt-"));
  try {
    for (const name of ["package.json", ".bun-version"]) copyFileSync(join(root, name), join(dir, name));
    writeFileSync(join(dir, "a.ts"), "export  const a=1\n");
    const fmt = (...files: string[]) => spawnSync(process.execPath, ["--no-env-file", "run", "--silent", "fmt", ...files], { cwd: dir, encoding: "utf8", timeout: 60_000 });
    const all = fmt();
    expect(all.status, all.stderr).toBe(2);
    expect(all.stderr).toStartWith("fmt: name the files to format");
    expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("export  const a=1\n");
    expect(fmt("a.ts").status).toBe(0);
    expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("export const a = 1;\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // These legs print their own time too, for a local `bun run verify`.
  for (const leg of ["validate", "sbom"] as const) {
    expect(pkg.scripts?.[leg], `${leg} leg is timed`).toContain(`gate-step: ${leg} $(( $(date +%s) - _t0 ))s`);
  }
  const bunfig = read("bunfig.toml");
  expect(bunfig).toContain("[lint.rules]");
  for (const rule of [
    '"eqeqeq" = "error"',
    '"no-var" = "error"',
    '"no-eval" = "error"',
    '"no-implied-eval" = "error"',
    '"no-debugger" = "error"',
    '"no-alert" = "error"',
    '"no-script-url" = "error"',
    '"no-extend-native" = "error"',
    '"no-new-func" = "error"',
    '"no-proto" = "error"',
    '"no-throw-literal" = "error"',
    '"no-useless-assignment" = "error"',
    '"prefer-const" = "error"',
    '"bun:test/no-disabled-tests" = "error"',
    '"bun:test/no-focused-tests" = "error"',
    '"bun:test/no-identical-title" = "error"',
    '"bun:test/no-duplicate-hooks" = "error"',
    '"bun:test/no-export" = "error"',
    '"import/no-self-import" = "error"',
    '"import/no-cycle" = "error"',
  ]) {
    expect(bunfig, `bunfig lint rule ${rule}`).toContain(rule);
  }
  expect(make).toContain("bun --no-env-file run validate");
  expect(make).toContain("check-deps:");
  expect(make).toContain("run 'make install' first");
  expect(make).toContain("check: check-bun check-deps");
  expect(make).toContain("typecheck: check-bun check-deps");
  expect(make).toContain("validate: check-bun check-deps");
  // run and demo build the page from web/ and node_modules: without an install
  // every page request would answer 503.
  expect(make).toContain("run: check-bun check-deps");
  expect(make).toContain("demo: check-bun check-deps");
  // The full suite builds pages too. test-one is exempt, for the pure suites.
  expect(make).toContain("test: check-bun check-deps check-tools");
  expect(make).toContain("check: check-bun check-deps check-tools");
  // check-tools names a missing host tool before a test fails on it.
  expect(make).toContain("check-tools: python3 not found on PATH");
  expect(make).toContain("check-tools: curl not found on PATH");
  expect(make).toContain("check-tools: openssl not found on PATH");
  expect(make).toContain("check-tools: bash not found on PATH");
  // Without git the changelog and version-tag tests only print SKIP, and would
  // first run in CI.
  expect(make).toContain("check-tools: git not found on PATH");
  // Under RUNNER_TEMP, an older shellcheck in the home directory cannot shadow
  // the pinned one.
  expect(read(".github/workflows/ci.yml")).toContain('install -m 0755 "$RUNNER_TEMP/shellcheck-v0.10.0/shellcheck" "$RUNNER_TEMP/bin/shellcheck"');
  expect(read(".github/workflows/ci.yml")).not.toContain('"$HOME/.local/bin"');
  expect(make).toContain("bun not found on PATH; install bun");
  expect(make).toContain("https://bun.sh");
  // A path that does not exist is named, instead of bun's own note.
  expect(make).toContain("test-one: no such test file:");
  // A missing uv gets an install hint instead of a bare 127.
  expect(make).toContain("test-browser: uv not found on PATH");
  // The browser harness is no bun test; the message names make test-browser.
  expect(make).toContain("test-one: FILE=");
  expect(make).toContain("make test-browser");
  // `make help` once left out the audit and the shell lint.
  const helpCheck = /make check\s+([^']*)/.exec(make)?.[1] ?? "";
  expect(helpCheck, "help names the audit leg").toContain("audit");
  expect(helpCheck, "help names the shellcheck leg").toContain("shellcheck");
  // The Makefile and the check script list the same shell scripts, or a new one
  // would be missing from one gate.
  const shellScripts = /SHELL_SCRIPTS := ([^\n]+)/.exec(make)?.[1]?.trim() ?? "";
  expect(shellScripts).toBe("scripts/demo-sortie tests/fixtures/fake-sortie tests/browser/sortie");
  const pkgCheck = (JSON.parse(read("package.json")) as { scripts?: Record<string, string> }).scripts?.check ?? "";
  for (const f of shellScripts.split(" ")) expect(pkgCheck, `check script lints ${f}`).toContain(f);
  // Browser harness failure paths name the fix, not a bare KeyError/launch error.
  const browser = read("tests/browser/run.py");
  expect(browser).toContain("PATH is unset");
  // `python3 tests/browser/run.py` on a clean clone names `make test-browser`
  // instead of a ModuleNotFoundError.
  expect(browser).toContain("playwright is not installed for this Python");
  expect(browser).toContain("run `make test-browser`");
  // The hint must name the pinned driver: an unpinned `uvx playwright` installs
  // a Chromium that the pinned driver cannot launch. The other flags are those
  // of the `uv run` below, so that no config, venv, interpreter or cache of the
  // host changes the result. Without `--isolated` uvx reads `UV_NO_PROJECT`,
  // venv hints and the pyproject.toml of the current directory; without
  // `--python` a host `UV_PYTHON` wins.
  expect(browser).toContain("PYTHONHASHSEED=0 UV_CACHE_DIR=.scratch/uv-cache PLAYWRIGHT_BROWSERS_PATH=.scratch/ms-playwright uvx --no-sources --no-config --isolated --no-managed-python --python 3.12.3 --default-index=https://pypi.org/simple playwright==1.61.0 pyee==13.0.1 greenlet==3.5.6 typing-extensions==4.16.0 install chromium");
  expect(browser).toContain("uv 0.14.0");
  expect(browser).not.toContain("uvx playwright install chromium");
  // Without the other three pins, uvx would resolve playwright's ranges to
  // unreviewed releases.
  expect(browser).not.toContain("playwright==1.61.0 install chromium");
  expect(read("docs/browser-e2e.md")).not.toContain("playwright==1.61.0 install chromium");
  expect(read("Makefile")).not.toContain("playwright==1.61.0 install chromium");
  expect(browser).not.toContain("uvx --no-config");
  expect(read("docs/browser-e2e.md")).toContain("PYTHONHASHSEED=0 UV_CACHE_DIR=.scratch/uv-cache PLAYWRIGHT_BROWSERS_PATH=.scratch/ms-playwright uvx --no-sources --no-config --isolated --no-managed-python --python 3.12.3 --default-index=https://pypi.org/simple playwright==1.61.0 pyee==13.0.1 greenlet==3.5.6 typing-extensions==4.16.0 install chromium");
  expect(read("docs/browser-e2e.md")).not.toContain("uvx --no-config");
  // `uv run` checks `requires-python` before it resolves, so a wrong python is
  // named and the harness does not fail in the middle of a run.
  expect(browser).toContain('requires-python = "==3.12.3.*"');
  // text=True alone would decode the server's port line with the host's locale.
  expect(browser).toContain('encoding="utf-8"');
  // `--no-project` alone still reads `tool.uv.sources` of a parent
  // pyproject.toml and the user's uv.toml, which can redirect the resolve.
  expect(read("Makefile")).toContain("uv run --no-project --no-sources --no-config --no-managed-python --python $(PINNED_PYTHON) --default-index=https://pypi.org/simple tests/browser/run.py");
  expect(browser).toContain("uv run --no-project --no-sources --no-config --no-managed-python --python 3.12.3 --default-index=https://pypi.org/simple tests/browser/run.py");
  expect(read("docs/browser-e2e.md")).toContain("--no-sources --no-config --no-managed-python --python 3.12.3 --default-index=https://pypi.org/simple");
  // uv itself is pinned to 0.14.0 and may use only the system's python 3.12.3,
  // never one it downloads. The audit takes the registry explicitly, as
  // `make install` does, so BUN_CONFIG_REGISTRY cannot redirect it.
  expect(read("Makefile")).toContain('test "$$(uv --version | cut -d\' \' -f1-2)" = "uv $(PINNED_UV)"');
  expect(read("Makefile")).toContain("need uv $(PINNED_UV)");
  expect(read("Makefile")).toContain("PINNED_PYTHON");
  expect(read(".tool-versions")).toContain("python 3.12.3");
  expect(read("docs/browser-e2e.md")).toContain("Python `3.12.3`");
  expect(make).toContain("PINNED_UV := $(shell sed -n 's/^uv //p' .tool-versions");
  expect((JSON.parse(read("package.json")) as { scripts?: Record<string, string> }).scripts?.check ?? "").toContain(
    "bun --no-env-file audit --registry=https://registry.npmjs.org",
  );
});

test("make test-browser accepts the pinned uv however it prints its build, and passes it no conflicting flags", () => {
  // uv 0.14.0 appends its target triple to `--version`, and refuses `--no-managed-python` beside
  // `--python-preference`. Stand-in tools: the gate must admit this uv and hand it a command it accepts.
  const bin = mkdtempSync(join(tmpdir(), "sortie-manager-browser-gate-"));
  try {
    const tool = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    tool("python3", "echo 3.12.3");
    const gate = (version: string) => {
      tool("uv", `[ "$1" = --version ] && { echo "${version}"; exit 0; }\necho "uv-argv: $*"`);
      return spawnSync("make", ["test-browser"], { cwd: root, env: { ...process.env, PATH: `${bin}:${process.env["PATH"]}`, CHROMIUM: "/dev/null" }, encoding: "utf8", timeout: 60_000 });
    };
    for (const version of ["uv 0.14.0 (x86_64-unknown-linux-gnu)", "uv 0.14.0"]) {
      const r = gate(version);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("uv-argv: run --no-project --no-sources --no-config --no-managed-python --python 3.12.3 ");
      expect(r.stdout).not.toContain("--python-preference");
    }
    for (const bad of ["uv 0.14.00 (x86_64-unknown-linux-gnu)", "0.14.0", "other 0.14.0"]) {
      const other = gate(bad);
      expect(other.status, bad).toBe(2);
      expect(other.stderr, bad).toContain("test-browser: need uv 0.14.0");
    }
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test("build entry points pin locale, timezone, env and timestamp base", () => {
  const make = read("Makefile");
  const browser = read("tests/browser/run.py");
  expect(make).toContain("export LC_ALL := C");
  expect(make).toContain("export TZ := UTC");
  // Set per recipe and never exported: an export would put `make run` and `make demo` on
  // .env.test*.
  expect(make).not.toContain("export NODE_ENV");
  expect(make).not.toContain("export BUN_ENV");
  expect(make).toContain("NODE_ENV=test BUN_ENV=test bun --no-env-file test");
  // Screenshots and fixture times of the browser suite must not depend on the
  // host.
  expect(make).toContain("LC_ALL=C TZ=UTC PYTHONHASHSEED=0 UV_CACHE_DIR=\"$(CURDIR)/.scratch/uv-cache\" PLAYWRIGHT_BROWSERS_PATH=\"$(CURDIR)/.scratch/ms-playwright\" SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} uv run");
  expect(make).toContain("SOURCE_DATE_EPOCH");
  // Under another locale shellcheck can translate and sort its findings
  // differently.
  expect(make).toContain("LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} shellcheck $(SHELL_SCRIPTS)");
  expect((JSON.parse(read("package.json")) as { scripts?: Record<string, string> }).scripts?.check ?? "").toContain("LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$" + "{SOURCE_DATE_EPOCH:-0} shellcheck scripts/demo-sortie");
  expect((JSON.parse(read("package.json")) as { scripts?: Record<string, string> }).scripts?.check ?? "").toContain("LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$" + "{SOURCE_DATE_EPOCH:-0} bash -n scripts/demo-sortie");
  // A host PYTHONHASHSEED changes the order of sets on each run, and the uv and
  // playwright caches in $HOME may hold what another project left there.
  expect(make).toContain('PYTHONHASHSEED=0 UV_CACHE_DIR="$(CURDIR)/.scratch/uv-cache" PLAYWRIGHT_BROWSERS_PATH="$(CURDIR)/.scratch/ms-playwright"');
  expect(browser).toContain("PYTHONHASHSEED=0 UV_CACHE_DIR=<checkout>/.scratch/uv-cache PLAYWRIGHT_BROWSERS_PATH=<checkout>/.scratch/ms-playwright");
  // The wrappers pass `--no-env-file` to the outer `bun run` too.
  expect(make).toContain("bun --no-env-file run check");
  expect(make).toContain("bun --no-env-file run typecheck");
  expect(make).toContain("bun --no-env-file run validate");
  // On a clean clone `make test-browser` installs the pinned Chromium itself,
  // unless CHROMIUM is set. It probes for `chrome` and `headless_shell`
  // separately: one search for either took a partial install for a complete
  // one, and the launch failed. The probe is `-print | head -n 1` because
  // `-print -quit` is GNU only: on macOS it failed, and the ~150 MB install ran
  // every time.
  expect(make).toContain("test-browser: no complete Chromium under .scratch/ms-playwright and CHROMIUM unset");
  expect(make).toContain("find \"$(CURDIR)/.scratch/ms-playwright\" -name 'chrome' -print 2>/dev/null | head -n 1 | grep -q .");
  expect(make).toContain("find \"$(CURDIR)/.scratch/ms-playwright\" -name 'headless_shell' -print 2>/dev/null | head -n 1 | grep -q .");
  expect(make).not.toContain("-print -quit");
  expect(make).not.toContain("-name 'chrome' -o -name 'headless_shell'");
  expect(make).toContain("uvx --no-sources --no-config --isolated --no-managed-python --python $(PINNED_PYTHON) --default-index=https://pypi.org/simple playwright==1.61.0 pyee==13.0.1 greenlet==3.5.6 typing-extensions==4.16.0 install chromium");
  expect(make).toContain("test-browser: bundled Chromium install failed");
  expect(make).not.toContain("uvx playwright install");
  // The demo fleet of the fixture server must not show the host's epoch in the screenshots.
  expect(read("tests/browser/run.py")).toContain('"SOURCE_DATE_EPOCH": "0"');
  // The fixture server spawns the demo fleet, so its whole process group is
  // stopped: killing the leader alone left the children running and holding the
  // port.
  expect(browser).toContain("start_new_session=True");
  expect(browser).toContain("os.killpg(server.pid, 15)");
  expect(browser).toContain("os.killpg(server.pid, 9)");
  expect(browser).not.toContain("server.terminate()");
  // make and package.json use the same base: 0 when unset, and an empty value counts
  // as unset in both.
  expect(make).toContain("ifeq ($(strip $(SOURCE_DATE_EPOCH)),)");
  expect(make).toContain("export SOURCE_DATE_EPOCH := 0");
  expect(read("src/page.ts")).toContain('sourcemap: "none"');
  // Longest names first: when one name contains another, the content hash must
  // not depend on Bun's output order.
  expect(read("src/page.ts")).toContain("[...raw.keys()].sort((a, b) => b.length - a.length || codepoint(a, b))");
  // Plain prerequisites have no order under -j, so the gates are chained.
  expect(make).toContain("verify: check-bun check-deps check-tools\n\t$(MAKE) check && $(MAKE) validate && $(MAKE) sbom");
  // A pattern without a match is named, and page-building suites ask for an
  // install first.
  expect(make).toContain("test-one: no test file matches FILE=");
  expect(make).toContain("node_modules missing; run 'make install' first");
  expect(make).toContain("page-building suites need it");
  // A bare name resolves under tests/. `make clean` removes what the gates
  // generated, never node_modules.
  expect(make).toContain('test -f "tests/$$f.test.ts"');
  expect(make).toContain("rm -f sbom.cdx.json dist/sortie-manager\n");
  // Everything that describes clean names the compiled binary it deletes.
  for (const [name, line] of [
    ["make help", /'make clean .*'/.exec(make)?.[0]],
    ["clean's own message", /@echo "clean: removed .*"/.exec(make)?.[0]],
    ["README.md", /^make clean .*$/m.exec(read("README.md"))?.[0]],
    ["CONTRIBUTING.md", /`make clean` removes .*$/m.exec(read("CONTRIBUTING.md"))?.[0]]
  ] as const) {
    expect(line, name).toContain("dist/sortie-manager");
  }
  // Globs, so that the directory of a suite that is gone does not survive a
  // clean.
  expect(make).toContain(".scratch/collector-* .scratch/copies-*");
  expect(make).toContain(".scratch/pycache .scratch/collector-*");
  expect(make).toContain(".scratch/native-telemetry-*");
  expect(make).toContain(".scratch/test-* .scratch/ts-probe*");
  const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };
  // Typechecking runs through Bun's built-in `bun check --no-script` (no external tsc).
  expect(pkg.scripts?.typecheck).toContain("bun --no-env-file check --no-script");
  expect(pkg.scripts?.check).toContain("bun --no-env-file check --no-script");
  // Serving is no gate: sortie can start the user's own tmux server, and all its later sessions would inherit the pins.
  for (const name of ["start", "demo"] as const) expect(pkg.scripts?.[name]).not.toMatch(/LC_ALL|TZ=|SOURCE_DATE_EPOCH/);
  expect(make.match(/^\t.*\bbun start$/gm)).toHaveLength(2);
  for (const line of make.match(/^\t.*\bbun start$/gm) ?? []) expect(line).toStartWith("\t$(USER_ENV) ");
  for (const name of ["typecheck", "test", "check"] as const) {
    const script = pkg.scripts?.[name] ?? "";
    expect(script).toContain("LC_ALL=C TZ=UTC");
    expect(script).toContain(`SOURCE_DATE_EPOCH=\${SOURCE_DATE_EPOCH:-0}`);
  }
  expect(pkg.scripts?.test).toContain("NODE_ENV=test BUN_ENV=test");
  expect(pkg.scripts?.check).toContain("NODE_ENV=test BUN_ENV=test");
  // Every leg prints its own time, so a grown one shows in the log of a single
  // command.
  expect(pkg.scripts?.typecheck, "typecheck times itself").toContain("gate-step: typecheck");
  expect(pkg.scripts?.test, "test times itself").toContain("gate-step: test");
  expect(make, "make test times itself").toContain("gate-step: test");
  for (const leg of ["install", "test-one", "test-browser", "sbom", "shell lint"] as const) {
    expect(make, `make ${leg} times itself`).toContain(`gate-step: ${leg}`);
  }
  // start and demo refuse another bun too, as check-bun does.
  for (const name of ["start", "demo"] as const) {
    const script = pkg.scripts?.[name] ?? "";
    expect(script, `${name} refuses a floating bun`).toContain("need bun $p (.bun-version)");
    expect(script, `${name} guards the pin file`).toContain(".bun-version missing or empty; refusing to float the bun version");
  }
  // So do the gate scripts: a pass under another bun could still fail in CI.
  for (const name of ["typecheck", "test", "check", "validate", "sbom"] as const) {
    const gate = pkg.scripts?.[name] ?? "";
    expect(gate, `${name} refuses a floating bun`).toContain("need bun $p (.bun-version)");
    expect(gate, `${name} guards the pin file`).toContain(".bun-version missing or empty; refusing to float the bun version");
  }
  for (const name of ["test", "check"] as const) {
    expect(pkg.scripts?.[name], `${name} names missing bash`).toContain("bash not found on PATH; install bash");
  }
  expect(pkg.scripts?.validate).toContain("LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$" + "{SOURCE_DATE_EPOCH:-0}");
  // On a clean clone each script names `make install`.
  expect(pkg.scripts?.typecheck).toContain("run 'make install' first");
  expect(pkg.scripts?.check).toContain("run 'make install' first");
  expect(pkg.scripts?.validate).toContain("run 'make install' first");
  expect(pkg.scripts?.test).toContain("run 'make install' first");
  // Assignments before `a && b` apply to `a` only, so each leg of verify has
  // its own. The script ends in a call, so that arguments Bun appends reach the
  // function.
  expect(pkg.scripts?.verify).toContain("bun --no-env-file run check &&");
  expect(pkg.scripts?.verify).toContain("bun --no-env-file run validate");
  expect(pkg.scripts?.verify).toContain("bun --no-env-file run sbom");
  expect(pkg.scripts?.verify).toContain('_verify "$@"');
  expect(pkg.scripts?.sbom).toContain("run 'make install' first");
  expect(pkg.scripts?.sbom).toContain("rm -f sbom.cdx.json; LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$" + "{SOURCE_DATE_EPOCH:-0} bun --no-env-file scripts/sbom.ts \"$@\"");
  // Both wrappers pin the epoch, which becomes the mtime of the uploaded inventory.
  expect(make).toContain("LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} bun --no-env-file scripts/sbom.ts");
  expect(pkg.scripts?.sbom).toContain("SOURCE_DATE_EPOCH=$" + "{SOURCE_DATE_EPOCH:-0}");
  // A retry without the frozen lockfile would exit 0 on drifted packages,
  // rewrite bun.lock unreviewed and store them in CI's cache under the
  // committed lock's key.
  expect(make).toContain("bun --no-env-file install --frozen-lockfile --registry=https://registry.npmjs.org");
  expect(make).toContain("refusing to drift from bun.lock");
  expect(make).not.toContain("retrying once without --frozen-lockfile");
  // A frozen install over an existing tree keeps undeclared extras.
  expect(make).toContain("\t@rm -rf node_modules\n\t@_t0=$$(date +%s); bun --no-env-file install --frozen-lockfile");
  expect(make).toContain("never prunes undeclared extras");
  expect(pkg.scripts?.sbom).toContain("bun --no-env-file scripts/sbom.ts");
  expect(pkg.scripts?.demo).toContain("run 'make install' first");
  expect(pkg.scripts?.demo).toContain('SORTIE_MANAGER_SORTIE="$PWD/scripts/demo-sortie"');
  // check and test name a missing host tool, as `make check` does.
  for (const name of ["check", "test"] as const) {
    const script = pkg.scripts?.[name] ?? "";
    expect(script, `${name} names python3`).toContain("python3 not found on PATH");
    expect(script, `${name} names curl`).toContain("curl not found on PATH");
    expect(script, `${name} names openssl`).toContain("openssl not found on PATH");
    expect(script, `${name} names git`).toContain("git not found on PATH");
  }
  // Without node_modules the server would start and answer every page with 503.
  expect(pkg.scripts?.start).toContain("start: node_modules missing; run 'make install' first");
  // Bun hands these lines to a shell, and no gate runs `start`: an unbalanced
  // brace there once stopped `bun start`, `make run` and `make demo` with a
  // syntax error.
  for (const [name, script] of Object.entries(pkg.scripts ?? {})) {
    const parsed = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
    expect(parsed.status, `package.json script ${name} parses under bash -n: ${parsed.stderr}`).toBe(0);
  }
  // Without `"$@"` the shell would drop `--help`, `--version` and the history
  // modes, and the server would serve.
  for (const name of ["start", "demo"] as const) {
    expect(pkg.scripts?.[name], `${name} forwards its arguments`).toContain('bun src/server.ts "$@"');
  }
  // Bun appends the arguments of `bun run <gate>` to the end of the line: after
  // a closing subshell that is a syntax error, and after a plain command they
  // are lost. So each gate ends in a call that forwards "$@".
  expect(pkg.scripts?.test, "test forwards its arguments").toContain('bun --no-env-file test --timeout 60000 "$@"');
  // One limit for every documented way to run the suite, long enough for a busy host.
  expect(pkg.scripts?.check).toContain("bun --no-env-file test --timeout 60000;");
  expect(make).toContain("bun --no-env-file test --timeout 60000 $(TEST_ARGS)");
  expect(pkg.scripts?.validate, "validate forwards its arguments").toContain('bun --no-env-file lint --no-script --max-warnings=0 "$@"');
  expect(pkg.scripts?.validate, "validate ends in a call").toContain('_validate "$@"');
  expect(pkg.scripts?.sbom, "sbom forwards its arguments").toContain('scripts/sbom.ts "$@"');
  expect(pkg.scripts?.sbom, "sbom ends in a call").toContain('_sbom "$@"');
  // `check` and `verify` chain several tools, so no one tool owns an argument:
  // forwarding it skipped the typecheck, test and audit legs and still exited 0.
  for (const name of ["check", "verify"] as const) {
    const run = spawnSync(process.execPath, ["--no-env-file", "run", "--silent", name, "scripts/demo-sortie"], { cwd: root, encoding: "utf8", timeout: 60_000 });
    expect(run.status, `bun run ${name} <arg>: ${run.stderr}`).toBe(2);
    expect(run.stderr).toStartWith(`${name}: takes no arguments`);
  }
  // These two call make, so that the FILE= handling and SHELL_SCRIPTS exist
  // once.
  expect(pkg.scripts?.["test-one"]).toBe("FILE=$" + "{FILE:-} TEST_ARGS=$" + "{TEST_ARGS:-} make test-one");
  expect(pkg.scripts?.shellcheck).toBe("make shellcheck");
  // TEST_ARGS reaches the single file, so one test of one file is one command.
  expect(make).toContain("bun --no-env-file test --timeout 60000 $$f $(TEST_ARGS)");
  // tests/text, tests/text.test and a bare basename mean the .test.ts file; a
  // name that matches several files is refused with the list.
  expect(make).toContain('tests/*.test) f="$$f.ts"');
  // FILE=text.test, without a slash, is completed the same way.
  expect(make).toContain('*.test) f="$$f.ts"');
  expect(make).toContain("matches several test files");
  expect(make).toContain("name one exactly");
  // The pure suites run before an install; page-building ones ask for it.
  for (const pure of ["tests/text.test.ts", "tests/frames.test.ts", "tests/session.test.ts", "tests/childenv.test.ts", "tests/termargv.test.ts"]) {
    expect(make, `test-one pre-install whitelist admits ${pure}`).toContain(pure);
  }
  expect(make).toContain("page-building suites need it");
});

// Dates are in UTC: v0.3.0 was tagged on 2026-12-12 +0800, which is 2026-12-11
// in UTC.
test("changelog release dates descend with the versions (same-day releases share a date)", () => {
  const dates = [...read("CHANGELOG.md").matchAll(/^## \[(?!Unreleased)[^\]]+\] - (\d{4}-\d{2}-\d{2})$/gm)].map((m) => m[1]);
  expect(dates.length).toBeGreaterThanOrEqual(3);
  expect([...dates].sort().reverse()).toEqual(dates);
});

// The runner labels must not float, the checkout token must not reach steps that run
// third-party code, a hung job must end in minutes, and a newer push cancels an older run,
// except a tag's, which proves the release. Without the full history the `git log` and
// `git tag` tests would only print SKIP in CI.
test("CI pins its runner, bounds its job, and never persists the checkout token", () => {
  const ci = read(".github/workflows/ci.yml");
  const make = read("Makefile");
  // One field names the runner and the artifact. A separate `runs-on` per leg
  // once labelled the SBOM with an OS the leg did not run on.
  expect(ci).toContain("os: [ubuntu-24.04, macos-26]");
  expect(ci).toContain("runs-on: $" + "{{ matrix.os }}");
  expect(ci).not.toContain("matrix.runs-on");
  expect(ci).not.toMatch(/runs-on:\s*ubuntu-latest\b/);
  expect(ci).not.toMatch(/runs-on:\s*macos-latest\b/);
  expect(ci).toContain("persist-credentials: false");
  expect(ci).toContain("fetch-depth: 0");
  expect(ci).toContain("timeout-minutes: 15");
  expect(ci).toContain("concurrency:");
  expect(ci).toContain("cancel-in-progress: $" + "{{ github.ref_type != 'tag' }}");
  expect(ci).not.toContain("cancel-in-progress: true");
  expect(ci).toContain("permissions:\n  contents: read");
  // Only main and release tags: a push to a PR branch would run the gate twice
  // for one commit.
  expect(ci).toContain("push:\n    branches: [main]\n    tags:");
  expect(ci).toContain('tags: ["v*"]');
  expect(ci).toContain("pull_request:");
  expect(ci).toContain("timeout-minutes: 5");
  expect(ci).toContain("timeout-minutes: 10");
  expect(ci).toContain("~/.bun/install/cache");
  // A Bun bump can change the cache layout while bun.lock stays the same, and
  // the Makefile names the registry.
  expect(ci).toContain("hashFiles('bun.lock', '.bun-version', 'Makefile')");
  expect(ci).not.toContain("hashFiles('bun.lock') }}");
  expect(ci).not.toContain("hashFiles('bun.lock', '.bun-version') }}");
  // A fallback to a partly matching key would restore the old Bun's cache after
  // a bump.
  expect(ci).not.toContain("restore-keys:");
  expect(ci).toContain("$" + "{{ runner.arch }}-");
  expect(ci).toContain("bun-$" + "{{ runner.os }}-$" + "{{ runner.arch }}-");
  // The cache has its own save step: the combined action saves only after a
  // green job, so every retry after a lockfile bump downloaded the tarballs
  // again. A failed install is not saved, or tarballs the lock never pinned
  // would sit under its key.
  expect(ci).toContain("- name: Save Bun install cache");
  expect(ci).toContain("id: bun-cache-restore");
  expect(ci).toContain("id: install-deps");
  expect(ci).toContain("actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0");
  expect(ci).toContain("steps.install-deps.outputs.exit-code == '0'");
  expect(ci).toContain("steps.bun-cache-restore.outputs.cache-hit != 'true'");
  // A mismatch of package.json and bun.lock must fail the leg. An install that
  // repaired it would leave a green gate on a tree nobody reviewed.
  expect(ci).toContain('MAKE_INSTALL_FROZEN_ONLY: "1"');
  expect(ci).toContain('echo "exit-code=$' + "{_rc:-0}\" >> \"$GITHUB_OUTPUT\"");
  // Any value but unset or 1 is refused, so a typo cannot read as unfrozen.
  expect(make).toContain('case "$$MAKE_INSTALL_FROZEN_ONLY" in ""|1)');
  expect(make).toContain("refusing to guess unfrozen");
  expect(make).not.toContain('test "$$MAKE_INSTALL_FROZEN_ONLY" != "1" || { bun --no-env-file install');
  expect(ci).toContain("steps.bun-cache-restore.outputs.cache-primary-key");
  expect(ci).not.toContain("uses: actions/cache@");
  // The restore action prints no key, so a cache that never hits would look
  // like one that works.
  expect(ci).toContain("- name: Report Bun install cache outcome");
  expect(ci).toContain("gate-step: bun install cache");
  expect(ci).toContain("exact hit");
  expect(ci).toContain("cold miss");
  expect(ci).toContain("cache-matched-key");
  // The save step leaves no line in the log when its `if:` skips it.
  expect(ci).toContain("- name: Name the cache-save outcome");
  expect(ci).toContain("SKIP bun install cache save: exact cache hit restored");
  // CI runs the gates through make, so check-bun and check-deps cannot be
  // skipped.
  expect(ci).toContain("make install");
  expect(ci).toContain("make check");
  expect(ci).toContain("make validate");
  expect(ci).not.toMatch(/- run: bun (?:run|install)\b/);
  // shellcheck is one tarball pinned by sha256 on both legs: the noble apt pin
  // vanished when its pocket rotated, and Homebrew floated. OS and architecture
  // are both named and any other pair is empty, or an unknown architecture
  // would get the wrong tarball.
  expect(ci).toContain("shellcheck-v0.10.0.$SHELLCHECK_PLATFORM.tar.xz");
  expect(ci).toContain("runner.os == 'Linux' && runner.arch == 'X64' && 'linux.x86_64'");
  expect(ci).toContain("runner.os == 'macOS' && runner.arch == 'ARM64' && 'darwin.aarch64'");
  expect(ci).not.toContain("SHELLCHECK_ARCH");
  expect(ci).not.toContain("SHELLCHECK_HOSTOS");
  // Only Windows may skip this step. With a condition for one OS, the
  // unsupported-runner exit below could not be reached.
  expect(ci).toMatch(/- name: Install shellcheck\n\s+#.*\n\s+#.*\n\s+#.*\n\s+#.*\n\s+if: \$\{\{ runner\.os != 'Windows' \}\}/);
  expect(ci).not.toMatch(/^\s+if: runner\.os != 'Windows'\s*$/m);
  // GITHUB_PATH applies to later steps only: a bare `shellcheck --version` here
  // would run the runner image's own, if any.
  expect(ci).toContain('"$RUNNER_TEMP/bin/shellcheck" --version');
  expect(ci).not.toMatch(/(^|\n)[ \t]*shellcheck --version/);
  expect(ci).toContain("6c881ab0698e4e6ea235245f22832860544f17ba386442fe7e9d629f8cbedf87");
  expect(ci).toContain("bbd2f14826328eee7679da7221f2bc3afb011f6a928b848c80c321f6046ddf81");
  expect(ci).toContain("releases/download/v0.10.0/");
  // `--proto` covers the first request only; without `--proto-redir` a redirect
  // could lead to plain HTTP.
  expect(ci).toContain("--proto '=https' --proto-redir '=https' --tlsv1.2");
  expect(ci).toContain("sha256sum -c -");
  expect(ci).toContain("shasum -a 256 -c -");
  expect(ci).not.toContain("apt-get");
  expect(ci).not.toContain("brew install");
  expect(ci).not.toContain("shellcheck=0.10.0-2");
  // The step history keys on the name, and each step prints its wall time.
  expect(ci).toContain("- name: Install dependencies");
  expect(ci).toContain("- name: Check (typecheck, test, audit, shell lint)");
  expect(ci).toContain("- name: Validate (Bun lint)");
  expect(ci).toContain("gate-step: install dependencies");
  expect(ci).toContain("gate-step: make check");
  expect(ci).toContain("gate-step: make validate");
  // Every step has a name, and the download prints its time from an EXIT trap,
  // so also when it fails.
  expect(ci).toContain("- name: Checkout");
  expect(ci).toContain("- name: Set up Bun");
  expect(ci).toContain("- name: Restore Bun install cache");
  expect(ci).toContain("- name: Upload SBOM artifact");
  expect(ci).toContain("trap 'echo \"gate-step: install shellcheck");
  // `run:` steps execute under `bash -e`: after a bare `make check; _rc=$?` the
  // time would be missing exactly when a gate fails.
  expect(ci).toContain("make install || _rc=$?");
  expect(ci).toContain("make check || _rc=$?");
  expect(ci).toContain("make validate || _rc=$?");
  expect(ci).not.toContain("; _rc=$?; echo");
  // The locale, time zone and epoch of the local gate, so a runner image cannot
  // break the reproducibility suites.
  expect(ci).toContain("LC_ALL: C");
  expect(ci).toContain("TZ: UTC");
  expect(ci).toContain('SOURCE_DATE_EPOCH: "0"');
  expect(ci).toContain("- name: SBOM (CycloneDX inventory from the frozen lockfile)");
  expect(ci).toContain("make sbom || _rc=$?");
  // The SBOM is uploaded per leg and outlives the runner. The generator and the
  // upload both run after a failed gate, but not in a cancelled run: with the
  // generator skipped, the upload failed on the missing file and hid the gate's
  // own failure.
  expect(ci).toContain("gate-step: verify bun");
  expect(ci).toContain("_rc=1; }; echo \"gate-step: verify bun");
  expect(ci).toMatch(/- name: SBOM \(CycloneDX inventory from the frozen lockfile\)\n\s+if: \$\{\{ !cancelled\(\) \}\}/);
  expect(ci).toMatch(/- name: Upload SBOM artifact\n\s+uses: actions\/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7\.0\.2\n\s+if: \$\{\{ !cancelled\(\) \}\}/);
  expect(ci).toContain("actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2");
  expect(ci).toContain("if: $" + "{{ !cancelled() }}");
  expect(ci).toContain("sbom-$" + "{{ matrix.os }}");
  expect(ci).toContain("if-no-files-found: error");
  // A re-run uploads the same name again, and v4 artifacts are immutable.
  expect(ci).toContain("overwrite: true");
});

// A test that returns early must say so on stderr, and a missing prerequisite
// (python3, sh, curl, openssl) must fail with its name.
test("a skipped test says so, and a missing prerequisite fails with its name", () => {
  const named = [
    ["tests/desktop.test.ts", "SKIP desktop python3-fallback: no /proc"],
    ["tests/desktop.test.ts", "test prerequisite missing from PATH:"],
    ["tests/probes.test.ts", "test prerequisite missing from PATH:"],
    ["tests/metrics.test.ts", "test prerequisite missing from PATH: curl"],
    ["tests/metrics.test.ts", "test prerequisite missing from PATH: sh"],
    ["tests/release.test.ts", '"--name-status", "--no-renames"'],
    ["tests/nomad.test.ts", "test prerequisite missing from PATH: openssl"],
    ["tests/cli.test.ts", "test prerequisite missing from PATH: python3"],
    ["tests/metrics.test.ts", "posix scrape loop ran over no shell"],
    ["tests/stats.test.ts", "SKIP collector live-/proc: no /proc"],
    ["tests/stats.test.ts", "test prerequisite missing from PATH: sh"],
    ["tests/spawn.test.ts", "SKIP collectOutput grandchild: neither setsid nor perl"],
    ["tests/profiles.test.ts", "SKIP listProfiles EACCES: running as root"],
    ["tests/release.test.ts", "SKIP changelog-touch guard:"],
    ["tests/release.test.ts", "SKIP version-tag guard:"],
    ["tests/release.test.ts", "SKIP tagged-HEAD Unreleased guard:"],
    ["tests/release.test.ts", "SKIP tagged-HEAD version guard:"],
    ["tests/stats.test.ts", "SKIP collector live-/proc under"],
    ["tests/metrics.test.ts", "SKIP scrape under"],
    ["tests/browser/run.py", "SKIP full-graphics connections scenario:"],
    ["tests/desktop.test.ts", "SKIP desktop python3-fallback: host already runs a VNC server"],
    ["tests/profiles.test.ts", "SKIP saveProfile unreadable-prior: running as root"],
    ["tests/stats.test.ts", "SKIP collector live-/proc: none of bash/zsh/sh on PATH"],
    ["Makefile", "SKIP shell lint: shellcheck not on PATH"],
    ["package.json", "SKIP shell lint: shellcheck not on PATH"],
    ["tests/fixtures/fuzz-harness.ts", "FUZZ_ITERS must be a positive integer"],
  ] as const;
  for (const [file, needle] of named) expect(read(file), `${file} names its skip/prerequisite`).toContain(needle);
  // fuzzEnv accepts FUZZ_ITERS=0, which runs no loop and passes every test of
  // the file.
  for (const name of readdirSync(join(root, "tests")).filter((n) => /^fuzz-.*\.test\.ts$/.test(n))) {
    const text = readFileSync(join(root, "tests", name), "utf8");
    expect(text, `${name} draws ITERS through fuzzIters`).toContain("fuzzIters(");
    expect(text, `${name} never draws ITERS through fuzzEnv`).not.toContain('fuzzEnv("FUZZ_ITERS"');
  }
  // An expect that runs only when a nullable logQuery is set passes without a check when it is null;
  // `defined(logQuery(…))` fails. The patterns are concatenated so that this file does not match itself.
  for (const guard of ["q", "bg", "req" + "Only"]) {
    const needle = `if (${guard}) expect(`;
    for (const name of readdirSync(join(root, "tests")).filter((n) => n.endsWith(".test.ts"))) {
      const text = readFileSync(join(root, "tests", name), "utf8");
      expect(text, `${name} never guards an expect behind a nullable logQuery (${guard})`).not.toContain(needle);
    }
  }
});

test("browser harness refuses a typoed TEST_FULL_GRAPHICS and demo-sortie refuses numbers that would wrap", () => {
  const browser = read("tests/browser/run.py");
  expect(browser).toContain("TEST_FULL_GRAPHICS={os.environ.get('TEST_FULL_GRAPHICS')!r} is not 1");
  expect(browser).toContain("chromium = os.environ.get(\"CHROMIUM\") or None");
  const demo = read("scripts/demo-sortie");
  expect(demo).toContain(("$".concat("{#DEMO_SEED} <= 19")));
  expect(demo).toContain("#now} <= 12");
  expect(demo).toContain("#size} <= 4");
});

test("fuzzIters refuses FUZZ_ITERS=0 instead of passing every fuzz test vacuously", async () => {
  const { fuzzEnv, fuzzIters } = await import("./fixtures/fuzz-harness.ts");
  const saved = process.env.FUZZ_ITERS;
  const savedSeed = process.env.FUZZ_SEED;
  try {
    process.env.FUZZ_ITERS = "0";
    expect(() => fuzzIters(600), "zero iterations name the variable").toThrow("FUZZ_ITERS must be a positive integer");
    expect(fuzzEnv("FUZZ_ITERS", 600), "the raw parser still reports 0; only the iteration wrapper refuses it").toBe(0);
    process.env.FUZZ_ITERS = "5";
    expect(fuzzIters(600)).toBe(5);
    delete process.env.FUZZ_ITERS;
    expect(fuzzIters(600), "unset falls back").toBe(600);
    process.env.FUZZ_SEED = "0";
    expect(fuzzEnv("FUZZ_SEED", 0x5eed), "seed 0 stays a legitimate seed").toBe(0);
  } finally {
    if (saved === undefined) delete process.env.FUZZ_ITERS;
    else process.env.FUZZ_ITERS = saved;
    if (savedSeed === undefined) delete process.env.FUZZ_SEED;
    else process.env.FUZZ_SEED = savedSeed;
  }
});

// An action tag can move upstream without a commit here, so every `uses:` names
// a full commit SHA with the version beside it.
test("CI pins every action to a full commit SHA", () => {
  const ci = read(".github/workflows/ci.yml");
  const uses = [...ci.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1] ?? "");
  expect(uses.length).toBeGreaterThan(0);
  for (const u of uses) {
    expect(u, u).toMatch(/^[^@\s]+@[0-9a-f]{40}$/);
  }
  expect(ci).not.toMatch(/uses:\s*\S+@v\d+\b/);
  // The actions this workflow uses, at the versions the comments name.
  expect(ci).toContain("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1");
  expect(ci).toContain("oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0");
  // setup-bun would follow a `latest` or `canary` in .bun-version; this step
  // refuses all but the exact pin.
  expect(ci).toContain("test \"$(bun --version)\" = \"$(cat .bun-version)\"");
  expect(ci).toContain("- name: Verify pinned Bun version");
  expect(read(".bun-version").trim()).toMatch(/^\d+\.\d+\.\d+$/);
  expect(ci).toContain("actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0");
  expect(ci).toContain("actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0");
  expect(ci).toContain("actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2");
});

// Every Bun env file is ignored except the one template that is committed. An
// exemption for .env.example, which does not exist here, would let one with
// real values be committed.
test(".gitignore covers .env variants and exempts the committed config template", () => {
  const ignore = read(".gitignore");
  expect(ignore).toContain(".env*");
  expect(ignore).toContain("!config.example");
  expect(ignore).not.toContain(".env.example");
  // An ignored name must be the known output of a tool, as `sbom.cdx.json` is.
  // `rejected.` and `n` were empty files made by accident; ignoring them would
  // hide the next one.
  expect(ignore).not.toContain("rejected.");
  expect(ignore).not.toMatch(/^n$/m);
  // Redirected server stderr holds the sign-in link. git answers here, because
  // a pattern can match nothing: `_.log` under a `# logs` heading matched no
  // log file.
  for (const name of ["server.log", "report.20261223.120000.1234.0.json"]) {
    expect(spawnSync("git", ["check-ignore", "-q", name], { cwd: root, timeout: 60_000 }).status, `${name} ignored`).toBe(0);
  }
  expect(read("config.example")).toContain("SORTIE_MANAGER_PORT=");
});

// Operators copy these lines, so every value must load as it stands
// (placeholders for paths aside) and equal the default in the code.
test("config.example matches the documented defaults and loads", async () => {
  const template = read("config.example");
  const env: Record<string, string> = {};
  for (const line of template.split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) env[defined(m[1])] = defined(m[2]);
  }
  const { loadConfig } = await import("../src/config.ts");
  const cfg = loadConfig(env);
  expect(cfg.port).toBe(7777);
  expect(cfg.sortie).toBe("sortie");
  expect(cfg.intervalS).toBe(2);
  // The profiles folder stays commented out: copied as it is, the placeholder
  // would create and use a path under another user's home.
  expect(template).not.toMatch(/^SORTIE_MANAGER_PROFILES_DIR=/m);
  expect(cfg.profilesDir).toBe(join(homedir(), ".config", "sortie-manager", "profiles"));
  // The full set of keys loadConfig accepts, the optional ones too, so a key
  // cannot be added or dropped on one side only.
  for (const key of [
    "SORTIE_MANAGER_PORT=", "SORTIE_MANAGER_SORTIE=", "SORTIE_MANAGER_INTERVAL=",
    "SORTIE_MANAGER_PROFILES_DIR=", "#XDG_CONFIG_HOME=",
    "SORTIE_MANAGER_NOMAD=", "SORTIE_MANAGER_OTLP_TOKEN=", "SORTIE_MANAGER_HISTORY=",
    "SORTIE_MANAGER_HISTORY_WATCH=", "SORTIE_MANAGER_ALERT_ROUTES=",
    "SORTIE_MANAGER_MAX_MACHINES=", "SORTIE_MANAGER_MAX_TTL_SECONDS=",
  ]) expect(template, `config.example names ${key}`).toContain(key);
  // An active XDG_CONFIG_HOME beside an active PROFILES_DIR is ignored: an
  // operator who edits only the XDG path would keep the old profiles folder.
  expect(template).not.toMatch(/^XDG_CONFIG_HOME=/m);
  // Startup aborts on a retired key, so none may stay in the template.
  const named = new Set([...template.matchAll(/SORTIE_MANAGER_[A-Z_]+/g)].map((m) => m[0]));
  expect([...named].sort()).toEqual([
    "SORTIE_MANAGER_ALERT_ROUTES", "SORTIE_MANAGER_HISTORY", "SORTIE_MANAGER_HISTORY_WATCH",
    "SORTIE_MANAGER_INTERVAL", "SORTIE_MANAGER_MAX_MACHINES", "SORTIE_MANAGER_MAX_TTL_SECONDS",
    "SORTIE_MANAGER_NOMAD", "SORTIE_MANAGER_OTLP_TOKEN", "SORTIE_MANAGER_PORT",
    "SORTIE_MANAGER_PROFILES_DIR", "SORTIE_MANAGER_SORTIE",
  ]);
});

// Without a documented way to make the OTLP token it would be typed from
// memory, short and reused. The template must not hold a value that looks real.
test("the docs say how to make and rotate the OTLP token, and the template holds only a placeholder", () => {
  const agents = read("docs/agents.md");
  expect(agents).toContain("SORTIE_MANAGER_OTLP_TOKEN");
  expect(agents).toContain("openssl rand -base64 32");
  expect(agents).toMatch(/restart/i);
  const template = read("config.example");
  expect(template).toContain("openssl rand -base64 32");
  expect(template).toContain("SORTIE_MANAGER_OTLP_TOKEN=<43-to-128-base64url-characters>");
});

// Bun's chunk hash depends on the path of the checkout, so buildPage renames
// every chunk to a hash of its content. The page is built through the real
// server from two directories under different locales, time zones, timestamps
// and envs, and once more from a copy of the checkout under a path of another
// length, because an absolute path in the bundle does not show when only the
// cwd changes. HTML, assets and compressed bodies must be identical.
test("page build is reproducible across cwd, locale, timezone and timestamp base", () => {
  // Runs in a child: starts a server on a free port, fetches the document and
  // every chunk it refers to, and prints them in base64. The schema is the fake
  // sortie's, written out so that the child need not spawn it.
  const child = `
    const { startServer } = await import(${JSON.stringify(join(root, "src/server.ts"))});
    const { parseSchema } = await import(${JSON.stringify(join(root, "src/sortie.ts"))});
    const schema = parseSchema({ version: "9.9.9", commands: [
      { name: "run", args: [{ name: "--backend", enum: ["grok", "ssh"] }] },
      { name: "doctor", args: [{ name: "--profile", enum: ["gauntlet", "shell"] }] },
    ]});
    // The Host allow-list is built from cfg.port: probe for a free port, stop, and
    // bind that one (as tests/server.test.ts does).
    const probe = startServer({ port: 0, sortie: "sortie", intervalS: 2, profilesDir: ${JSON.stringify(join(root, ".scratch", "repro-profiles"))} }, schema, "tok");
    const p = probe.port;
    await probe.stop(true);
    const srv = startServer({ port: p, sortie: "sortie", intervalS: 2, profilesDir: ${JSON.stringify(join(root, ".scratch", "repro-profiles"))} }, schema, "tok");
    const h = { cookie: "sortie_manager=tok" };
    const html = await (await fetch("http://127.0.0.1:" + p + "/", { headers: { ...h, "accept-encoding": "identity" } })).text();
    const refs = [...new Set([...html.matchAll(/\\/(chunk-[A-Za-z0-9_-]+\\.(?:js|css))/g)].map((m) => m[1]))].sort();
    // curl, because Bun's fetch decompresses and a time in the gzip header
    // would not show. An async spawn, because the server runs in this process
    // and could not answer during a spawnSync.
    const { spawn: sp } = await import("node:child_process");
    const wire = (r: string, enc: string): Promise<string> => new Promise((resolve, reject) => {
      const c = sp("curl", ["-sS", "-H", "Cookie: sortie_manager=tok", "-H", "Accept-Encoding: " + enc, "-D", "-", "http://127.0.0.1:" + p + "/" + r]);
      const chunks: Buffer[] = [];
      const errs: string[] = [];
      c.stdout.on("data", (d: Buffer) => chunks.push(d));
      c.stderr.on("data", (d: Buffer) => errs.push(d.toString()));
      c.on("error", reject);
      c.on("close", (code: number | null) => {
        if (code !== 0) return reject(new Error("curl wire fetch failed: " + errs.join("").slice(0, 500)));
        const all = Buffer.concat(chunks);
        const at = all.indexOf("\\r\\n\\r\\n");
        const head = all.subarray(0, Math.max(at, 0)).toString();
        const ce = head.match(/content-encoding: ([^\\r]+)/i)?.[1] ?? "";
        resolve(ce + "|" + all.subarray(at + 4).toString("base64"));
      });
    });
    const assets: Record<string, Record<string, string>> = {};
    for (const r of refs) {
      assets[r] = {};
      for (const enc of ["gzip", "zstd", "br", "identity"]) assets[r][enc] = await wire(r, enc);
    }
    srv.stop(true);
    console.log(JSON.stringify({ html, assets }));
  `;
  const build = (cwd: string, extraEnv: Record<string, string>) => {
    const res = spawnSync(process.execPath, ["-e", child], { cwd, env: { ...process.env, ...extraEnv }, encoding: "utf8", timeout: 120_000, maxBuffer: 1 << 26 });
    expect(res.status, res.stderr.slice(0, 2000)).toBe(0);
    return JSON.parse(res.stdout.trim().split("\n").pop() ?? "{}") as { html: string; assets: Record<string, Record<string, string>> };
  };
  const pinned = build(root, { LC_ALL: "C", TZ: "UTC", SOURCE_DATE_EPOCH: "0", NODE_ENV: "test", BUN_ENV: "test" });
  const hostile = build(tmpdir(), { LC_ALL: "en_US.UTF-8", TZ: "Pacific/Kiritimati", SOURCE_DATE_EPOCH: "999999999", NODE_ENV: "production", BUN_ENV: "production" });
  expect(Object.keys(pinned.assets).length).toBeGreaterThan(0);
  expect(hostile.html).toBe(pinned.html);
  expect(hostile.assets).toEqual(pinned.assets);
  // Identity bodies alone would pass the comparison: each encoding must be
  // served and be shorter, and the gzip header must hold no time (bytes 4 to
  // 7).
  for (const [name, byEnc] of Object.entries(pinned.assets)) {
    const identity = Buffer.from(defined(byEnc.identity).split("|")[1] ?? "", "base64");
    // Up to COMPRESS_MIN_BYTES (1024, src/assets.ts) every encoding gets the
    // identity body.
    if (identity.length > 1024) {
      for (const enc of ["gzip", "zstd", "br"]) {
        const [ce, b64] = (byEnc[enc] ?? "").split("|");
        expect(ce, `${name} ${enc}`).toBe(enc);
        const body = Buffer.from(b64 ?? "", "base64");
        expect(body.length, `${name} ${enc}`).toBeLessThan(identity.length);
        if (enc === "gzip") expect([...body.subarray(4, 8)], `${name} gzip mtime`).toEqual([0, 0, 0, 0]);
      }
    } else {
      for (const enc of ["gzip", "zstd", "br"]) expect(defined(byEnc[enc]).split("|")[0], `${name} ${enc}`).toBe("");
    }
    expect(defined(byEnc.identity).split("|")[0]).toBe("");
  }
  // The same src/ and web/ under a path of another length, with node_modules
  // linked, as in a second clone. The cwd alone does not vary the entry points
  // relative to `import.meta.dir`, where Bun embeds the path.
  const alt = mkdtempSync(join(tmpdir(), "sortie-manager-alt-checkout-"));
  try {
    cpSync(join(root, "codepoint.ts"), join(alt, "codepoint.ts"));
    cpSync(join(root, "defined.ts"), join(alt, "defined.ts"));
    cpSync(join(root, "instant.ts"), join(alt, "instant.ts"));
    cpSync(join(root, "invisible.ts"), join(alt, "invisible.ts"));
    cpSync(join(root, "grapheme.ts"), join(alt, "grapheme.ts"));
    cpSync(join(root, "launchlimits.ts"), join(alt, "launchlimits.ts"));
    cpSync(join(root, "pct.ts"), join(alt, "pct.ts"));
    cpSync(join(root, "trend.ts"), join(alt, "trend.ts"));
    cpSync(join(root, "machinestate.ts"), join(alt, "machinestate.ts"));
    cpSync(join(root, "duration.ts"), join(alt, "duration.ts"));
    cpSync(join(root, "src"), join(alt, "src"), { recursive: true });
    cpSync(join(root, "web"), join(alt, "web"), { recursive: true });
    symlinkSync(join(root, "node_modules"), join(alt, "node_modules"), "dir");
    const altChild = `const { buildPage } = await import(${JSON.stringify(join(alt, "src/page.ts"))}); const b = await buildPage(); const out = { html: b.html, assets: {}, fonts: {} }; for (const [n, v] of b.assets) out.assets[n] = Buffer.from(v).toString("base64"); for (const [n, v] of b.fonts) out.fonts[n] = Buffer.from(v).toString("base64"); console.log(JSON.stringify(out));`;
    const res = spawnSync(process.execPath, ["-e", altChild], {
      cwd: alt,
      env: { ...process.env, LC_ALL: "en_US.UTF-8", TZ: "Pacific/Kiritimati", SOURCE_DATE_EPOCH: "999999999", NODE_ENV: "production", BUN_ENV: "production" },
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 1 << 26,
    });
    expect(res.status, res.stderr.slice(0, 2000)).toBe(0);
    const altBuilt = JSON.parse(res.stdout.trim().split("\n").pop() ?? "{}") as { html: string; assets: Record<string, string>; fonts: Record<string, string> };
    // buildPage writes `./chunk-…`, and the server makes the references
    // absolute (pageHtml in src/server.ts). Do the same before comparing.
    const altServed = altBuilt.html
      .replaceAll('href="./chunk-', 'href="/chunk-')
      .replaceAll('src="./chunk-', 'src="/chunk-')
      .replaceAll('href="./fonts/', 'href="/fonts/')
      .replaceAll('href="./b612-', 'href="/b612-');
    const entryChunk = /src="\/(chunk-[A-Za-z0-9_-]+\.js)"/.exec(altServed)?.[1];
    // Repeat what pageHtml inserts: the entry at high priority, and beside it at low
    // priority the lazy chunks of the first screen, each found by a string in its
    // bytes. The insights chunk ("Needs attention") brings its static imports along,
    // transitively.
    let hints = "";
    if (entryChunk) {
      const textOf = (name: string): string => {
        const b64 = altBuilt.assets[name];
        return b64 ? Buffer.from(b64, "base64").toString("utf8") : "";
      };
      const entryText = textOf(entryChunk);
      const lazyTexts = new Map<string, string>();
      for (const lazy of new Set([...entryText.matchAll(/import\("\.\/(chunk-[A-Za-z0-9_-]+\.js)"\)/g)].map((m) => defined(m[1])))) {
        if (altBuilt.assets[lazy]) lazyTexts.set(lazy, textOf(lazy));
      }
      const preloadLow = (name: string): string => `<link rel="modulepreload" href="/${name}" fetchpriority="low">`;
      // Codepoint order as in src/server.ts, not the order in which Bun.build
      // finds the chunks.
      const hintNames: string[] = [];
      const hint = (name: string): void => { hintNames.push(name); };
      for (const [lazy, text] of lazyTexts) if (text.includes("#map-view")) hint(lazy);
      for (const [lazy, text] of lazyTexts) if (text.includes("TelemetryHistory") && text.includes("mountTelemetry")) hint(lazy);
      for (const [lazy, text] of lazyTexts) if (text.includes("wall-screen")) hint(lazy);
      for (const [lazy, text] of lazyTexts) if (text.includes('"Canvas 2D"') && text.includes("PotatoTopology")) hint(lazy);
      for (const [lazy, text] of lazyTexts) {
        if (!text.includes("Needs attention")) continue;
        hint(lazy);
        const seen = new Set<string>([entryChunk, ...hintNames]);
        const queue = [lazy];
        while (queue.length) {
          const cur = defined(queue.shift());
          const curText = cur === lazy ? text : lazyTexts.get(cur) ?? textOf(cur);
          for (const dep of new Set([...curText.matchAll(/(?:from|import)"\.\/(chunk-[A-Za-z0-9_-]+\.js)"/g)].map((m) => defined(m[1])))) {
            if (seen.has(dep) || !altBuilt.assets[dep]) continue;
            seen.add(dep);
            hint(dep);
            queue.push(dep);
          }
        }
        break;
      }
      hints = [...new Set(hintNames)].sort(codepoint).map(preloadLow).join("");
    }
    const altNormalized = entryChunk
      ? altServed.replace(/<script type="module"[^>]*>/, `<link rel="modulepreload" href="/${entryChunk}" fetchpriority="high">${hints}$&`)
      : altServed;
    expect(altNormalized).toBe(pinned.html);
    // pinned.assets holds only the chunks the document refers to; buildPage
    // also returns those loaded later.
    for (const name of Object.keys(pinned.assets)) {
      const identity = Buffer.from(defined(defined(pinned.assets[name]).identity).split("|")[1] ?? "", "base64");
      expect(altBuilt.assets[name], `alt-checkout ${name}`).toBe(identity.toString("base64"));
    }
    for (const name of Object.keys(altBuilt.assets)) expect(name, `alt chunk ${name}`).toMatch(/^chunk-[0-9a-f]{8}\.(js|css)$/);
    // Decode before the scan: a path never matches in base64. Latin-1 keeps
    // every byte of a font.
    for (const [name, b64] of Object.entries(altBuilt.assets)) {
      const text = Buffer.from(b64, "base64").toString("latin1");
      expect(text, `alt asset ${name}`).not.toContain(alt);
      expect(text, `alt asset ${name}`).not.toContain(root);
    }
    for (const [name, b64] of Object.entries(altBuilt.fonts)) {
      const text = Buffer.from(b64, "base64").toString("latin1");
      expect(text, `alt font ${name}`).not.toContain(alt);
      expect(text, `alt font ${name}`).not.toContain(root);
    }
    expect(altBuilt.html).not.toContain(alt);
    expect(altBuilt.html).not.toContain(root);
  } finally {
    rmSync(alt, { recursive: true, force: true });
  }
}, 60_000);

// Every strict flag the tree passes is pinned on its own, so that dropping `strict`
// cannot open its parts, together with useDefineForClassFields, isolatedDeclarations
// with declaration, and noErrorTruncation. Not pinned:
// noPropertyAccessFromIndexSignature (463 errors, mostly env and fixture reads through
// an index signature), checkJs and allowJs (TS5053: allowJs cannot be combined with
// isolatedDeclarations) and flags that only affect emit (declarationMap, emitBOM,
// preserveConstEnums). skipLibCheck stays false: the tree passes the full check.
test("tsconfig holds the strict flags the tree passes", () => {
  const tsconfig = JSON.parse(read("tsconfig.json")) as { compilerOptions?: Record<string, unknown> };
  const opts = tsconfig.compilerOptions ?? {};
  for (const name of [
    "strict",
    "noImplicitAny",
    "noImplicitThis",
    "strictBindCallApply",
    "strictFunctionTypes",
    "strictNullChecks",
    "strictPropertyInitialization",
    "stableTypeOrdering",
    "noUncheckedIndexedAccess",
    "exactOptionalPropertyTypes",
    "noImplicitReturns",
    "alwaysStrict",
    "useUnknownInCatchVariables",
    "isolatedDeclarations",
    "declaration",
    "noErrorTruncation",
    "noFallthroughCasesInSwitch",
    "noImplicitOverride",
    "noUnusedLocals",
    "noUnusedParameters",
    "strictBuiltinIteratorReturn",
    "useDefineForClassFields",
    "noUncheckedSideEffectImports",
    "forceConsistentCasingInFileNames",
    "verbatimModuleSyntax",
    "isolatedModules",
    "erasableSyntaxOnly",
  ]) {
    expect(opts[name], `compilerOptions.${name}`).toBe(true);
  }
  expect(opts.allowUnreachableCode, "compilerOptions.allowUnreachableCode").toBe(false);
  expect(opts.allowUnusedLabels, "compilerOptions.allowUnusedLabels").toBe(false);
  expect(opts.skipLibCheck, "compilerOptions.skipLibCheck").toBe(false);
  expect(opts.noPropertyAccessFromIndexSignature).not.toBe(true);
  // scripts/ is shipped too (`make sbom`), so it is checked under the same
  // flags.
  expect((tsconfig as { include?: unknown }).include, "tsconfig include covers scripts").toEqual(["src", "web", "tests", "scripts"]);
});

test("git attributes pin LF everywhere", () => { const g = read(".git" + "attributes"); expect(g).toContain("text=auto eol=lf"); });

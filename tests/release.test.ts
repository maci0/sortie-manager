import { codepoint } from "../codepoint.ts";
import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

// The release contract: one version, stated identically everywhere a consumer
// or operator reads it, and a changelog heading matching it. package.json is
// the source; SECURITY.md, the threat model, and CHANGELOG.md repeat it in
// prose and drifted once already (0.3.0 shipped with no changelog at all).
test("version declarations agree: package.json, SECURITY, threat model, changelog", () => {
  // Every [Unreleased] scrape in this suite keys on the blank line after
  // the heading; without it the staged-Breaking pins read "" and fail (or,
  // worse, a future loose parse would pass over an empty section).
  expect(read("CHANGELOG.md")).toContain("## [Unreleased]\n\n");
  const pkg = JSON.parse(read("package.json")) as { version: string };
  expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
  const heading = new RegExp(`^## \\[${pkg.version.replaceAll(".", "\\.")}\\] - \\d{4}-\\d{2}-\\d{2}$`, "m");
  expect(read("CHANGELOG.md")).toMatch(heading);
  expect(read("SECURITY.md")).toContain(`running version (${pkg.version})`);
  expect(read("docs/THREAT_MODEL.md")).toContain(`against the code at release ${pkg.version}`);
});

test("bun pins agree: packageManager, engines, .bun-version and .tool-versions", () => {
  const pkg = JSON.parse(read("package.json")) as { packageManager?: string; engines?: { bun?: string } };
  const pinned = pkg.packageManager?.replace(/^bun@/, "") ?? "";
  expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
  expect(pkg.engines?.bun).toBe(pinned);
  expect(read(".bun-version").trim()).toBe(pinned);
  expect(read(".tool-versions")).toContain(`bun ${pinned}`);
});

test("the docs that restate the version name the single source", () => {
  expect(read("CHANGELOG.md")).toContain("a test fails when they drift");
});

// Wire breaks staged in [Unreleased] must be labelled Breaking with
// before/after (the CHANGELOG header promises it), and the threat
// model's entry-point table must not re-publish a removed field as
// served. The staged break: spawn errors collapse to the bare
// `cannot run sortie` and /api/meta drops `profilesDir` (edbf006),
// which the prose entry alone hid from a consumer matching on the
// message text or the meta field.
test("staged wire breaks are labelled Breaking and the threat model stops serving the removed field", () => {
  const md = read("CHANGELOG.md");
  const unreleased = /^## \[Unreleased\]\n\n([\s\S]*?)\n## \[/m.exec(md)?.[1] ?? "";
  expect(unreleased).toContain("### Breaking changes");
  expect(unreleased).toContain("**Breaking:");
  expect(unreleased).toMatch(/cannot run sortie/);
  expect(unreleased).toContain("profilesDir");
  const threat = read("docs/THREAT_MODEL.md");
  expect(threat).not.toContain("**profiles directory path**");
  expect(threat).not.toContain("`/api/meta` reveals\nthe profiles path");
  expect(threat).not.toContain("`GET /api/meta` reveals the profiles directory");
  // Code side: the field really is gone from /api/meta, or the prose lies.
  const metaRoute = read("src/server.ts").match(/if \(m === "GET" && route === "meta"\) \{[^}]*\}/)?.[0] ?? "";
  expect(metaRoute).not.toContain("profilesDir");
});

// Second staged break (same promise): error rows dropped their `stack`
// field and the sortie timeout stopped joining the launch argv. Both
// sat in prose while the header promised every break is labelled
// Breaking; a consumer keying on `stack` or on the timeout text would
// upgrade surprised. Pin the label, the before/after, both security
// docs, and the code side so neither claim can drift back.
test("staged stack-field and timeout-message breaks are labelled Breaking", () => {
  const md = read("CHANGELOG.md");
  const unreleased = /^## \[Unreleased\]\n\n([\s\S]*?)\n## \[/m.exec(md)?.[1] ?? "";
  expect(unreleased).toContain("**Breaking: error log rows no longer carry a `stack` field");
  expect(unreleased).toContain("names only the command");
  expect(unreleased).toContain("parse the command, not the argv");
  for (const doc of [read("SECURITY.md"), read("docs/THREAT_MODEL.md")]) {
    expect(doc).not.toContain("error messages/stacks");
    expect(doc).not.toContain("error message/stack");
    expect(doc).not.toContain("+ error stacks");
    expect(doc).toContain("no `stack` field");
  }
  // Code side: errFields returns no stack, the ring drops one, and the
  // timeout message names only args[0], or the prose lies.
  expect(read("src/log.ts")).toContain("export function errFields(e: unknown): { error: string }");
  expect(read("src/log-search.ts")).toContain('key === "stack"');
  const joined = "sortie $" + "{args.join(";
  expect(read("src/sortie.ts")).toContain("args[0]");
  expect(read("src/sortie.ts")).not.toContain(joined);
});

// Third staged break set (same promise): the history schema pin refuses
// a mismatched file at startup, the Paseo DELETE gained a fleet gate
// (409 where 0.10.0 stopped any named forward), and a failed profile
// preservation copy now refuses a save 0.10.0 reported as success, beside
// a relative SORTIE_MANAGER_NOMAD 0.10.0 loaded. Each sat in prose (Fixed)
// while the header promises every break is labelled Breaking with
// before/after; the pin compat window is pinned on both sides.
test("staged history-pin, Paseo-stop and profile-save breaks are labelled Breaking", () => {
  const md = read("CHANGELOG.md");
  const unreleased = /^## \[Unreleased\]\n\n([\s\S]*?)\n## \[/m.exec(md)?.[1] ?? "";
  expect(unreleased).toContain("history databases are schema-pinned, with a one-release compat window");
  expect(unreleased).toContain("is adopted and restamped on first open");
  expect(unreleased).toContain("now requires a paseo session in the fleet");
  expect(unreleased).toContain("answers 409 before any tunnel lookup");
  expect(unreleased).toContain("preservation copy fails now refuses (400)");
  expect(unreleased).toContain("must be absolute");
  expect(read("src/history.ts")).toContain("PRE_PIN_TABLES");
  expect(read("src/profiles.ts")).toContain("profile overwrite preservation failed, save refused");
});

// Fourth staged break set (same promise): three more consumer-visible
// narrowings sat unlabelled while the header promises every break is
// labelled Breaking with before/after — the OTLP per-minute accepted-span
// budget drops excess spans 0.10.0 admitted (evicting stored ones), a
// Nomad catalog with an unknown top-level key or a group/other-readable
// inline token loaded in 0.10.0 and now refuses at startup, and inexact
// XDG_CONFIG_HOME/HOME spellings (plus invisible-INFESTED config values)
// loaded or silently defaulted in 0.10.0 and now abort startup. Pin the
// labels and the code sides so none can drift back to prose.
test("staged OTLP-minute, Nomad-catalog and inexact-config breaks are labelled Breaking", () => {
  const md = read("CHANGELOG.md");
  const unreleased = /^## \[Unreleased\]\n\n([\s\S]*?)\n## \[/m.exec(md)?.[1] ?? "";
  expect(unreleased).toContain(
    "**Breaking: OTLP ingest past the per-minute accepted-span budget now drops spans instead of evicting stored spans to admit them.** Before: 0.10.0 capped one request's walk but put no bound on accepted spans across requests",
  );
  expect(unreleased).toContain("**Breaking: a Nomad catalog with an unknown top-level key, or an inline");
  expect(unreleased).toContain("**Breaking: inexact `XDG_CONFIG_HOME`/`HOME` spellings with a value now abort startup.** Before: 0.10.0 read only the exact");
  expect(unreleased).toContain("**Breaking: config keys and free-text values carrying invisible/control characters now refuse at startup.** Before: 0.10.0 silently ran on defaults");
  expect(read("src/agent-telemetry.ts")).toContain("MAX_MINUTE_SCOPED_SPANS");
  expect(unreleased).toContain("**Breaking: an inline Nomad `token` that is not a non-empty string free");
  expect(read("src/nomad.ts")).toContain("CATALOG_KEYS");
  // The token-shape side of the same break: a non-string, empty,
  // control-bearing or lone-surrogate inline token refuses like every
  // other malformed catalog field instead of riding the header.
  expect(read("src/nomad.ts")).toContain('cfg.token === ""');
  expect(read("src/config.ts")).toContain("contains control or invisible characters");
});

// [Unreleased] is grouped by impact (Keep a Changelog): everything staged
// must sit under one breaking group — a primary `### Breaking changes` and,
// because the long Fixed block already sits between the two staged groups,
// an explicitly continued second group — never two identically named
// sections a scanning reader would take for one. Pin the corrected
// Nomad/CLI claims too: POST never accepted a read action and the 0.10.0
// server parsed no CLI arguments, so neither may read as a released-version
// break that never happened.
test("Unreleased groups breaks under one continued heading and Nomad/CLI claims match the code", () => {
  const md = read("CHANGELOG.md");
  const unreleased = /^## \[Unreleased\]\n\n([\s\S]*?)\n## \[/m.exec(md)?.[1] ?? "";
  const breakingHeads = [...unreleased.matchAll(/^### Breaking changes.*$/gm)].map((m) => m[0]);
  expect(breakingHeads).toEqual(["### Breaking changes", "### Breaking changes (continued)"]);
  expect(unreleased).not.toContain("allocs`/`logs` answered 202");
  expect(unreleased).not.toContain("answered help/version exit 0 ignoring trailing arguments");
  expect(unreleased).toContain("POST /api/nomad` never accepted a read action");
  expect(unreleased).toContain("parsed no CLI arguments");
  // Code side: POST still accepts only run/stop, reads stay GET-only, and the
  // log branch answers 200 while the write branch alone answers 202.
  const server = read("src/server.ts");
  expect(server).toContain('!(action === "status" && m === "GET"');
  expect(server).toContain("json(done.value, 202)");
  expect(server).toContain("json(result, 200");
});

// Fifth staged break set (same promise): `GET /api/sessions` stopped
// carrying sortie's `deploy_key`, a present non-boolean `keep` and a
// non-string `args`/`providerOpts` item stopped launching (0.10.0 read
// `keep === true` only and folded bad items to ""), and a direct
// `bun scripts/sbom.ts <path>` refuses to clobber (wx) while the
// `make sbom`/`bun run sbom` wrappers keep regenerating by removing the
// fixed output first. Each sat in prose — the SBOM entry even claimed the
// wrappers now exited 1 — so pin labels, before/after and code sides.
test("staged deploy_key, launch-spec and SBOM-regen breaks are labelled Breaking", () => {
  const md = read("CHANGELOG.md");
  const unreleased = /^## \[Unreleased\]\n\n([\s\S]*?)\n## \[/m.exec(md)?.[1] ?? "";
  expect(unreleased).toContain("**Breaking: `GET /api/sessions` no longer carries `deploy_key` per item.**");
  expect(unreleased).toContain("passed each machine's sortie `deploy_key` through untouched");
  expect(unreleased).toContain("**Breaking: a launch spec with a present non-boolean `keep`, or a");
  expect(unreleased).toContain("read only `keep === true`");
  expect(unreleased).toContain("direct `bun scripts/sbom.ts <path>` over an existing file now exits 1");
  expect(unreleased).not.toContain("a second `make sbom` over an existing `sbom.cdx.json` now exits 1");
  expect(read("src/server.ts")).toContain("deploy_key: _drop");
  expect(read("src/launch.ts")).toContain("must be a boolean");
  expect(read("scripts/sbom.ts")).toContain("O_EXCL");
  expect(read("Makefile")).toContain("rm -f sbom.cdx.json");
  const sbomScript = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts.sbom ?? "";
  expect(sbomScript).toContain("rm -f sbom.cdx.json");
});

// Sixth staged break set (same promise): the read/write Origin gate and
// 7-day session bound (c651eeb), separator-variant config refusal
// (94cfd98), OTLP bearer throttle with redacted 400s and a
// case-insensitive fetch stamp (10bf70c), and the zero-byte
// --backup-history refusal (f1ee41f) each sat in prose while the header
// promises every break is labelled Breaking with before/after; 10bf70c
// had no changelog entry at all. Pin the labels, before/after and code
// sides so none can drift back to prose.
test("staged Origin-gate, config-separator, OTLP-throttle and backup breaks are labelled Breaking", () => {
  const md = read("CHANGELOG.md");
  const unreleased = /^## \[Unreleased\]\n\n([\s\S]*?)\n## \[/m.exec(md)?.[1] ?? "";
  expect(unreleased).toContain("**Breaking: cookie routes now refuse a present foreign `Origin`");
  expect(unreleased).toContain("the session cookie expires server-side after 7");
  expect(unreleased).toContain("`GET /metrics` needs");
  expect(unreleased).toContain("**Breaking: separator-variant `SORTIE_MANAGER_*` keys");
  expect(unreleased).toContain("**Breaking: the OTLP ingest bearer throttles like sign-in");
  expect(unreleased).toContain("**Breaking: `--backup-history` refuses a zero-byte history source");
  // Code side: the gate, the fold, the throttle and the backup guard are
  // what the prose claims, or the prose lies.
  const server = read("src/server.ts");
  expect(server).toContain("SESSION_MAX_MS");
  expect(server).toContain("crossSiteFetch");
  expect(server).toContain("OTLP_MAX_FAILURES");
  expect(server).toContain("history backup source is empty");
  expect(read("src/childenv.ts")).toContain("foldedManagerKey");
  expect(read("src/config.ts")).toContain("foldedManagerKey");
  // Security docs carry the throttle and the redacted 400s.
  expect(read("SECURITY.md")).toContain("OTLP_MAX_FAILURES");
  expect(read("docs/THREAT_MODEL.md")).toContain("10bf70c");
});

// Seventh staged break set (same promise): a Nomad catalog carrying a
// lone surrogate anywhere, or a job key case-folding onto
// stop/token/Namespace/Region, now refuses (28e6fbb) where 0.10.0
// validated only the exact fields; and a `sortie schema` whose version
// is blank or whose profile/backend enum holds a whitespace-only member
// now fails parsing (e9de0b5) where 0.10.0 required only string/empty.
// Each sat in prose while the header promises every break is labelled
// Breaking with before/after. Pin labels, before/after and code sides.
test("staged Nomad-surrogate, Nomad job-key and blank-schema breaks are labelled Breaking", () => {
  const md = read("CHANGELOG.md");
  const unreleased = /^## \[Unreleased\]\n\n([\s\S]*?)\n## \[/m.exec(md)?.[1] ?? "";
  expect(unreleased).toContain("**Breaking: a Nomad catalog carrying a lone surrogate anywhere now");
  expect(unreleased).toContain("validated only the exact `Stop`/`Namespace`/`Region` fields");
  expect(unreleased).toContain("**Breaking: a `sortie schema` with a blank `version` or a");
  expect(unreleased).toContain("refused only an empty member");
  const nomad = read("src/nomad.ts");
  expect(nomad).toContain("hasLoneSurrogate");
  expect(nomad).toContain('folded === "stop"');
  expect(read("src/sortie.ts")).toContain('d.version.trim() === ""');
  expect(read("src/sortie.ts")).toContain('v.trim() === ""');
});

// [Unreleased] is grouped by impact (Keep a Changelog): everything staged
// must sit under one breaking group — a primary `### Breaking changes` and,
// because the long Fixed block already sits between the two staged groups,
// an explicitly continued second group — never two identically named
// sections a scanning reader would take for one. Pin the corrected
// Nomad/CLI claims too: POST never accepted a read action and the 0.10.0
// server parsed no CLI arguments, so neither may read as a released-version
// break that never happened.
// and the threat model; both drifted once (naming doctor reports, launch-copy
// results and fromSortie successes unredacted after cleanDoctorReport/
// cleanLaunchResult/redactDeep shipped). Pin the claim to the code paths so a
// future unredacted display path fails here instead of in a prose-only pass.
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
  // Code side: the three paths must stay wired or the prose above lies.
  expect(read("src/server.ts")).toContain("redactDeep(cleanDoctorReport(");
  expect(read("src/server.ts")).toContain("redactDeep(r.data)");
  expect(read("src/copies.ts")).toContain("redactDeep(r.data)");
  expect(read("src/sortie.ts")).toContain("export function cleanLaunchResult");
});

// The heading guard above only proves a matching heading exists somewhere; it
// passes while the version is still "[Unreleased]" with the release cut from
// the manifest alone (0.4.0 shipped exactly that way: manifest and heading
// bumped, tag never cut, breaks parked in [Unreleased]). Require the current
// version to be the newest released heading, so breaks cannot hide above a
// published heading. [Unreleased] may hold staged entries — that is its job —
// but a tagged HEAD must not carry them: the tag asserts the manifest version
// is released, so parked entries under its heading would ship unrecorded in
// that version. The same failure mode as 0.4.0, caught at the tag instead of
// after it.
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
    // HEAD is not tagged (the common case between releases): staged
    // [Unreleased] entries are expected and must ship under the next bump.
  }
  if (!tagged) {
    console.error("SKIP tagged-HEAD Unreleased guard: HEAD is not tagged (staged [Unreleased] entries are expected)");
    return;
  }
  const unreleased = /^## \[Unreleased\]\n\n([\s\S]*?)\n## \[/m.exec(md)?.[1] ?? "";
  expect(unreleased, "[Unreleased] must be empty at a tagged HEAD").not.toContain("###");
});

// Every consumer-visible commit since the last changelog reconciliation
// must carry its own entry: the fixes after 3d51033 shipped src/web
// changes (perf refusal, case-variant config keys, bound-port CSP,
// deny-by-default, killable-pid/launch guards, ZWJ-edge refusals) with no
// entry, so [Unreleased] silently stopped describing the tree. Pin the
// rule, not the prose: walk from HEAD back to the newest commit that
// touched CHANGELOG.md (the stop commit, exempt); every newer commit
// that touches src/ or web/ must also touch CHANGELOG.md. Older history
// was reconciled under [0.4.0] (heading test above). Skip cleanly where
// git or history is unavailable (packed export, shallow clone).
test("every src/web commit since the last changelog touch also touched CHANGELOG.md", () => {
  const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  let log: string;
  try {
    // `--no-renames`: rename detection emits `R100\told\tnew`, so a rename
    // into src/ would read as one tabbed path matching neither prefix nor
    // CHANGELOG.md and pass. Off, a rename is delete + add, both named.
    log = git("log", "--format=%H", "--name-status", "--no-renames", "HEAD");
  } catch {
    console.error("SKIP changelog-touch guard: git log unavailable (packed export or shallow clone); CI pins fetch-depth: 0 so it runs there");
    return;
  }
  if (!log) {
    console.error("SKIP changelog-touch guard: git log is empty (no history reachable from HEAD)");
    return;
  }
  // `%H` lines start a commit; following `<status>\t<path>` lines are its
  // files (path alone kept). (git emits one blank line before each hash,
  // so blocks split on "\n\n" would glue the next hash onto the previous
  // block's file list.)
  const commits: { hash: string; files: string[] }[] = [];
  for (const line of log.split("\n")) {
    if (/^[0-9a-f]{40}$/.test(line)) {
      commits.push({ hash: line, files: [] });
    } else if (line && commits.length) {
      defined(commits[commits.length - 1]).files.push(line.split("\t").pop() ?? line);
    }
  }
  // Stop at (including) the newest commit that touched CHANGELOG.md.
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

// Tags are the release record consumers fetch (`git tag`, release pages): a
// tag with no matching heading is a release with no notes (0.2.0 and 0.3.0
// shipped with no changelog at all). The reverse — a v<version> tag
// for the current manifest version — is cut at release time, after the bump
// commit, so it cannot be asserted on every commit; assert it only when HEAD
// itself is tagged, where any mismatch is a real release error. Skip cleanly
// where git or tags are unavailable (packed export, shallow clone).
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
  // HEAD is not tagged: the release tag lands after the bump commit, so
  // there is nothing to compare yet (the heading guard above is the
  // pre-tag check). Only the describe probe may fail into the skip: running
  // the expect inside the try would swallow a real version mismatch at a
  // tagged HEAD as "not tagged" and pass.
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

// Supply-chain pin: every direct dependency is an exact version (no range, tag
// or URL that could silently move) and every lockfile entry carries a sha512
// integrity hash, so `bun install --frozen-lockfile` cannot resolve anything
// the manifest did not name exactly. Transitives are locked the same way.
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
  // Every package entry carries an integrity hash; a new entry without one fails here.
  const entries = [...lock.matchAll(/"[^"]+": \[[^\]]+\]/g)].map((m) => m[0]);
  expect(entries.length).toBeGreaterThan(0);
  for (const entry of entries) {
    expect(entry, entry.slice(0, 80)).toContain('"sha512-');
  }
  expect(lock).not.toMatch(/"(?:registry|resolved)":\s*"https?:\/\//);
});

// The 0.4.0 changelog once claimed `@types/three` was removed (three ships
// no types of its own, so tsc needs it) and the fontsource packages had
// moved to devDependencies (the page is built at request time by the running
// server, so a production-only install must resolve them). Pin the manifest
// and the prose to the same truth so the entry cannot drift again silently.
// `@types/three` declares runtime dependencies (rapier3d-compat, tween.js,
// fflate, meshoptimizer) that no project code imports: three ships no types,
// so tsc needs the declarations, but nothing at runtime or typecheck time
// loads those packages. `overrides` aliases each to the types-only
// `@types/stats.js` already locked via `@types/three`, so a fresh
// `bun install --frozen-lockfile` downloads declaration files only: no
// 7.5 MB physics engine and no `prepare` script from tween.js. Dropping
// the override (or a `@types/three` bump whose new runtime deps are not
// aliased) must fail here, not silently restore the bloat.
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

// Every transitive range in the locked tree is overridden to an exact
// version, so a lockfile regeneration cannot float a type-only package
// (`*`/`>=`/`~` upstream) to an unreviewed release. Direct deps are
// exact-pinned above; these overrides close the remaining ranges
// (@types/three's stats/webxr types, bun-types' node/undici types,
// @types/node's undici types) at the versions already in bun.lock. The
// lockfile packages[*].dependencies still echoes the upstream ranges;
// the overrides block plus the sha512 integrity hashes pin resolution.
// Dropping an override must fail here instead of reopening the float.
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
    const base = name.startsWith("@biomejs/cli-") ? "@biomejs/biome" : name.startsWith("@typescript/typescript-") ? "typescript" : aliased.includes(name) ? "@types/stats.js" : name;
    expect(notice, `${name} in NOTICE`).toContain(base);
  }
  expect(notice).toContain("playwright 1.61.0");
  // NOTICE must not claim Dependabot covers the hand-bumped pins: the
  // PEP 723 pin lives outside bun.lock and no `pip`/`uv` entry exists
  // (pinned below), so naming it as Dependabot-covered overstates the
  // bump automation a consumer relies on.
  expect(notice).not.toContain("proposes bumps for bun, the\n  PEP 723 Playwright pin");
  expect(notice).toContain("PEP 723 Playwright pin and the");
  expect(notice).toContain("bumped by hand");
});

// What is installed must be what the lockfile names: a package present in
// node_modules but absent from bun.lock carries no sha512 integrity record,
// no SBOM component, no NOTICE entry and no Dependabot bump — it ships
// (and is scanned by nobody) while the manifest claims an exact-pinned
// tree. A frozen install produces exactly the locked set (`bun install
// --frozen-lockfile` in a scratch copy resolved all 18 top-level packages
// and no `@webgpu/types`), so an undeclared extra is local drift, not a
// needed transitive: `@types/three` carries no `webgpu` type-ref (only
// `webxr`) and tsc passes with it removed. Lock entries for other
// platforms (`@biomejs/cli-*`, `@typescript/typescript-*`) legitimately
// stay uninstalled, so the check is installed ⊆ locked, never equality.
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
});

// A checkout redistributes the B612 woff2 bytes (web/fonts/) without
// node_modules, so the OFL grant must travel with them: the two
// checked-in texts are byte-identical to the pinned packages'
// LICENSE files, or a fontsource bump that changes the grant text
// ships fonts whose license no consumer in the tree can read.
test("font license texts travel with the redistributed font copies", () => {
  const same = (a: string, b: string) => readFileSync(join(root, a)).equals(readFileSync(join(root, b)));
  expect(same("web/fonts/OFL-B612.txt", "node_modules/@fontsource/b612/LICENSE")).toBe(true);
  expect(same("web/fonts/OFL-B612-Mono.txt", "node_modules/@fontsource/b612-mono/LICENSE")).toBe(true);
  expect(read("NOTICE")).toContain("OFL-B612.txt");
});

// The browser harness pins are the one dependency tree outside
// bun.lock: every version must agree in run.py, NOTICE and the SBOM
// generator's inventory, or a bump in one place silently desyncs
// what consumers scan. Playwright's own transitives are pinned
// exactly too: its ranges (`pyee<14,>=13`, `greenlet<4,>=3.1.1`,
// pyee's unbounded typing-extensions) would otherwise float to
// unreviewed releases on each fresh resolve (pyee 16 even needs
// Python >=3.12 against the harness's >=3.10 floor). Dependabot
// proposes bumps; these pins keep a merged bump honest.
test("playwright pin, NOTICE and SBOM agree; dependabot covers every ecosystem", () => {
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
  // The generator reads the PEP 723 pins generically (every
  // `name==version`), never a hardcoded playwright slice, and maps
  // each pin's license — a pinned transitive must not vanish from
  // the inventory scanners read.
  expect(sbomGen).toContain("pwPins");
  expect(sbomGen).toContain("([A-Za-z0-9._-]+)==([0-9]");
  for (const name of ["playwright", "pyee", "greenlet", "typing-extensions"]) {
    expect(sbomGen, name).toContain(name);
  }
  // The SBOM generator reads package.json/bun.lock with the fatal BOM-tolerant
  // decoder every sibling JSON boundary names, never lossy utf8 with the BOM kept.
  expect(sbomGen).toContain('new TextDecoder("utf-8", { fatal: true })');
  // sbom reads license ids from installed node_modules, so it shares
  // check-deps: ungated on a bare clone it exits 0 having stamped
  // NOASSERTION on every component instead of naming the missing install.
  expect(read("Makefile")).toContain("sbom: check-bun check-deps");
  expect(read("Makefile")).toContain("LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} bun --no-env-file scripts/sbom.ts");
  // A lockfile-format change must fail the generator, not emit a partial
  // inventory: it counts every package line before testing the sha512
  // shape and exits 1 naming the mismatch. Ordering is codepoint, not
  // localeCompare (ICU default locale is host-dependent, every gate
  // export pins LC_ALL=C but a bare `bun scripts/sbom.ts` does not).
  expect(sbomGen).toContain("pkgLines");
  expect(sbomGen).toContain("refusing to emit a partial inventory");
  expect(sbomGen).not.toContain(".localeCompare(");
  // The output write refuses to clobber (`O_EXCL`, the `wx` spelling): regeneration over an
  // existing inventory is a labelled breaking change, and the remedy
  // (remove the old file first) is named where a reader lands — the
  // changelog entry, the CLI help, and the Makefile target comment.
  expect(sbomGen).toContain("O_EXCL");
  expect(sbomGen).toContain("never overwritten: remove it first");
  expect(read("CHANGELOG.md")).toContain("**Breaking (SBOM regeneration):**");
  // The generator keeps the refuse-clobber `wx` write for a direct
  // `bun scripts/sbom.ts <path>` (a symlink at an arbitrary path must
  // never be written through), but the documented entry points write
  // only the fixed default `sbom.cdx.json`, so they remove it first:
  // a second `make sbom` / `bun run sbom` — and therefore a second
  // `make verify` over yesterday's inventory — regenerates instead of
  // exiting 1 EEXIST three quarters through the gate.
  expect(read("Makefile")).toContain("sbom: check-bun check-deps\n\t@_t0=$$(date +%s); rm -f sbom.cdx.json");
  expect(read("Makefile")).not.toContain("refuses to clobber an existing output (wx): make clean");
  expect(read("CHANGELOG.md")).toContain("`make verify` now re-runs over an existing `sbom.cdx.json`");
  expect(read(".gitignore")).toContain("sbom.cdx.json");
  // The generator must run in CI, not only by hand: a lockfile-format break
  // in scripts/sbom.ts otherwise merges green until an audit runs it.
  expect(read(".github/workflows/ci.yml"), "CI runs make sbom").toContain("make sbom");
  const dep = read(".github/dependabot.yml");
  for (const eco of ["package-ecosystem: bun", "package-ecosystem: github-actions"]) {
    expect(dep, eco).toContain(eco);
  }
  // No pip/uv entry for the PEP 723 harness pin: the pip updater does
  // not read inline script metadata (dependabot-core#11946) and the uv
  // updater needs a committed uv.lock this harness deliberately has
  // none of, so either entry would pose as bump coverage while never
  // opening a PR. The pin is bumped by hand in run.py (with NOTICE and
  // docs/browser-e2e.md, pinned above).
  expect(dep).not.toContain("package-ecosystem: pip");
  expect(dep).not.toContain("package-ecosystem: uv");
  expect(dep).toContain("dependabot-core#11946");
  // A github-actions bump must never execute a fork/other-repo action
  // during the update job: the deny is Dependabot's default, pinned
  // in-tree like every other CI default here so widening it is reviewed.
  expect(dep).toContain("insecure-external-code-execution: deny");
  // The `bun` ecosystem, not `npm`: only it updates `bun.lock` (the sole
  // lockfile here; no package-lock/yarn/pnpm lockfile exists for the `npm`
  // ecosystem to write), so an `npm` entry would bump package.json versions
  // without the frozen lockfile `bun install --frozen-lockfile` installs from.
  expect(dep).not.toContain("package-ecosystem: npm");
  // No `pip` entry: Dependabot's pip updater reads requirements files,
  // Pipfile or PEP 621 pyproject.toml, none of which exist here — the
  // harness pins live in PEP 723 inline script metadata, which it does
  // not parse (dependabot-core#11946, still open), so a pip entry only
  // errors `dependency_file_not_found` weekly and proposes no bump.
  // The exact pins above are the gate; bump them by hand.
  expect(dep).not.toContain("package-ecosystem: pip");
  // The toolchain pins are hand-bumped too: no Dependabot ecosystem reads
  // `.tool-versions`/`.bun-version`, so the file names them as uncovered
  // instead of letting the two entries above pose as cover for them. The
  // agreement itself is pinned by the bun-pin tests; dropping this note
  // reopens the false-coverage reading.
  expect(dep).toContain("`.tool-versions` (bun/uv/python) and `.bun-version`");
  expect(dep).toContain("no Dependabot ecosystem reads those files");
});

// The SBOM scope must follow dev-only reachability, not direct
// devDependencies alone: Biome/TypeScript platform binaries and
// type-only transitives are reachable only through dev tooling, so
// an unscoped entry reads as a required runtime dependency to every
// scanner and inflates the production inventory. Run the generator
// to a temp file and pin the partition: production packages carry
// no scope, every dev-reached package is `development`.
test("sbom scopes dev-reached transitives as development, production unscoped", () => {
  const out = join(tmpdir(), `sbom-scope-${process.pid}.json`);
  try {
    execFileSync(process.execPath, [join(root, "scripts/sbom.ts"), out], { cwd: root, encoding: "utf8", timeout: 60_000 });
    const sbom = JSON.parse(readFileSync(out, "utf8")) as {
      components: { name: string; scope?: string; purl: string; bomRef: string; hashes?: { alg: string; content: string }[]; licenses?: { license?: { id?: string; name?: string }; expression?: string }[] }[];
      metadata?: { component?: { licenses?: { license?: { id?: string; name?: string } }[] } };
    };
    const pkg = JSON.parse(read("package.json")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const byName = new Map(sbom.components.map((c) => [c.name, c.scope]));
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      expect(byName.get(name), `${name} production scope`).toBeUndefined();
    }
    for (const name of Object.keys(pkg.devDependencies ?? {})) {
      expect(byName.get(name), `${name} dev scope`).toBe("development");
    }
    // One representative transitive per dev-only family.
    for (const name of ["@biomejs/cli-linux-x64", "@typescript/typescript-linux-x64", "bun-types", "undici-types", "@types/node"]) {
      expect(byName.get(name), `${name} transitive dev scope`).toBe("development");
    }
    expect(byName.get("playwright"), "playwright scope").toBe("excluded");
    // Every PEP 723 pin is inventoried, not playwright alone: a
    // pinned transitive missing here floats unreviewed and unscanned.
    for (const name of ["pyee", "greenlet", "typing-extensions"]) {
      expect(byName.get(name), `${name} scope`).toBe("excluded");
    }
    // Aliased lock keys carry the resolved target's purl, never the
    // key's: `pkg:npm/fflate@0.17.4` would invent a real fflate
    // tarball that was never downloaded (0.17.4 is stats.js's).
    const byBomRef = new Map(sbom.components.map((c) => [c.bomRef, c.purl]));
    for (const name of ["@dimforge/rapier3d-compat", "@tweenjs/tween.js", "fflate", "meshoptimizer"]) {
      expect(byBomRef.get(`pkg:npm/${name.replace("@", "%40")}@0.17.4`), `${name} aliased purl`).toBe("pkg:npm/%40types/stats.js@0.17.4");
    }
    // CycloneDX 1.6 `hash-content` is hex, not the lockfile's base64:
    // every SHA-512 value is 128 hex chars, and no component (root
    // included) stamps a non-SPDX string as a license `id` — strict
    // schema validators reject the whole BOM for either.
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
    // Buildinfo: the inventory names the pinned runtime that parsed the
    // lockfile (`.bun-version`), so a rebuild attempt can name its
    // toolchain — and nothing host- or time-derived rides along, which
    // would make two builds of the same lockfile differ (verified by the
    // double-build diff in the sbom section).
    const tools = (sbom.metadata as { tools?: { name: string; version: string }[] } | undefined)?.tools;
    expect(tools?.find((t) => t.name === "bun")?.version, "sbom bun buildinfo").toBe(read(".bun-version").trim());
  } finally {
    rmSync(out, { force: true });
  }
});

test("sbom builds byte-identical twice, hostile locale/time/epoch included", () => {
  // Reproducibility evidence for the one generated artifact that ships
  // (CI uploads it): build twice, pinned env vs hostile
  // LC_ALL/TZ/SOURCE_DATE_EPOCH, and require identical bytes. A future
  // timestamp/host/path stamp in the generator fails here instead of
  // silently making the CI artifact unreproducible.
  const a = join(tmpdir(), `sbom-repro-a-${process.pid}.json`);
  const b = join(tmpdir(), `sbom-repro-b-${process.pid}.json`);
  const cOut = join(tmpdir(), `sbom-repro-c-${process.pid}.json`);
  try {
    const { SOURCE_DATE_EPOCH: _drop, ...noEpoch } = process.env;
    execFileSync(process.execPath, [join(root, "scripts/sbom.ts"), a], { cwd: root, encoding: "utf8", timeout: 60_000, env: { ...process.env, LC_ALL: "C", TZ: "UTC", SOURCE_DATE_EPOCH: "0" } });
    execFileSync(process.execPath, [join(root, "scripts/sbom.ts"), b], { cwd: root, encoding: "utf8", timeout: 60_000, env: { ...process.env, LC_ALL: "en_US.UTF-8", TZ: "Pacific/Kiritimati", SOURCE_DATE_EPOCH: "999999999" } });
    // Unset epoch defaults to 0 like `${SOURCE_DATE_EPOCH:-0}`: a bare
    // invocation must not stamp the wall clock into the shipped mtime.
    execFileSync(process.execPath, [join(root, "scripts/sbom.ts"), cOut], { cwd: root, encoding: "utf8", timeout: 60_000, env: { ...noEpoch, LC_ALL: "C", TZ: "UTC" } });
    expect(readFileSync(b, "utf8"), "sbom double-build bytes").toBe(readFileSync(a, "utf8"));
    expect(readFileSync(cOut, "utf8"), "sbom unset-epoch bytes").toBe(readFileSync(a, "utf8"));
    // mtime follows SOURCE_DATE_EPOCH too: the CI artifact zip reads entry
    // times from the filesystem, so wall-clock mtimes would package the
    // same bytes differently per runner clock.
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
  // A digit string can be a safe integer in seconds yet name no Date once
  // scaled to ms (epoch*1000 past ±8.64e15): the stamp then reads Invalid
  // Date and utimesSync throws after the inventory is written, exiting 1
  // over a value the generator promises to fall back from.
  const out = join(tmpdir(), `sbom-huge-epoch-${process.pid}.json`);
  try {
    execFileSync(process.execPath, [join(root, "scripts/sbom.ts"), out], { cwd: root, encoding: "utf8", timeout: 60_000, env: { ...process.env, LC_ALL: "C", TZ: "UTC", SOURCE_DATE_EPOCH: "9999999999999" } });
    expect(statSync(out).mtime.getTime(), "sbom huge-epoch mtime falls back to 0").toBe(0);
  } finally {
    rmSync(out, { force: true });
  }
});

test("sbom refuses a bare clone instead of emitting NOASSERTION licenses", () => {
  // `make sbom` gates on check-deps, but the generator is itself a
  // documented direct entry point (`bun scripts/sbom.ts`): on a bare
  // clone it read no installed license and exited 0 with a plausible
  // inventory stamping NOASSERTION on every locked component (50 of
  // 54 here). It must exit 1 naming `make install` and write nothing.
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

test("changelog dependency claims match package.json", () => {
  const pkg = JSON.parse(read("package.json")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  const md = read("CHANGELOG.md");
  expect(pkg.devDependencies?.["@types/three"]).toBe("0.187.0");
  expect(md).toContain("`@types/three` 0.187.0 stays a dev dependency");
  expect(pkg.dependencies?.["@fontsource/b612"]).toBe("5.3.1");
  expect(pkg.dependencies?.["@fontsource/b612-mono"]).toBe("5.3.1");
  expect(md).toContain("stay production");
});

// Vendored copies must not drift from the pinned packages they copy:
// web/xterm.css and web/fonts/*.woff2 are byte-identical to the installed
// @xterm/xterm 6.0.0 / @fontsource files. A bump that forgets to re-vendor
// fails here instead of shipping a silent mix. Deleting web/fonts.css was
// the same class: an unlinked duplicate of the @fontsource faces.
test("vendored web assets match their pinned packages byte for byte", () => {
  const same = (a: string, b: string) => readFileSync(join(root, a)).equals(readFileSync(join(root, b)));
  expect(same("web/xterm.css", "node_modules/@xterm/xterm/css/xterm.css")).toBe(true);
  expect(same("web/fonts/b612-latin-400-normal.woff2", "node_modules/@fontsource/b612/files/b612-latin-400-normal.woff2")).toBe(true);
  expect(same("web/fonts/b612-latin-700-normal.woff2", "node_modules/@fontsource/b612/files/b612-latin-700-normal.woff2")).toBe(true);
  expect(same("web/fonts/b612-mono-latin-400-normal.woff2", "node_modules/@fontsource/b612-mono/files/b612-mono-latin-400-normal.woff2")).toBe(true);
  // The font fallback serves the checked-in copies (like xterm.css), never the
  // packages: a production install resolving the CSS at page-build time must not
  // also need the packages present at font-request time to serve a face.
  const server = read("src/server.ts");
  expect(server).toContain('"web", "fonts", file');
  expect(server).not.toContain('"node_modules", "@fontsource"');
});

// The bun toolchain pin: .bun-version is the single source the Makefile gates
// on; packageManager, engines.bun and .tool-versions must agree exactly or a
// clean install builds/tests under a different bun than the one pinned.
test("bun pins agree: .bun-version, packageManager, engines, .tool-versions", () => {
  const pkg = JSON.parse(read("package.json")) as { packageManager?: string; engines?: { bun?: string } };
  const pinned = read(".bun-version").trim();
  expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
  expect(pkg.packageManager).toBe(`bun@${pinned}`);
  expect(pkg.engines?.bun).toBe(pinned);
  expect(read(".tool-versions")).toContain(`bun ${pinned}`);
  // uv is refused unless exactly 0.13.15 by `make test-browser`, so the
  // mise/asdf pin must carry it too or that path installs a floating uv.
  expect(read(".tool-versions")).toContain("uv 0.13.15");
});

// Supply-chain pin beyond versions: no package may run install lifecycle
// scripts implicitly via Bun's built-in trust list, and the registry must be
// the in-tree bunfig.toml pin, not whatever a user/global config names.
// `trustedDependencies: []` replaces the default list (Bun docs); the current
// tree needs none (fresh lock resolves only types-only transitives, no
// preinstall/install/postinstall/prepare in any resolved package). The audit
// gate lives in the check script so CI (bun run check) cannot skip it.
test("no implicit lifecycle trust, registry pinned in-tree, check audits", () => {
  const pkg = JSON.parse(read("package.json")) as { trustedDependencies?: string[]; scripts?: Record<string, string> };
  expect(pkg.trustedDependencies).toEqual([]);
  expect(read("bunfig.toml")).toContain('[install]');
  expect(read("bunfig.toml")).toContain('registry = "https://registry.npmjs.org"');
  expect(read("bun.lock")).toContain('"trustedDependencies": []');
  // Fresh-release age floor (7 days): a same-day compromised tarball cannot
  // enter via a lockfile regen; the frozen locked set is unaffected.
  expect(read("bunfig.toml")).toContain("minimumReleaseAge = 604800");
  // Bare bun test preload names make install on a clean clone (gated
  // make/bun run refuse earlier); pure suites still run before install.
  expect(read("bunfig.toml")).toContain("preload");
  expect(read("tests/preload.ts")).toContain("make install");
  // A Makefile install must name the registry itself: BUN_CONFIG_REGISTRY
  // still overrides bunfig.toml, so the frozen-lockfile gate honors the
  // in-tree pin only when the recipe passes it explicitly.
  expect(read("Makefile")).toContain("--registry=https://registry.npmjs.org");
  expect(pkg.scripts?.check).toContain("bun --no-env-file audit");
  // The browser harness is Python: `bun run check` must parse it in the
  // blocking gate (ast.parse needs no playwright install and writes no
  // __pycache__), or a syntax error merges green and fails only test-browser.
  // Explicit encoding: a C-locale python3 without UTF-8 mode/coercion reads
  // the harness as ASCII and dies on its first non-ASCII byte, so the same
  // tree parsed on one host and failed the gate on another.
  expect(pkg.scripts?.check).toContain("python3 -c \"import ast; ast.parse(open('tests/browser/run.py', encoding='utf-8').read())\"");
  // The harness is then fully annotated (every function: params + return),
  // so the one untyped remainder cannot silently grow: a checker would
  // verify these signatures against their callers, and there is no
  // type-checker gate for Python in this tree to lean on instead.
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
  // The parse leg must not write bytecode into the tree even if a future
  // edit imports the harness instead of parsing it: a tracked `__pycache__`
  // .pyc shipped once, so the leg pins PYTHONDONTWRITEBYTECODE + scratch.
  expect(pkg.scripts?.check).toContain("PYTHONDONTWRITEBYTECODE=1 PYTHONPYCACHEPREFIX=.scratch/pycache python3 -c");
  // Each `check` leg prints its own wall time (`gate-step: <leg> <n>s` on
  // stderr, in a subshell whose exit is the leg's own code), so a grown
  // typecheck/audit/shell-lint leg shows in the log itself instead of
  // hiding inside the CI step total for `make check`. The subshell shape
  // keeps the `&&` short-circuit: a failed leg still stops the chain.
  for (const leg of ["typecheck", "test", "audit", "shell lint"]) {
    expect(pkg.scripts?.check, `check leg ${leg} is timed`).toContain(`gate-step: ${leg} $(( $(date +%s) - _t0 ))s`);
  }
  expect(pkg.scripts?.check).toContain("exit $_rc");
  expect(read(".github/workflows/ci.yml")).toContain("make check");
  // No gate entry point may auto-load a stray operator `.env*` beside the
  // checkout (Bun loads it before any script runs): it could set
  // NODE_ENV/BUN_ENV/BUN_CONFIG_REGISTRY/TZ/LC_ALL for the gate itself, so
  // `make install`/`bun run check` on one machine differed from the same
  // tree on another. Every build/test `bun` invocation carries
  // `--no-env-file`; only the runtime `bun start` keeps auto-load.
  expect(read("Makefile")).toContain("bun --no-env-file install");
  expect(read("Makefile")).toContain("bun --no-env-file test");
  expect(read("Makefile")).toContain("bun --no-env-file scripts/sbom.ts");
  for (const [name, script] of Object.entries((JSON.parse(read("package.json")) as { scripts?: Record<string, string> }).scripts ?? {})) {
    if (name === "start" || name === "demo") continue; // demo mirrors `bun start`: operator .env auto-load kept, like make demo
    // test-one/shellcheck spawn no bun themselves: they delegate to the
    // Makefile targets, whose recipes seal every bun invocation there.
    if (name === "test-one" || name === "shellcheck") continue;
    expect(script, `package.json ${name} seals env files`).toContain("--no-env-file");
  }
});

test("validation uses the locked Biome binary with full HTML parsing", () => {
  const make = read("Makefile");
  const pkg = JSON.parse(read("package.json"));
  expect(pkg.devDependencies["@biomejs/biome"]).toMatch(/^\d+\.\d+\.\d+$/);
  // Biome runs through the pinned bun, like tsc above: its bin shims a
  // `#!/usr/bin/env node` launcher, and Node is undeclared (engines pins bun
  // only), so a bun-only clone must not die at the validate gate on a missing
  // Node while every other gate runs bun-only.
  expect(pkg.scripts.validate).toContain("bun --no-env-file node_modules/@biomejs/biome/bin/biome lint --error-on-warnings .");
  // The local `bun run validate`/`sbom` legs print their own gate-step
  // wall time (same subshell shape as the `check` legs above), so growth
  // there shows in a bare `bun run verify` log instead of only inside
  // CI's `make validate`/`make sbom` step totals.
  for (const leg of ["validate", "sbom"] as const) {
    expect(pkg.scripts?.[leg], `${leg} leg is timed`).toContain(`gate-step: ${leg} $(( $(date +%s) - _t0 ))s`);
  }
  expect(JSON.parse(read("biome.json")).html.experimentalFullSupportEnabled).toBe(true);
  // The declared runtime global is not in Biome browser/Node globals: without it, noUndeclaredVariables false-fires on every runtime-global use and the rule cannot be enabled.
  expect((JSON.parse(read("biome.json")) as { javascript?: { globals?: unknown } }).javascript?.globals).toEqual(["Bun"]);
  // Pin the preset and every explicitly configured Biome rule level, so
  // dropping one (or the preset) reopens its defect class silently. Each
  // pinned rule was verified passing under the real config (clean
  // `biome lint --error-on-warnings .` with the rule enabled; `--only`
  // alone misses info-default diagnostics). `preset: "all"` stays off:
  // the uncovered rules fire on this tree (style/complexity bulk plus
  // framework rules for stacks this tree does not use, e.g.
  // `useBlockStatements` at 1843 hits); enable the passing subset per
  // group instead. The a11y group is pinned in full: it was recommended-
  // preset rules running implicitly (one rule named), so a preset-default
  // change could have dropped them with no test noticing.
  const biomeRules = (JSON.parse(read("biome.json")) as { linter?: { rules?: Record<string, Record<string, unknown> | string> } }).linter?.rules ?? {};
  const pinnedBiomeRules: Record<string, Record<string, string>> = {
    correctness: {
      noChildrenProp: "error",
      noConstAssign: "error",
      noConstantCondition: "error",
      noConstantMathMinMaxClamp: "error",
      noConstructorReturn: "error",
      noDuplicateArgumentNames: "error",
      noDuplicateAttributes: "error",
      noDuplicateEnumValueNames: "error",
      noDuplicateFieldDefinitionNames: "error",
      noDuplicateInputFieldNames: "error",
      noDuplicateVariableNames: "error",
      noEmptyCharacterClassInRegex: "error",
      noEmptyPattern: "error",
      noGlobalDirnameFilename: "error",
      noGlobalObjectCalls: "error",
      noInnerDeclarations: "error",
      noInvalidBuiltinInstantiation: "error",
      noInvalidConstructorSuper: "error",
      noInvalidDirectionInLinearGradient: "error",
      noInvalidGridAreas: "error",
      noInvalidPositionAtImportRule: "error",
      noInvalidUseBeforeDeclaration: "error",
      noMissingVarFunction: "error",
      noNonoctalDecimalEscape: "error",
      noPrecisionLoss: "error",
      noPrivateImports: "warn",
      noRenderReturnValue: "error",
      noRestrictedElements: "warn",
      noSelfAssign: "error",
      noSetterReturn: "error",
      noStringCaseMismatch: "error",
      noSwitchDeclarations: "error",
      noUndeclaredDependencies: "error",
      noUndeclaredVariables: "error",
      noUnknownFunction: "error",
      noUnknownMediaFeatureName: "error",
      noUnknownProperty: "error",
      noUnknownPseudoClass: "error",
      noUnknownPseudoElement: "error",
      noUnknownTypeSelector: "error",
      noUnknownUnit: "error",
      noUnmatchableAnbSelector: "error",
      noUnreachable: "error",
      noUnreachableSuper: "error",
      noUnsafeFinally: "error",
      noUnsafeOptionalChaining: "error",
      noUnusedFunctionParameters: "error",
      noUnusedImports: "error",
      noUnusedLabels: "error",
      noUnusedPrivateClassMembers: "error",
      noUnusedVariables: "error",
      noVoidElementsWithChildren: "error",
      noVoidTypeReturn: "error",
      useExhaustiveDependencies: "error",
      useHookAtTopLevel: "error",
      useImportExtensions: "warn",
      useIsNan: "error",
      useParseIntRadix: "error",
      useSingleJsDocAsterisk: "warn",
      useUniqueElementIds: "error",
      useValidTypeof: "error",
      useYield: "warn",
    },
    complexity: {
      noAdjacentSpacesInRegex: "error",
      noImportantStyles: "error",
      noArguments: "warn",
      noBannedTypes: "warn",
      noCommaOperator: "warn",
      noDivRegex: "warn",
      noEmptyTypeParameters: "warn",
      noExtraBooleanCast: "warn",
      noFlatMapIdentity: "warn",
      noRedundantDefaultExport: "warn",
      noStaticOnlyClass: "warn",
      noThisInStatic: "warn",
      noUnnecessaryTemplateExpression: "warn",
      noUselessCatch: "warn",
      noUselessCatchBinding: "warn",
      noUselessConstructor: "warn",
      noUselessContinue: "warn",
      noUselessEmptyExport: "warn",
      noUselessEscapeInRegex: "warn",
      noUselessFragments: "warn",
      noUselessLabel: "warn",
      noUselessLoneBlockStatements: "warn",
      noUselessRename: "warn",
      noUselessReturn: "warn",
      noUselessStringRaw: "warn",
      noUselessSwitchCase: "warn",
      noUselessTernary: "warn",
      noUselessThisAlias: "warn",
      noUselessTypeConstraint: "warn",
      noUselessUndefinedInitialization: "warn",
      noExcessiveNestedCallbacks: "warn",
      noExcessiveNestedTestSuites: "warn",
      noExcessiveSelectorClasses: "warn",
      useArrayFind: "warn",
      useArraySome: "warn",
      useArrowFunction: "warn",
      useDateNow: "warn",
      useFlatMap: "warn",
      useIndexOf: "warn",
      useLiteralKeys: "warn",
      useMathMinMax: "warn",
      useNumericLiterals: "warn",
      useOptionalChain: "warn",
      useRegexLiterals: "warn",
      useRegexpTest: "warn",
      useSimpleNumberKeys: "warn",
    },
    performance: {
      noAccumulatingSpread: "warn",
      noDynamicNamespaceImportAccess: "warn",
      noImgElement: "warn",
      noNamespaceImport: "warn",
      noReExportAll: "warn",
      noSyncScripts: "warn",
      noUnwantedPolyfillio: "warn",
      useDomNodeTextContent: "warn",
      useGoogleFontPreconnect: "warn",
    },
    security: {
      noBlankTarget: "error",
      noDangerouslySetInnerHtml: "error",
      noDangerouslySetInnerHtmlWithChildren: "error",
      noGlobalEval: "error",
      noScriptUrl: "error",
      useIframeSandbox: "error",
    },
    style: {
      noDefaultExport: "warn",
      noDescendingSpecificity: "off",
      noDoneCallback: "warn",
      noEnum: "warn",
      noExportedImports: "warn",
      noHeadElement: "warn",
      noImplicitBoolean: "warn",
      noInferrableTypes: "warn",
      noInlineStyles: "warn",
      noMultilineString: "warn",
      noNamespace: "warn",
      noNonNullAssertion: "warn",
      noParameterProperties: "warn",
      noRootType: "warn",
      noShoutyConstants: "warn",
      noSubstr: "warn",
      noTopLevelLiterals: "warn",
      noUselessElse: "warn",
      noYodaExpression: "warn",
      useArrayLiterals: "warn",
      useAsConstAssertion: "warn",
      useCollapsedElseIf: "warn",
      useCollapsedIf: "warn",
      useConsistentEnumValueType: "warn",
      useConsistentMemberAccessibility: "warn",
      useConsistentObjectDefinitions: "warn",
      useConst: "warn",
      useDefaultParameterLast: "warn",
      useDeprecatedReason: "warn",
      useEnumInitializers: "warn",
      useExponentiationOperator: "warn",
      useExportType: "warn",
      noRestrictedGlobals: "warn",
      noRestrictedImports: "warn",
      noRestrictedTypes: "warn",
      useGroupedAccessorPairs: "warn",
      useImportType: "warn",
      useNodeAssertStrict: "warn",
      useNodejsImportProtocol: "warn",
      useObjectSpread: "warn",
      useSelfClosingElements: "warn",
      useSpreadOverApply: "warn",
      useSymbolDescription: "warn",
      useTemplate: "warn",
      useTestHooksInOrder: "warn",
      useThrowOnlyError: "warn",
      useTrimStartEnd: "warn",
      useUnifiedTypeSignatures: "warn",
      useVarsOnTop: "warn",
      useConsistentCurlyBraces: "error",
    },
    suspicious: {
      noAlert: "warn",
      noApproximativeNumericConstant: "warn",
      noAssignInExpressions: "error",
      noAsyncPromiseExecutor: "error",
      noBiomeFirstException: "error",
      noCatchAssign: "error",
      noClassAssign: "error",
      noCommentText: "warn",
      noCompareNegZero: "error",
      noConfusingLabels: "warn",
      noConfusingVoidType: "error",
      noConstEnum: "error",
      noConstantBinaryExpressions: "warn",
      noControlCharactersInRegex: "error",
      noDebugger: "error",
      noDeprecatedImports: "warn",
      noDeprecatedMediaType: "warn",
      noDocumentCookie: "warn",
      noDocumentImportInPage: "warn",
      noDoubleEquals: "error",
      noDuplicateAtImportRules: "error",
      noDuplicateCase: "error",
      noDuplicateClassMembers: "error",
      noDuplicateCustomProperties: "error",
      noDuplicateDependencies: "warn",
      noDuplicateElseIf: "error",
      noDuplicateEnumValues: "error",
      noDuplicateFields: "error",
      noDuplicateObjectKeys: "error",
      noDuplicateParameters: "error",
      noDuplicateProperties: "error",
      noDuplicateSelectors: "warn",
      noDuplicateSelectorsKeyframeBlock: "error",
      noDuplicateTestHooks: "error",
      noEmptyBlock: "warn",
      noEmptyInterface: "error",
      noEmptyObjectKeys: "warn",
      noEmptySource: "warn",
      noExplicitAny: "error",
      noExportsInTest: "error",
      noExtraNonNullAssertion: "error",
      noFallthroughSwitchClause: "error",
      noForIn: "warn",
      noFunctionAssign: "error",
      noGlobalAssign: "error",
      noGlobalIsFinite: "error",
      noGlobalIsNan: "error",
      noHeadImportInDocument: "warn",
      noIdenticalTestTitle: "warn",
      noImplicitAnyLet: "error",
      noImportAssign: "error",
      noImportCycles: "warn",
      noImportantInKeyframe: "error",
      noIrregularWhitespace: "error",
      noLabelVar: "error",
      noMisleadingCharacterClass: "error",
      noMisleadingInstantiator: "warn",
      noMisrefactoredShorthandAssign: "error",
      noNestedPromises: "warn",
      noNonNullAssertedOptionalChain: "error",
      noOctalEscape: "error",
      noParametersOnlyUsedInRecursion: "warn",
      noProto: "warn",
      noPrototypeBuiltins: "error",
      noQuickfixBiome: "warn",
      noRedeclare: "error",
      noRedundantUseStrict: "warn",
      noSelfCompare: "error",
      noShadowRestrictedNames: "error",
      noShorthandPropertyOverrides: "error",
      noSkippedTests: "warn",
      noSparseArray: "error",
      noTemplateCurlyInString: "error",
      noThenProperty: "error",
      noTsIgnore: "warn",
      noUnassignedVariables: "warn",
      noUndeclaredEnvVars: "warn",
      noUnknownAtRules: "error",
      noUnknownAttribute: "warn",
      noUnsafeDeclarationMerging: "error",
      noUnsafeNegation: "error",
      noUntrustedLicenses: "warn",
      noUnusedExpressions: "warn",
      noUselessEscapeInString: "error",
      noUselessRegexBackrefs: "error",
      noVar: "warn",
      noWith: "error",
      useAdjacentOverloadSignatures: "warn",
      useBiomeIgnoreFolder: "warn",
      noArrayIndexKey: "warn",
      noDuplicateFontNames: "warn",
      noEqualsToNull: "error",
      useDefaultSwitchClauseLast: "warn",
      useDeprecatedDate: "warn",
      useGetterReturn: "error",
      useGuardForIn: "warn",
      useIsArray: "error",
      useIterableCallbackReturn: "error",
      useNamespaceKeyword: "error",
      useNumberToFixedDigitsArgument: "error",
      useStaticResponseMethods: "warn",
      useStrictMode: "warn",
    },
    nursery: {
      noAccidentalBitwiseOperators: "warn",
      noAmd: "warn",
      noArgumentsCallerOrCallee: "warn",
      noArrayDelete: "error",
      noArrayMethodsOnArguments: "error",
      noArraySortForMinMax: "warn",
      noAsyncPromiseFinally: "warn",
      noAwaitInPromiseMethods: "warn",
      noBaseToString: "warn",
      noBooleanSortComparator: "error",
      noBufferConstructor: "warn",
      noChainedComparison: "error",
      noCollectionBracketAccess: "error",
      noConfusingArraySplice: "warn",
      noConsoleSpaces: "warn",
      noConstantComparisons: "error",
      noDoubleComparison: "warn",
      noDuplicateExports: "error",
      noDuplicateIfBranches: "warn",
      noDuplicateMapKeys: "error",
      noDuplicateTypeConstituents: "warn",
      noDynamicDelete: "warn",
      noDynamicRequire: "warn",
      noErasingOperation: "error",
      noExtendNative: "warn",
      noImpliedEval: "error",
      noInvalidFetchOptions: "error",
      noInvalidPropertyInitValue: "warn",
      noInvalidRemoveEventListener: "error",
      noInvalidThis: "warn",
      noJsonUnsafeValues: "warn",
      noLateCurrentTargetAccess: "warn",
      noLateEventControl: "warn",
      noMagicArrayFlatDepth: "warn",
      noMismatchedMapKey: "warn",
      noMisplacedListElements: "error",
      noMissingThrow: "warn",
      noNegatedComparison: "warn",
      noNegationInEqualityCheck: "warn",
      noNestedSwitch: "warn",
      noNewRequire: "warn",
      noNumberArgumentOutOfRange: "error",
      noObjectConstructor: "warn",
      noObjectLiteralComparison: "error",
      noObsoleteAttributes: "warn",
      noObsoleteTags: "warn",
      noOctal: "warn",
      noPathConcat: "warn",
      noPseudoElementInFunctionalPseudoClass: "error",
      noReturnInFinally: "warn",
      noReturnInTest: "warn",
      noSelfImport: "error",
      noSharedBranchCode: "warn",
      noSinglePromiseInPromiseMethods: "warn",
      noTripleSlashReference: "warn",
      noUndeclaredClasses: "warn",
      noUninvokedArrayCallback: "error",
      noUnknownAtRuleDescriptor: "error",
      noUnresolvedDefaultImport: "error",
      noUnsafeIframeSandbox: "error",
      noUnsafePlusOperands: "warn",
      noUnsafeSqliteInterpolation: "error",
      noUnsafeUnaryMinus: "warn",
      noUselessAwait: "warn",
      noUselessBind: "warn",
      noUselessCall: "warn",
      noUselessDateGetTime: "warn",
      noUselessDefaultAssignment: "warn",
      noUselessFallbackInSpread: "warn",
      noUselessLengthCheck: "warn",
      noUselessQualifier: "warn",
      noUselessRecursion: "warn",
      noUselessSetConstruction: "warn",
      noUselessSplice: "warn",
      noUselessTypeAssertion: "warn",
      noXorAsExponentiation: "warn",
      noYamlBooleanKeys: "warn",
      noYamlEmptyMapKeys: "error",
      noYamlEmptySequenceEntries: "warn",
      noZeroLengthUnit: "warn",
      useAwaitThenable: "warn",
      useBigintLiterals: "warn",
      useConsistentObjectKeys: "warn",
      useExhaustiveSwitchCases: "warn",
      useGlobalRegexInMatchAll: "error",
      useGlobalRegexInReplaceAll: "error",
      useIncludes: "warn",
      useNegativeIndex: "warn",
      useObjectFromEntries: "warn",
      usePackageJsonEngines: "warn",
      usePackageJsonValidCpu: "warn",
      usePackageJsonValidEngines: "warn",
      usePackageJsonValidLicense: "warn",
      usePackageJsonValidOs: "warn",
      useStringStartsEndsWith: "warn",
      useUnaryMinus: "warn",
      useValidCharacterComparison: "error",
      useValidNamespaceImports: "error",
      noCanvasToImage: "warn",
      noExpectToHaveBeenCalledOnce: "warn",
      noJsRestrictedProperties: "warn",
      noMutableExports: "warn",
      noNonScalableViewport: "warn",
      noOuterScopeInIsolatedFunctions: "warn",
      noRestrictedDependencies: "warn",
      noShortTimeValues: "warn",
      noTestGlobals: "warn",
      noUnreadableIife: "warn",
      useFlatMathMinMax: "warn",
      useModernMathApis: "warn",
      useNamedFunction: "warn",
      usePromiseRejectErrors: "warn",
      useSetMethods: "warn",
      useSetSize: "warn",
      useSimplifiedBooleanReturn: "warn",
      noUselessReExportAll: "error",
      useBlockStatementOverIife: "error",
      useNamedLayer: "error",
      useWhileLoopCondition: "error",
      noMeaninglessVoidOperator: "error",
      noUselessTypeConversion: "error",
      noZeroFractions: "error",
      useSetHas: "error",
    },
    a11y: {
      noAccessKey: "error",
      noAmbiguousAnchorText: "error",
      noAriaHiddenOnFocusable: "error",
      noAriaUnsupportedElements: "error",
      noAutofocus: "error",
      noDistractingElements: "error",
      noHeaderScope: "error",
      noInteractiveElementToNoninteractiveRole: "error",
      noLabelWithoutControl: "error",
      noNoninteractiveElementInteractions: "warn",
      noNoninteractiveElementToInteractiveRole: "error",
      noNoninteractiveTabindex: "error",
      noPositiveTabindex: "error",
      noRedundantAlt: "error",
      noRedundantRoles: "error",
      noStaticElementInteractions: "error",
      noSvgWithoutTitle: "error",
      useAltText: "error",
      useAnchorContent: "error",
      useAriaActivedescendantWithTabindex: "error",
      useAriaPropsForRole: "error",
      useAriaPropsSupportedByRole: "error",
      useButtonType: "error",
      useFocusableInteractive: "error",
      useGenericFontNames: "error",
      useHeadingContent: "error",
      useHtmlLang: "error",
      useIframeTitle: "error",
      useKeyWithClickEvents: "error",
      useKeyWithMouseEvents: "error",
      useMediaCaption: "error",
      useSemanticElements: "error",
      useValidAnchor: "error",
      useValidAriaProps: "error",
      useValidAriaRole: "error",
      useValidAriaValues: "error",
      useValidAutocomplete: "error",
      useValidLang: "error",
    },
  };
  expect(biomeRules.preset, "biome preset").toBe("recommended");
  expect(Object.keys(biomeRules).filter((k) => k !== "preset").sort()).toEqual(Object.keys(pinnedBiomeRules).sort());
  for (const [group, rules] of Object.entries(pinnedBiomeRules)) {
    const configured = biomeRules[group];
    expect(Object.keys(configured ?? {}).sort(), `biome ${group} rule set`).toEqual(Object.keys(rules).sort());
    for (const [rule, level] of Object.entries(rules)) {
      expect(typeof configured === "object" ? configured[rule] : undefined, `biome ${group}.${rule}`).toBe(level);
    }
  }
  expect(make).toContain("bun --no-env-file run validate");
  expect(make).toContain("check-deps:");
  expect(make).toContain("run 'make install' first");
  expect(make).toContain("check: check-bun check-deps");
  expect(make).toContain("typecheck: check-bun check-deps");
  expect(make).toContain("validate: check-bun check-deps");
  // run/demo build the page at startup (buildPage bundles web/ against
  // node_modules), so a bare clone must name `make install` there too instead
  // of starting the server and answering every page with a 503 Bundle failed.
  expect(make).toContain("run: check-bun check-deps");
  expect(make).toContain("demo: check-bun check-deps");
  // All-suites `make test` builds the page in assets/release suites, so a bare
  // clone must name `make install` there instead of failing every page-build
  // suite with Bun's `Could not resolve "@fontsource/..."`. test-one stays
  // exempt for the pure-suite single-file loop before install.
  expect(make).toContain("test: check-bun check-deps check-tools");
  expect(make).toContain("check: check-bun check-deps check-tools");
  // check-tools names the undeclared host tools the full suites spawn, so a
  // missing python3/curl/openssl fails with an install hint instead of a bare
  // expect mismatch (depth fixture), a silent skip (desktop leg), a child
  // crash (wire fetch), or a bare fixture error (Nomad mTLS openssl).
  expect(make).toContain("check-tools: python3 not found on PATH");
  expect(make).toContain("check-tools: curl not found on PATH");
  expect(make).toContain("check-tools: openssl not found on PATH");
  // bash is spawned the same way (probe/journal/scrape/component sections
  // under `bash -c`, stand-ins via `#!/usr/bin/env bash`, the shell-lint
  // leg's `bash -n`), so a bash-less host must name it at the gate instead
  // of a bare ENOENT from the first spawn.
  expect(make).toContain("check-tools: bash not found on PATH");
  // git is spawned the same way: the changelog-touch and version-tag guards
  // below walk `git log`/`git tag` and SKIP (green) where git is unavailable,
  // while CI pins fetch-depth: 0 and runs them blocking — so a git-less host
  // passed `make check` locally and failed only after push.
  expect(make).toContain("check-tools: git not found on PATH");
  // The CI shellcheck install lands under RUNNER_TEMP, never the home dir,
  // so a stale home-bin binary cannot shadow the pinned one (or vice versa).
  expect(read(".github/workflows/ci.yml")).toContain('install -m 0755 "$RUNNER_TEMP/shellcheck-v0.10.0/shellcheck" "$RUNNER_TEMP/bin/shellcheck"');
  expect(read(".github/workflows/ci.yml")).not.toContain('"$HOME/.local/bin"');
  expect(make).toContain("bun not found on PATH; install bun");
  expect(make).toContain("https://bun.sh");
  // test-one names a path-like FILE that does not exist instead of bun's note.
  expect(make).toContain("test-one: no such test file:");
  // test-browser runs tests/browser/run.py under uv (PEP 723 inline pin);
  // a missing uv must fail with an install hint, not a bare 127.
  expect(make).toContain("test-browser: uv not found on PATH");
  // test-one must not hand the browser harness to `bun test`: name make test-browser.
  expect(make).toContain("test-one: FILE=");
  expect(make).toContain("make test-browser");
  // `make help` names every leg `make check` runs: the old line omitted
  // `bun audit`, the shellcheck lint and the harness `ast.parse`, so a
  // contributor budgeting the gate read it as tsc+tests+`bash -n` only.
  const helpCheck = /make check\s+([^']*)/.exec(make)?.[1] ?? "";
  expect(helpCheck, "help names the audit leg").toContain("audit");
  expect(helpCheck, "help names the shellcheck leg").toContain("shellcheck");
  // One shell-script list feeds both gates: Makefile SHELL_SCRIPTS and the
  // package.json check script must name the same files, or a script added to
  // one silently drops out of the other gate.
  const shellScripts = /SHELL_SCRIPTS := ([^\n]+)/.exec(make)?.[1]?.trim() ?? "";
  expect(shellScripts).toBe("scripts/demo-sortie tests/fixtures/fake-sortie tests/browser/sortie");
  const pkgCheck = (JSON.parse(read("package.json")) as { scripts?: Record<string, string> }).scripts?.check ?? "";
  for (const f of shellScripts.split(" ")) expect(pkgCheck, `check script lints ${f}`).toContain(f);
  // Browser harness failure paths name the fix, not a bare KeyError/launch error.
  const browser = read("tests/browser/run.py");
  expect(browser).toContain("PATH is unset");
  // A bare `python3 tests/browser/run.py` on a clean clone (no uv resolve) names
  // `make test-browser` instead of a ModuleNotFoundError traceback.
  expect(browser).toContain("playwright is not installed for this Python");
  expect(browser).toContain("run `make test-browser`");
  // The bundled-browser hint must name the pinned driver (`playwright==1.61.0`
  // in the script metadata above): an unpinned `uvx playwright` floats to the
  // latest release and installs a Chromium the pinned driver cannot launch.
  // Same hermeticity as the `uv run` resolve below (no-config, isolated,
  // pinned index, declared system interpreter only, checkout-local
  // uv/playwright caches, PYTHONHASHSEED=0) plus the pinned uv version
  // named: without them this one-time install floats the
  // interpreter/config/cache the pinned driver runs under, even though
  // the driver pin itself is exact. `--isolated` in particular: without
  // it uvx reads ambient `UV_NO_PROJECT`/venv hints and the cwd
  // `pyproject.toml`, and `--python 3.12.3` stops a host `UV_PYTHON` or a
  // newer system interpreter from resolving the driver under a different
  // Python than `make test-browser` pinned.
  expect(browser).toContain("PYTHONHASHSEED=0 UV_CACHE_DIR=.scratch/uv-cache PLAYWRIGHT_BROWSERS_PATH=.scratch/ms-playwright uvx --no-sources --no-config --isolated --no-managed-python --python-preference only-system --python 3.12.3 --default-index=https://pypi.org/simple playwright==1.61.0 pyee==13.0.1 greenlet==3.5.6 typing-extensions==4.16.0 install chromium");
  expect(browser).toContain("uv 0.13.15");
  expect(browser).not.toContain("uvx playwright install chromium");
  // The uvx installer resolves playwright's ranges (pyee/greenlet/
  // typing-extensions) fresh unless the PEP 723 exact pins ride along:
  // the bare driver-only form floated those transitives to unreviewed
  // releases on the one-time Chromium install, unlike the `uv run`
  // resolve the docs claim it matches.
  expect(browser).not.toContain("playwright==1.61.0 install chromium");
  expect(read("docs/browser-e2e.md")).not.toContain("playwright==1.61.0 install chromium");
  expect(read("Makefile")).not.toContain("playwright==1.61.0 install chromium");
  expect(browser).not.toContain("uvx --no-config");
  expect(read("docs/browser-e2e.md")).toContain("PYTHONHASHSEED=0 UV_CACHE_DIR=.scratch/uv-cache PLAYWRIGHT_BROWSERS_PATH=.scratch/ms-playwright uvx --no-sources --no-config --isolated --no-managed-python --python-preference only-system --python 3.12.3 --default-index=https://pypi.org/simple playwright==1.61.0 pyee==13.0.1 greenlet==3.5.6 typing-extensions==4.16.0 install chromium");
  expect(read("docs/browser-e2e.md")).not.toContain("uvx --no-config");
  // Interpreter floor is declared in the harness itself: `uv run` honors
  // `requires-python` before resolving, so an old system python fails naming
  // the floor instead of dying mid-run on a newer syntax/stdlib use.
  expect(browser).toContain('requires-python = "==3.12.3.*"');
  // The fixture server's port line is UTF-8 on every host; an unpinned
  // text=True would decode it with the locale codec (non-UTF-8 locales fail).
  expect(browser).toContain('encoding="utf-8"');
  // Hermetic resolve: `--no-project` alone still reads ambient `tool.uv.sources`
  // and user `uv.toml`/`$HOME` config (a parent `pyproject.toml` or a global
  // index can redirect the resolve off the `playwright==` pin), so the harness
  // entry points pin `--no-sources --no-config` and the default index, exactly
  // as `make install` pins `--registry` over `BUN_CONFIG_REGISTRY`.
  expect(read("Makefile")).toContain("uv run --no-project --no-sources --no-config --no-managed-python --python-preference only-system --python $(PINNED_PYTHON) --default-index=https://pypi.org/simple tests/browser/run.py");
  expect(browser).toContain("uv run --no-project --no-sources --no-config --no-managed-python --python-preference only-system --python 3.12.3 --default-index=https://pypi.org/simple tests/browser/run.py");
  expect(read("docs/browser-e2e.md")).toContain("--no-sources --no-config --no-managed-python --python-preference only-system --python 3.12.3 --default-index=https://pypi.org/simple");
  // The uv tool itself floats otherwise: `uv run` over any host uv resolves
  // a different interpreter (and, by default, downloads a managed CPython
  // into its cache at whatever version upstream ships that month), so the
  // harness resolve is pinned twice over — the tool version refused unless
  // exactly 0.13.15, and only the declared system python (3.12.3 exactly:
  // the `.tool-versions` pin `make test-browser` refuses unless the host
  // matches, `--python 3.12.3` on the uv invocation, and the inline
  // `requires-python` pin) may run it. The check gate's audit lookup takes the
  // same explicit registry as `make install`, so BUN_CONFIG_REGISTRY cannot
  // redirect the advisory fetch the frozen install was pinned against.
  expect(read("Makefile")).toContain('test "$$(uv --version)" = "uv $(PINNED_UV)"');
  expect(read("Makefile")).toContain("need uv $(PINNED_UV)");
  expect(read("Makefile")).toContain("PINNED_PYTHON");
  expect(read(".tool-versions")).toContain("python 3.12.3");
  expect(read("docs/browser-e2e.md")).toContain("Python `3.12.3`");
  expect(make).toContain("PINNED_UV := $(shell sed -n 's/^uv //p' .tool-versions");
  expect((JSON.parse(read("package.json")) as { scripts?: Record<string, string> }).scripts?.check ?? "").toContain(
    "bun --no-env-file audit --registry=https://registry.npmjs.org",
  );
});

test("build entry points pin locale, timezone, env and timestamp base", () => {
  const make = read("Makefile");
  const browser = read("tests/browser/run.py");
  expect(make).toContain("export LC_ALL := C");
  expect(make).toContain("export TZ := UTC");
  // NODE_ENV/BUN_ENV pinned per test recipe and in package.json scripts, never exported:
  // an export would force `make run`/`make demo` onto .env.test* (test env leak).
  expect(make).not.toContain("export NODE_ENV");
  expect(make).not.toContain("export BUN_ENV");
  expect(make).toContain("NODE_ENV=test BUN_ENV=test bun --no-env-file test");
  // The browser-harness resolve carries the same locale/TZ/epoch base (its
  // screenshots and fixture timestamps must not depend on the host clock).
  expect(make).toContain("LC_ALL=C TZ=UTC PYTHONHASHSEED=0 UV_CACHE_DIR=\"$(CURDIR)/.scratch/uv-cache\" PLAYWRIGHT_BROWSERS_PATH=\"$(CURDIR)/.scratch/ms-playwright\" SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} uv run");
  expect(make).toContain("SOURCE_DATE_EPOCH");
  // The shell-lint legs (Makefile `shellcheck`, package.json `check`) carry
  // the same locale/TZ/epoch base as every sibling leg: an unpinned
  // shellcheck run under a hostile locale can localize diagnostics and
  // sort findings differently on one host than another.
  expect(make).toContain("LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} shellcheck $(SHELL_SCRIPTS)");
  expect((JSON.parse(read("package.json")) as { scripts?: Record<string, string> }).scripts?.check ?? "").toContain("LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$" + "{SOURCE_DATE_EPOCH:-0} shellcheck scripts/demo-sortie");
  expect((JSON.parse(read("package.json")) as { scripts?: Record<string, string> }).scripts?.check ?? "").toContain("LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$" + "{SOURCE_DATE_EPOCH:-0} bash -n scripts/demo-sortie");
  // Hash randomization + $HOME caches float the harness resolve: a host
  // PYTHONHASHSEED varies set/dict iteration order per run, and ambient
  // UV_CACHE_DIR / PLAYWRIGHT_BROWSERS_PATH read or poison whatever
  // $HOME cache a prior uv/playwright left behind. Pin seed 0 and both
  // caches under the checkout's gitignored .scratch/.
  expect(make).toContain('PYTHONHASHSEED=0 UV_CACHE_DIR="$(CURDIR)/.scratch/uv-cache" PLAYWRIGHT_BROWSERS_PATH="$(CURDIR)/.scratch/ms-playwright"');
  expect(browser).toContain("PYTHONHASHSEED=0 UV_CACHE_DIR=<checkout>/.scratch/uv-cache PLAYWRIGHT_BROWSERS_PATH=<checkout>/.scratch/ms-playwright");
  // The Makefile gate wrappers (`check`/`typecheck`/`validate`) delegate via
  // `bun run <script>` under `bun --no-env-file run`, sealing the outer wrapper
  // like every other gate process (the inner package.json scripts carry their
  // own `--no-env-file` seals on the load-bearing invocations).
  // The browser fixture server inherits the same timestamp base the harness
  // resolve carries: without it a host SOURCE_DATE_EPOCH leaks into the demo
  // fleet page the walkthrough screenshots.
  expect(make).toContain("bun --no-env-file run check");
  expect(make).toContain("bun --no-env-file run typecheck");
  expect(make).toContain("bun --no-env-file run validate");
  // `make test-browser` installs the bundled Chromium itself on a clean
  // clone (CHROMIUM unset and no complete copy under
  // .scratch/ms-playwright): the driver pin alone left the first run to
  // die at launch naming a manual uvx command the contributor had to run
  // by hand. The install arm runs only when neither the env nor a prior
  // install covers it (a set CHROMIUM, even to a bad path the harness
  // then names, or both a `chrome` and a `headless_shell` binary, skips
  // it): the gate needs each binary on its own probe,
  // because the earlier any-match `find … -o … | head -n 1` accepted a
  // partial or failed prior install (one binary present) as complete
  // and then died at launch. Each probe is `-print | head -n 1`, not
  // `-print -quit`: `-quit` is GNU-only (absent on BSD/macOS find), so
  // the probe errored on macOS, read a complete install as missing,
  // and re-ran the ~150 MB install every time; `head -n 1` stops the
  // walk at the first hit on every find. Same hermetic flags and
  // checkout-local caches as the `uv run` below; an unpinned or
  // unfenced form here floats the browser the suite launches.
  expect(make).toContain("test-browser: no complete Chromium under .scratch/ms-playwright and CHROMIUM unset");
  expect(make).toContain("find \"$(CURDIR)/.scratch/ms-playwright\" -name 'chrome' -print 2>/dev/null | head -n 1 | grep -q .");
  expect(make).toContain("find \"$(CURDIR)/.scratch/ms-playwright\" -name 'headless_shell' -print 2>/dev/null | head -n 1 | grep -q .");
  expect(make).not.toContain("-print -quit");
  expect(make).not.toContain("-name 'chrome' -o -name 'headless_shell'");
  expect(make).toContain("uvx --no-sources --no-config --isolated --no-managed-python --python-preference only-system --python $(PINNED_PYTHON) --default-index=https://pypi.org/simple playwright==1.61.0 pyee==13.0.1 greenlet==3.5.6 typing-extensions==4.16.0 install chromium");
  expect(make).toContain("test-browser: bundled Chromium install failed");
  expect(make).not.toContain("uvx playwright install");
  expect(read("tests/browser/run.py")).toContain('"SOURCE_DATE_EPOCH": "0"');
  // The fixture server is torn down as a process group: it spawns the demo
  // fleet children, and a bare `terminate()`/`kill()` on the leader alone
  // leaves them running (holding the port, profiles and fleet state) past
  // a failed harness run.
  expect(browser).toContain("start_new_session=True");
  expect(browser).toContain("os.killpg(server.pid, 15)");
  expect(browser).toContain("os.killpg(server.pid, 9)");
  expect(browser).not.toContain("server.terminate()");
  // One timestamp base everywhere: Makefile defaults SOURCE_DATE_EPOCH to 0,
  // matching the `${SOURCE_DATE_EPOCH:-0}` package.json default. A git-derived
  // make default made `make test`/`make run` differ from `bun run test`/`bun start`.
  // An empty env value counts as unset in package.json's `:-0` but as defined for
  // make's `?=`, so the Makefile normalizes empty to 0 explicitly.
  expect(make).toContain("ifeq ($(strip $(SOURCE_DATE_EPOCH)),)");
  expect(make).toContain("export SOURCE_DATE_EPOCH := 0");
  expect(read("src/page.ts")).toContain('sourcemap: "none"');
  // Chunk-reference canonicalization replaces longest names first (like
  // rewrite): a shorter name inside a longer one must not depend on Bun
  // output order for the content-hash name.
  expect(read("src/page.ts")).toContain("[...raw.keys()].sort((a, b) => b.length - a.length || codepoint(a, b))");
  // Ordering is load-bearing: plain prerequisites carry no order under -j, so
  expect(make).toContain("verify: check-bun check-deps check-tools\n\t$(MAKE) check && $(MAKE) validate && $(MAKE) sbom");
  // test-one names a no-match name pattern itself instead of Bun's filter dump,
  // and warns before install that page-building suites need node_modules.
  expect(make).toContain("test-one: no test file matches FILE=");
  expect(make).toContain("node_modules missing; run 'make install' first");
  expect(make).toContain("page-building suites need it");
  // Bare-basename FILE resolves under tests/ instead of a no-match refusal;
  // make clean removes generated gate artifacts (SBOM, browser dirs, gate
  // `.scratch` state), never node_modules.
  expect(make).toContain('test -f "tests/$$f.test.ts"');
  expect(make).toContain("rm -f sbom.cdx.json");
  // Clean removes the whole gate `.scratch/` glob set (suites add shards
  // under names the old name-list never covered: collector-*, scrape-*,
  // test-*, native-telemetry-*, the harness bytecode cache), so a stale
  // shard from a dead suite cannot survive a documented reset.
  expect(make).toContain(".scratch/collector-* .scratch/copies-*");
  expect(make).toContain(".scratch/pycache .scratch/collector-*");
  expect(make).toContain(".scratch/native-telemetry-*");
  expect(make).toContain(".scratch/test-* .scratch/ts-probe*");
  const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };
  // tsc runs via bun (pinned runtime), not its `#!/usr/bin/env node` shebang:
  // Node is undeclared in README/engines, so a bun-only clean clone must not
  // die on a missing Node while the pinned toolchain is present.
  expect(pkg.scripts?.typecheck).toContain("bun --no-env-file node_modules/typescript/bin/tsc --noEmit");
  expect(pkg.scripts?.check).toContain("bun --no-env-file node_modules/typescript/bin/tsc --noEmit");
  for (const name of ["start", "typecheck", "test", "check"] as const) {
    const script = pkg.scripts?.[name] ?? "";
    expect(script).toContain("LC_ALL=C TZ=UTC");
    expect(script).toContain(`SOURCE_DATE_EPOCH=\${SOURCE_DATE_EPOCH:-0}`);
  }
  expect(pkg.scripts?.test).toContain("NODE_ENV=test BUN_ENV=test");
  expect(pkg.scripts?.check).toContain("NODE_ENV=test BUN_ENV=test");
  // Standalone gate legs print their own gate-step time like CI's named
  // steps: a grown `bun run test`/`make test` otherwise shows only inside
  // a CI aggregate line, never in the bare local log that named it.
  expect(pkg.scripts?.typecheck, "typecheck times itself").toContain("gate-step: typecheck");
  expect(pkg.scripts?.test, "test times itself").toContain("gate-step: test");
  expect(make, "make test times itself").toContain("gate-step: test");
  // Every local gate leg that runs a command prints its own gate-step time,
  // so a grown install/test-one/browser/sbom/shell-lint leg shows in the bare
  // log that named it instead of hiding inside a CI aggregate or untimed recipe.
  for (const leg of ["install", "test-one", "test-browser", "sbom", "shell lint"] as const) {
    expect(make, `make ${leg} times itself`).toContain(`gate-step: ${leg}`);
  }
  // Runtime entry points build and serve the page too, so they carry the
  // pinned-bun refusal like check-bun instead of floating on whatever `bun`
  // a bare `bun start`/`bun run demo` resolves.
  for (const name of ["start", "demo"] as const) {
    const script = pkg.scripts?.[name] ?? "";
    expect(script, `${name} refuses a floating bun`).toContain("need bun $p (.bun-version)");
    expect(script, `${name} guards the pin file`).toContain(".bun-version missing or empty; refusing to float the bun version");
  }
  // The gate scripts carried the same float: `make check` refuses a
  // non-pinned bun via check-bun, but a bare `bun run check` (the
  // AGENTS.md pre-commit gate) ran tsc/tests/audit under whatever bun was
  // on PATH, so a wrong-version local pass could still fail CI. Every
  // package.json gate script now carries the start/demo guard, and the
  // test-bearing ones name missing bash like check-tools does.
  for (const name of ["typecheck", "test", "check", "validate", "sbom"] as const) {
    const gate = pkg.scripts?.[name] ?? "";
    expect(gate, `${name} refuses a floating bun`).toContain("need bun $p (.bun-version)");
    expect(gate, `${name} guards the pin file`).toContain(".bun-version missing or empty; refusing to float the bun version");
  }
  for (const name of ["test", "check"] as const) {
    expect(pkg.scripts?.[name], `${name} names missing bash`).toContain("bash not found on PATH; install bash");
  }
  expect(pkg.scripts?.validate).toContain("LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$" + "{SOURCE_DATE_EPOCH:-0}");
  // Bare-clone bun run scripts name make install instead of Script not found.
  expect(pkg.scripts?.typecheck).toContain("run 'make install' first");
  expect(pkg.scripts?.check).toContain("run 'make install' first");
  expect(pkg.scripts?.validate).toContain("run 'make install' first");
  // `bun run test` is the same bare-clone trap: without the guard it ran the
  // suites anyway and failed 23 page-build/vendored suites with resolve noise
  // instead of naming the missing install like check/typecheck/validate do.
  expect(pkg.scripts?.test).toContain("run 'make install' first");
  // bun-run mirrors for the make-only targets: verify chains the guarded
  // check/validate/sbom scripts, sbom/demo name a bare clone like the rest.
  // Each leg carries its own prefix: a leading `LC_ALL=C ... cmd && cmd2`
  // binds the assignments to the first command only, so validate/sbom
  // floated on the host locale/TZ/epoch under a bare `bun run verify`
  // (their own scripts re-pin internally, but the chain must state it).
  // The chain now ends in the `_verify` call so Bun-appended arguments
  // (`bun run verify --help`) attach to the call, not to a closing paren.
  expect(pkg.scripts?.verify).toContain('bun --no-env-file run check "$@"');
  expect(pkg.scripts?.verify).toContain("bun --no-env-file run validate");
  expect(pkg.scripts?.verify).toContain("bun --no-env-file run sbom");
  expect(pkg.scripts?.verify).toContain('_verify "$@"');
  expect(pkg.scripts?.sbom).toContain("run 'make install' first");
  expect(pkg.scripts?.sbom).toContain("rm -f sbom.cdx.json; LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$" + "{SOURCE_DATE_EPOCH:-0} bun --no-env-file scripts/sbom.ts \"$@\"");
  // The SBOM leg is the one artifact-producing build step the epoch pin missed:
  // bare `bun run sbom` (and `make sbom` outside the exported default) floated on
  // the host epoch, so the uploaded inventory differed per runner clock. Both
  // wrappers now carry the same `${SOURCE_DATE_EPOCH:-0}` base as start/test/check;
  // the generator itself stamps no wall time, so the pin is belt-and-braces.
  expect(make).toContain("LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} bun --no-env-file scripts/sbom.ts");
  expect(pkg.scripts?.sbom).toContain("SOURCE_DATE_EPOCH=$" + "{SOURCE_DATE_EPOCH:-0}");
  // `make install` is frozen-only: a frozen failure (lock/`package.json`
  // mismatch or registry error) fails naming the deliberate regen instead
  // of retrying unfrozen, which would exit 0 on drifted packages, rewrite
  // bun.lock unreviewed, and poison CI's install cache (saved under the
  // committed lock's key, filled with the drifted tarballs).
  expect(make).toContain("bun --no-env-file install --frozen-lockfile --registry=https://registry.npmjs.org");
  expect(make).toContain("refusing to drift from bun.lock");
  expect(make).not.toContain("retrying once without --frozen-lockfile");
  // The install rebuilds the tree from empty: a frozen install over an
  // existing `node_modules` never prunes undeclared extras (a stray
  // `@webgpu/types` survived both `--frozen-lockfile` and `--force` in
  // a scratch copy), so without the rm the tree ships a package the
  // lock never named and only the installed-set test above notices.
  expect(make).toContain("\t@rm -rf node_modules\n\t@_t0=$$(date +%s); bun --no-env-file install --frozen-lockfile");
  expect(make).toContain("never prunes undeclared extras");
  expect(pkg.scripts?.sbom).toContain("bun --no-env-file scripts/sbom.ts");
  expect(pkg.scripts?.demo).toContain("run 'make install' first");
  expect(pkg.scripts?.demo).toContain('SORTIE_MANAGER_SORTIE="$PWD/scripts/demo-sortie"');
  // check/test name the check-tools hosts like `make check` does, instead of
  // python3/curl/openssl/git surfacing as a parse 127 or a bare premise failure
  // (git-less: the release guards below SKIP green locally, block in CI).
  for (const name of ["check", "test"] as const) {
    const script = pkg.scripts?.[name] ?? "";
    expect(script, `${name} names python3`).toContain("python3 not found on PATH");
    expect(script, `${name} names curl`).toContain("curl not found on PATH");
    expect(script, `${name} names openssl`).toContain("openssl not found on PATH");
    expect(script, `${name} names git`).toContain("git not found on PATH");
  }
  // `bun run start` is the bare-clone trap `demo` already guarded: without
  // node_modules it started and answered every page 503 Bundle failed
  // naming no install, while `make run` refused via check-deps.
  expect(pkg.scripts?.start).toContain("start: node_modules missing; run 'make install' first");
  // Every package script is a bash command line Bun runs verbatim: an
  // unbalanced brace in `start` shipped green (no gate runs it) and made
  // `bun start`/`make run`/`make demo` die with a bash syntax error, exit 2,
  // before any server code ran. Parse every script, not only the three
  // SHELL_SCRIPTS files the shellcheck leg already covers.
  for (const [name, script] of Object.entries(pkg.scripts ?? {})) {
    const parsed = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
    expect(parsed.status, `package.json script ${name} parses under bash -n: ${parsed.stderr}`).toBe(0);
  }
  // `bun start [OPTIONS]` is documented as the same entry point, so it must
  // forward its arguments (`"$@"`): without it `--help`/`--version` and the
  // history modes are silently swallowed and the server serves instead.
  for (const name of ["start", "demo"] as const) {
    expect(pkg.scripts?.[name], `${name} forwards its arguments`).toContain('bun src/server.ts "$@"');
  }
  // The gate scripts share the tail-append hazard: Bun appends
  // `bun run <gate> <arg>` verbatim, so an argument after a closing subshell
  // was a bash syntax error (exit 2) instead of help, and after a plain
  // command it was silently swallowed. Each gate must end in a plain command
  // or a function call with `"$@"` forwarded to the tool owning the flag.
  expect(pkg.scripts?.test, "test forwards its arguments").toContain('bun --no-env-file test "$@"');
  expect(pkg.scripts?.validate, "validate forwards its arguments").toContain('biome lint --error-on-warnings . "$@"');
  expect(pkg.scripts?.validate, "validate ends in a call").toContain('_validate "$@"');
  expect(pkg.scripts?.sbom, "sbom forwards its arguments").toContain('scripts/sbom.ts "$@"');
  expect(pkg.scripts?.sbom, "sbom ends in a call").toContain('_sbom "$@"');
  expect(pkg.scripts?.check, "check forwards its arguments").toContain('_check "$@"');
  // make-only targets mirrored for the `bun run` instinct: test-one and
  // shellcheck delegate to the Makefile (FILE=/TEST_ARGS= normalization and
  // the SHELL_SCRIPTS list stay single-sourced there), not Script not found.
  expect(pkg.scripts?.["test-one"]).toBe("FILE=$" + "{FILE:-} TEST_ARGS=$" + "{TEST_ARGS:-} make test-one");
  expect(pkg.scripts?.shellcheck).toBe("make shellcheck");
  // test-one forwards TEST_ARGS into its single file, so the fastest loop
  // (one file, one test name) is one command instead of loading all 66 files.
  expect(make).toContain("bun --no-env-file test $$f $(TEST_ARGS)");
  // test-one normalizes tests/text and tests/text.test to the .test.ts file,
  // resolves a bare exact basename (FILE=time) to that one file, and refuses
  // a name matching several files (FILE=fuzz/server-cache substring) naming them.
  expect(make).toContain('tests/*.test) f="$$f.ts"');
  // Bare `FILE=text.test` (no slash, no .ts) normalizes like tests/text.test:
  // `bun test tests/text.test` resolves it, so the documented single-file loop
  // must not refuse the same shorthand as a no-match.
  expect(make).toContain('*.test) f="$$f.ts"');
  expect(make).toContain("matches several test files");
  expect(make).toContain("name one exactly");
  // Bare-clone single-file loop admits the other pure suites before install
  // (verified: frames/session/childenv/termargv pass with no node_modules);
  // page-building suites still refuse naming make install (tested by hand,
  // pinned by the whitelist literal below).
  for (const pure of ["tests/text.test.ts", "tests/frames.test.ts", "tests/session.test.ts", "tests/childenv.test.ts", "tests/termargv.test.ts"]) {
    expect(make, `test-one pre-install whitelist admits ${pure}`).toContain(pure);
  }
  expect(make).toContain("page-building suites need it");
});

// Dates are ISO calendar dates in UTC. v0.3.0 was tagged 2026-12-12 +0800 but
// 2026-12-11 in UTC; the changelog records the UTC date the tag was cut.
test("changelog release dates descend with the versions (same-day releases share a date)", () => {
  const dates = [...read("CHANGELOG.md").matchAll(/^## \[(?!Unreleased)[^\]]+\] - (\d{4}-\d{2}-\d{2})$/gm)].map((m) => m[1]);
  expect(dates.length).toBeGreaterThanOrEqual(3);
  expect([...dates].sort().reverse()).toEqual(dates);
});

// CI is the merge gate, so its own pins are part of the release contract: the
// runner label must not float (ubuntu-latest moves to the next LTS and
// macos-latest moved OS majors under the gate with no commit here), the checkout token must
// not persist into steps that download and run third-party code, a wedged
// job must fail in minutes and a superseded push must cancel. Cancellation
// must not swallow a release-tag run (the tag is the version record the
// git-describe tests assert), and the checkout must carry full history or
// the `git log`/`git tag` walks below silently skip in CI.
test("CI pins its runner, bounds its job, and never persists the checkout token", () => {
  const ci = read(".github/workflows/ci.yml");
  const make = read("Makefile");
  // The matrix `os` value is the runner label (`runs-on: ${{ matrix.os }}`):
  // a separate hand-synced `runs-on` field per leg named the SBOM artifact
  // for one OS while the leg ran on another. Pin the one-field form and
  // refuse the duplicate `include:`/`matrix.runs-on` pair returning.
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
  // Push scoped to the default branch (and release tags): an unscoped
  // push also fires for every PR-branch push, duplicating the
  // pull_request run for the same commit. Tags stay ungated by branch
  // filters so a release tag still runs the gate `git describe` asserts.
  expect(ci).toContain("push:\n    branches: [main]\n    tags:");
  expect(ci).toContain('tags: ["v*"]');
  expect(ci).toContain("pull_request:");
  // Step timeouts bounded, bun cache keyed on lockfile and scoped by arch.
  expect(ci).toContain("timeout-minutes: 5");
  expect(ci).toContain("timeout-minutes: 10");
  expect(ci).toContain("~/.bun/install/cache");
  // Cache key hashes .bun-version too: a Bun bump changes the cache layout
  // while bun.lock may stay identical, and the old key restored a cache
  // written by the previous Bun.
  expect(ci).toContain("hashFiles('bun.lock', '.bun-version', 'Makefile')");
  expect(ci).not.toContain("hashFiles('bun.lock') }}");
  expect(ci).not.toContain("hashFiles('bun.lock', '.bun-version') }}");
  // No restore-keys fallback: a prefix restore on the bun-version hash key
  // would match the previous Bun's cache after a `.bun-version` bump,
  // restoring the old layout under the new Bun — the misread the hash
  // exists to prevent. A lockfile-only change re-downloads once instead.
  expect(ci).not.toContain("restore-keys:");
  expect(ci).toContain("$" + "{{ runner.arch }}-");
  expect(ci).toContain("bun-$" + "{{ runner.os }}-$" + "{{ runner.arch }}-");
  // The install cache saves mid-job via `actions/cache/save`, not the
  // combined action's post-job step (`post-if: success()`): a red gate on a
  // lockfile bump would discard the freshly installed tarballs, so every
  // retry re-downloaded them. The save runs after a successful install
  // (install-deps exit-code output), guarded on the restore's cache-hit
  // and keyed on its primary key; going back to the combined
  // `actions/cache` uses-step (or dropping the save) must fail here. A
  // failed (frozen) install must not save: its blobs include any tarball
  // a mismatch fetch touched, and saving them under the frozen key would
  // poison later exact hits with tarballs the lock never pinned.
  expect(ci).toContain("- name: Save Bun install cache");
  expect(ci).toContain("id: bun-cache-restore");
  expect(ci).toContain("id: install-deps");
  expect(ci).toContain("actions/cache/save@5a3ec84eff668545956fd18022155c47e93e2684 # v4.2.3");
  expect(ci).toContain("steps.install-deps.outputs.exit-code == '0'");
  expect(ci).toContain("steps.bun-cache-restore.outputs.cache-hit != 'true'");
  // CI installs frozen-only (the single frozen recipe below): a
  // package.json/bun.lock mismatch must fail the leg, never self-repair
  // inside it and discard the regenerated lock, leaving a green gate on
  // an unreviewed tree. The step sets MAKE_INSTALL_FROZEN_ONLY and records
  // its exit code; any other value refuses in the Makefile guard.
  expect(ci).toContain('MAKE_INSTALL_FROZEN_ONLY: "1"');
  expect(ci).toContain('echo "exit-code=$' + "{_rc:-0}\" >> \"$GITHUB_OUTPUT\"");
  // The frozen-only guard is one case, not a duplicated recipe: unset/"1"
  // proceed to the single frozen install, any other value refuses instead
  // of silently reading as unfrozen (a typo'd CI value must not reopen drift).
  expect(make).toContain('case "$$MAKE_INSTALL_FROZEN_ONLY" in ""|1)');
  expect(make).toContain("refusing to guess unfrozen");
  expect(make).not.toContain('test "$$MAKE_INSTALL_FROZEN_ONLY" != "1" || { bun --no-env-file install');
  expect(make).toContain("MAKE_INSTALL_FROZEN_ONLY=1 to refuse it");
  expect(ci).toContain("steps.bun-cache-restore.outputs.cache-primary-key");
  expect(ci).not.toContain("uses: actions/cache@");
  // The cache outcome is named in the gate-step vocabulary, key included:
  // the restore action's own line shows no key or wall time, so a cache
  // that never hits reads as cache work beside the Install timing line.
  // Dropping the report step (or its exact/partial/cold distinction) fails.
  expect(ci).toContain("- name: Report Bun install cache outcome");
  expect(ci).toContain("gate-step: bun install cache");
  expect(ci).toContain("exact hit");
  expect(ci).toContain("cold miss");
  expect(ci).toContain("cache-matched-key");
  // A skipped cache save names itself too: the save step's `if:` guard
  // (exact hit) otherwise vanishes from the log, so a cache that never
  // needs saving reads the same as one that never hits.
  expect(ci).toContain("- name: Name the cache-save outcome");
  expect(ci).toContain("SKIP bun install cache save: exact cache hit restored");
  // The gate itself must still be what CI runs: same commands as `make verify`,
  // through make so check-bun/check-deps cannot be skipped by drift.
  expect(ci).toContain("make install");
  expect(ci).toContain("make check");
  expect(ci).toContain("make validate");
  expect(ci).not.toMatch(/- run: bun (?:run|install)\b/);
  // Shellcheck 0.10.0 is one sha256-pinned tarball on both legs: the noble
  // apt pin (0.10.0-2) vanished when its pocket rotated, and the Homebrew
  // install floated, so the legs linted different versions and either could
  // break with no commit here. Relaxing to apt/brew again must fail here.
  // The tarball names are built by the step's OS/arch expressions, so pin its
  // platform fragments and (load-bearing) both sha256 digests: swapping a
  // hash or a platform asset fails here, not at download-verify time. The
  // pairing must be fail-closed — both OS and `runner.arch` named, empty
  // otherwise — or the chained expression hands an unknown arch the x86_64
  // tarball (a changed macOS arch would silently fetch the arm64 one).
  expect(ci).toContain("shellcheck-v0.10.0.$SHELLCHECK_PLATFORM.tar.xz");
  expect(ci).toContain("runner.os == 'Linux' && runner.arch == 'X64' && 'linux.x86_64'");
  expect(ci).toContain("runner.os == 'macOS' && runner.arch == 'ARM64' && 'darwin.aarch64'");
  expect(ci).not.toContain("SHELLCHECK_ARCH");
  expect(ci).not.toContain("SHELLCHECK_HOSTOS");
  // The install step runs on every non-Windows leg (explicit `${{ }}` form,
  // like every sibling step): a bare `if: runner.os != 'Windows'` is parsed
  // as a command-or-action string by YAML/GitHub and can silently skip this
  // blocking lint. Dropping the expression wrapper (or gating to one OS)
  // must fail here, so the unsupported-runner exit below stays reachable.
  expect(ci).toMatch(/- name: Install shellcheck\n\s+#.*\n\s+#.*\n\s+#.*\n\s+#.*\n\s+if: \$\{\{ runner\.os != 'Windows' \}\}/);
  expect(ci).not.toMatch(/^\s+if: runner\.os != 'Windows'\s*$/m);
  // The install step's own version print must name the just-installed
  // binary by full path: GITHUB_PATH takes effect in later steps only, so
  // a bare `shellcheck --version` there resolves the runner image's own
  // unpinned (possibly absent) shellcheck, not the pinned 0.10.0 — the
  // version line that proves the pin would fail or lie about which binary
  // ships. Later steps keep the bare name on the GITHUB_PATH entry.
  expect(ci).toContain('"$RUNNER_TEMP/bin/shellcheck" --version');
  expect(ci).not.toMatch(/(^|\n)[ \t]*shellcheck --version/);
  expect(ci).toContain("6c881ab0698e4e6ea235245f22832860544f17ba386442fe7e9d629f8cbedf87");
  expect(ci).toContain("bbd2f14826328eee7679da7221f2bc3afb011f6a928b848c80c321f6046ddf81");
  expect(ci).toContain("releases/download/v0.10.0/");
  // The pinned-tarball fetch stays on HTTPS/TLS 1.2+ even if a redirect or a
  // future mirror tries to downgrade it: `--proto` gates the first fetch only,
  // `--proto-redir` gates every redirect hop (a 302 to plain HTTP otherwise
  // passes the first-hop check; without it a redirect to http/file would
  // still follow under `-L`); the sha256 check below then only has to
  // prove integrity, not transport.
  expect(ci).toContain("--proto '=https' --proto-redir '=https' --tlsv1.2");
  expect(ci).toContain("sha256sum -c -");
  expect(ci).toContain("shasum -a 256 -c -");
  expect(ci).not.toContain("apt-get");
  expect(ci).not.toContain("brew install");
  expect(ci).not.toContain("shellcheck=0.10.0-2");
  // The timed gate steps carry names (GitHub step history keys on name), and
  // every install/check/validate step prints its wall time so a slow step is
  // visible in the log itself, not only in the hosted UI.
  expect(ci).toContain("- name: Install dependencies");
  expect(ci).toContain("- name: Check (typecheck, test, audit, shell lint)");
  expect(ci).toContain("- name: Validate (Biome lint)");
  expect(ci).toContain("gate-step: install dependencies");
  expect(ci).toContain("gate-step: make check");
  expect(ci).toContain("gate-step: make validate");
  // Every step is named (step history keys on name; an unnamed `uses:`
  // step shows only as its action slug), and the shellcheck install — the
  // one timed-fetch step before the gate steps — prints its wall time via
  // an EXIT trap, so a slow or retrying curl shows in the log on failure
  // too, like the gate-step lines below.
  expect(ci).toContain("- name: Checkout");
  expect(ci).toContain("- name: Set up Bun");
  expect(ci).toContain("- name: Restore Bun install cache");
  expect(ci).toContain("- name: Upload SBOM artifact");
  expect(ci).toContain("trap 'echo \"gate-step: install shellcheck");
  // Timing must fire on failure too: GitHub `run:` steps execute under
  // `bash -e`, so a bare `make check; _rc=$?` exits at the failing make and
  // the gate-step line never prints exactly when it matters. The `|| _rc=$?`
  // guard plus `${_rc:-0}` keeps both the timing line and the failure code.
  expect(ci).toContain("make install || _rc=$?");
  expect(ci).toContain("make check || _rc=$?");
  expect(ci).toContain("make validate || _rc=$?");
  expect(ci).not.toContain("; _rc=$?; echo");
  // Workflow env pins the local gate's locale/timezone/timestamp base, so a
  // runner image default cannot flake the reproducibility suites. The SBOM
  // step runs the generator in CI (see the playwright-pin test above).
  expect(ci).toContain("LC_ALL: C");
  expect(ci).toContain("TZ: UTC");
  expect(ci).toContain('SOURCE_DATE_EPOCH: "0"');
  expect(ci).toContain("- name: SBOM (CycloneDX inventory from the frozen lockfile)");
  expect(ci).toContain("make sbom || _rc=$?");
  // The generated SBOM is uploaded per leg (not discarded with the runner),
  // so a license/inventory drift survives past the job. The `!cancelled()`
  // condition keeps a cancelled run from uploading; `if-no-files-found:
  // error` refuses to pose as a success when the generator wrote nothing.
  // Both steps carry `!cancelled()`: the generator carried only the
  // implicit `success()`, so after a failed gate it was skipped while the
  // upload still ran and errored on the absent file, masking the gate
  // failure behind a misleading upload failure.
  expect(ci).toContain("gate-step: verify bun");
  expect(ci).toContain("_rc=1; }; echo \"gate-step: verify bun");
  expect(ci).toMatch(/- name: SBOM \(CycloneDX inventory from the frozen lockfile\)\n\s+if: \$\{\{ !cancelled\(\) \}\}/);
  expect(ci).toMatch(/- name: Upload SBOM artifact\n\s+uses: actions\/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4\.6\.2\n\s+if: \$\{\{ !cancelled\(\) \}\}/);
  expect(ci).toContain("actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2");
  expect(ci).toContain("if: $" + "{{ !cancelled() }}");
  expect(ci).toContain("sbom-$" + "{{ matrix.os }}");
  expect(ci).toContain("if-no-files-found: error");
  // Re-running a failed leg re-uploads the same per-leg artifact name in
  // the same run; v4 artifacts are immutable, so without `overwrite: true`
  // the evidence upload fails on the re-run path itself. The SBOM is
  // regenerated from the frozen lockfile each attempt, so replacing it
  // cannot mix legs.
  expect(ci).toContain("overwrite: true");
});

// No gate test may pass by silently doing nothing: every early return that
// skips a premise names the skip on stderr, and every prerequisite the suite
// needs (python3/sh/curl/openssl) fails naming the tool. Dropping a SKIP line or
// turning a prerequisite throw back into a bare return fails here.
test("gate skips name themselves; missing prerequisites fail instead of passing silently", () => {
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
  // Every fuzz suite draws its iteration count through fuzzIters, never the
  // raw fuzzEnv spelling: FUZZ_ITERS=0 through fuzzEnv runs zero loops and
  // passes every test in the file having checked nothing (15 of 20 fuzz
  // files did; CI never sets the variable, so the defaults hid it). A new
  // fuzz file reverting to fuzzEnv("FUZZ_ITERS", …) fails here.
  for (const name of readdirSync(join(root, "tests")).filter((n) => /^fuzz-.*\.test\.ts$/.test(n))) {
    const text = readFileSync(join(root, "tests", name), "utf8");
    expect(text, `${name} draws ITERS through fuzzIters`).toContain("fuzzIters(");
    expect(text, `${name} never draws ITERS through fuzzEnv`).not.toContain('fuzzEnv("FUZZ_ITERS"');
  }
  // No non-fuzz test may guard its only assertion behind a nullable
  // logQuery check: a null query then passes having checked nothing (the
  // fuzz files' conditional asserts are oracles over arbitrary inputs,
  // where a null parse is a legitimate outcome; a named query in a unit
  // test is not). `defined(logQuery(…))` fails loudly instead. Sweep every
  // test file so a new guard fails here, not in a green run that asserted
  // nothing. Patterns are built by concatenation so this file's own pin
  // text does not match itself.
  for (const guard of ["q", "bg", "req" + "Only"]) {
    const needle = `if (${guard}) expect(`;
    for (const name of readdirSync(join(root, "tests")).filter((n) => n.endsWith(".test.ts"))) {
      const text = readFileSync(join(root, "tests", name), "utf8");
      expect(text, `${name} never guards an expect behind a nullable logQuery (${guard})`).not.toContain(needle);
    }
  }
});

test("browser harness refuses a typoed TEST_FULL_GRAPHICS and demo-sortie refuses wrapping numerics", () => {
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

// A floating action tag can be retargeted upstream without a commit here.
// Every `uses:` must pin a
// full commit SHA with the version it implements named beside it. Relaxing
// to `@v4`/`@v2` again must fail here, not silently at the next retag.
test("CI pins every action to a full commit SHA", () => {
  const ci = read(".github/workflows/ci.yml");
  const uses = [...ci.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1] ?? "");
  expect(uses.length).toBeGreaterThan(0);
  for (const u of uses) {
    expect(u, u).toMatch(/^[^@\s]+@[0-9a-f]{40}$/);
  }
  expect(ci).not.toMatch(/uses:\s*\S+@v\d+\b/);
  // The actions this workflow uses, at the versions the comments name.
  expect(ci).toContain("actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2");
  expect(ci).toContain("oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0");
  // setup-bun reads `.bun-version` verbatim, so `latest`/`canary` there
  // would float the gate to upstream's current build with no commit
  // here; the verify step refuses any installed version but the exact
  // pin `check-bun` enforces, before `make install` runs.
  expect(ci).toContain("test \"$(bun --version)\" = \"$(cat .bun-version)\"");
  expect(ci).toContain("- name: Verify pinned Bun version");
  expect(read(".bun-version").trim()).toMatch(/^\d+\.\d+\.\d+$/);
  expect(ci).toContain("actions/cache/restore@5a3ec84eff668545956fd18022155c47e93e2684 # v4.2.3");
  expect(ci).toContain("actions/cache/save@5a3ec84eff668545956fd18022155c47e93e2684 # v4.2.3");
  expect(ci).toContain("actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2");
});

// The dotenv ignore must cover every Bun env-file variant while exempting the
// one template the repo actually commits (config.example). Exempting a
// non-existent .env.example leaves that filename committable with real values
// in it and tells contributors to copy a file that is not in the tree.
test(".gitignore covers .env variants and exempts the committed config template", () => {
  const ignore = read(".gitignore");
  expect(ignore).toContain(".env*");
  expect(ignore).toContain("!config.example");
  expect(ignore).not.toContain(".env.example");
  // No stray-file ignore entries: `rejected.` (and its sibling `n`) were
  // empty files created by accident in caa715d, and ignoring the name hid
  // a repeat instead of surfacing the typo that made it. A new ignore line
  // must name a tool's known output (cf. `sbom.cdx.json`), never a bare
  // one-off filename.
  expect(ignore).not.toContain("rejected.");
  expect(ignore).not.toMatch(/^n$/m);
  expect(read("config.example")).toContain("SORTIE_MANAGER_PORT=");
});

// config.example is a copy-the-lines template, so its values must be loadable
// verbatim (placeholders for paths aside) and must state the code defaults:
// a template value the validator rejects, or one README and the code disagree
// on, leaves the operator configuring from memory instead of the file.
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
  // The profiles-dir placeholder stays commented: copying config.example
  // verbatim must load the homedir default, never create and use the
  // placeholder path under another user's home.
  expect(template).not.toMatch(/^SORTIE_MANAGER_PROFILES_DIR=/m);
  expect(cfg.profilesDir).toBe(join(homedir(), ".config", "sortie-manager", "profiles"));
  // The template names every runtime key loadConfig accepts, and no other
  // SORTIE_MANAGER_* key: a key added to the validator without the template
  // (or the reverse) is exactly the drift the README table guards against.
  // Assert the full set the validator accepts (the five active lines above plus
  // the commented optional block), not a subset: the previous check listed only
  // the always-on keys, so dropping an optional key from either side passed.
  for (const key of [
    "SORTIE_MANAGER_PORT=", "SORTIE_MANAGER_SORTIE=", "SORTIE_MANAGER_INTERVAL=",
    "SORTIE_MANAGER_PROFILES_DIR=", "#XDG_CONFIG_HOME=",
    "SORTIE_MANAGER_NOMAD=", "SORTIE_MANAGER_OTLP_TOKEN=", "SORTIE_MANAGER_HISTORY=",
    "SORTIE_MANAGER_HISTORY_WATCH=", "SORTIE_MANAGER_ALERT_ROUTES=",
    "SORTIE_MANAGER_MAX_MACHINES=", "SORTIE_MANAGER_MAX_TTL_SECONDS=",
  ]) expect(template, `config.example names ${key}`).toContain(key);
  // XDG_CONFIG_HOME stays commented while PROFILES_DIR is set above it:
  // an active XDG line beside an active PROFILES_DIR is ignored, so an
  // operator editing only the XDG path silently keeps the old profiles
  // dir (the template's own comment names that precondition).
  expect(template).not.toMatch(/^XDG_CONFIG_HOME=/m);
  // No other SORTIE_MANAGER_* key is named: a retired key left in the template
  // would be silently ignored by loadConfig only until startup aborts on it.
  const named = new Set([...template.matchAll(/SORTIE_MANAGER_[A-Z_]+/g)].map((m) => m[0]));
  expect([...named].sort()).toEqual([
    "SORTIE_MANAGER_ALERT_ROUTES", "SORTIE_MANAGER_HISTORY", "SORTIE_MANAGER_HISTORY_WATCH",
    "SORTIE_MANAGER_INTERVAL", "SORTIE_MANAGER_MAX_MACHINES", "SORTIE_MANAGER_MAX_TTL_SECONDS",
    "SORTIE_MANAGER_NOMAD", "SORTIE_MANAGER_OTLP_TOKEN", "SORTIE_MANAGER_PORT",
    "SORTIE_MANAGER_PROFILES_DIR", "SORTIE_MANAGER_SORTIE",
  ]);
});

// The OTLP ingest secret is the one runtime secret with no stated source:
// docs/agents.md must name how to generate and rotate it (plus config.example),
// and must never carry a real-looking value. A secret whose generation is
// undocumented gets set from memory (short, reused across environments).
test("OTLP token docs name generation and rotation, template names the placeholder only", () => {
  const agents = read("docs/agents.md");
  expect(agents).toContain("SORTIE_MANAGER_OTLP_TOKEN");
  expect(agents).toContain("openssl rand -base64 32");
  expect(agents).toMatch(/restart/i);
  const template = read("config.example");
  expect(template).toContain("openssl rand -base64 32");
  expect(template).toContain("SORTIE_MANAGER_OTLP_TOKEN=<43-to-128-base64url-characters>");
});

// Reproducibility: Bun's chunk hash is path-dependent (same source from a
// different checkout gets different chunk names and a different bare-hash
// preload table), so buildPage renames every chunk to a content hash over
// canonical text. Prove it end to end through the real server: build the
// page in a child process from a foreign cwd under a hostile locale/TZ/
// timestamp/env, and again from the repo under pinned values, and require
// byte-identical HTML, assets and compressed wire variants. Vary the
// checkout path itself too (a copy under a different-length tmp path,
// buildPage imported from there), or an absolute-path leak into the bundle
// passes unseen when only cwd changes. A regression here (a path, timestamp
// or ambient env leaking into the bundle, or a compressor embedding the
// wall clock) fails the check gate instead of silently shipping a
// different page per host.
test("page build is reproducible across cwd, locale, timezone and timestamp base", () => {
  // Serialized into the child: boot a server on an ephemeral port, fetch the
  // document and every chunk it references, print them base64. The schema doc
  // is the fake sortie's, spelled out so the child needs no spawn of its own.
  const child = `
    const { startServer } = await import(${JSON.stringify(join(root, "src/server.ts"))});
    const { parseSchema } = await import(${JSON.stringify(join(root, "src/sortie.ts"))});
    const schema = parseSchema({ version: "9.9.9", commands: [
      { name: "run", args: [{ name: "--backend", enum: ["grok", "ssh"] }] },
      { name: "doctor", args: [{ name: "--profile", enum: ["gauntlet", "shell"] }] },
    ]});
    // Port 0 picks a free port, but the Host allow-list is built from cfg.port,
    // so probe once, stop, and rebind the concrete port (as tests/server.test.ts).
    const probe = startServer({ port: 0, sortie: "sortie", intervalS: 2, profilesDir: ${JSON.stringify(join(root, ".scratch", "repro-profiles"))} }, schema, "tok");
    const p = probe.port;
    await probe.stop(true);
    const srv = startServer({ port: p, sortie: "sortie", intervalS: 2, profilesDir: ${JSON.stringify(join(root, ".scratch", "repro-profiles"))} }, schema, "tok");
    const h = { cookie: "sortie_manager=tok" };
    const html = await (await fetch("http://127.0.0.1:" + p + "/", { headers: { ...h, "accept-encoding": "identity" } })).text();
    const refs = [...new Set([...html.matchAll(/\\/(chunk-[A-Za-z0-9_-]+\\.(?:js|css))/g)].map((m) => m[1]))].sort();
    // Fetch the wire bytes, not fetch().text()/arrayBuffer(): Bun's fetch
    // transparently decompresses gzip/zstd/br, so an Accept-Encoding fetch
    // would compare decompressed identity bytes and a timestamp embedded
    // in the gzip header (or any compressor drift) would pass unseen.
    // curl sends the header verbatim and returns the encoded body. Async
    // spawn, not spawnSync: the server runs in this same process, and a
    // synchronous child wait would stall its event loop until the child
    // times out (curl never gets a reply).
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
  // The wire comparison is vacuous unless each encoding was really served:
  // require the named content-encoding and a body shorter than identity,
  // and pin the gzip header mtime (bytes 4-7) to zero so a compressor that
  // starts embedding the wall clock fails instead of passing on identity.
  for (const [name, byEnc] of Object.entries(pinned.assets)) {
    const identity = Buffer.from(defined(byEnc.identity).split("|")[1] ?? "", "base64");
    // Above COMPRESS_MIN_BYTES (1024, src/assets.ts) variants must exist and
    // shrink the body; at or below it assetResponse serves identity bytes for
    // every encoding, and the byte-identical comparison above still pins them.
    // (The document now also refs sub-1 KB shared chunks via the insights deps
    // modulepreloads, so size alone no longer implies compressible.)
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
  // Checkout-path leg: the same src/+web/ copied under a different-length
  // tmp path (node_modules symlinked, as in a second clone pointing at one
  // install) must build byte-identical output. cwd alone does not exercise
  // `import.meta.dir`-relative entrypoints, which is where Bun embeds them.
  const alt = mkdtempSync(join(tmpdir(), "sortie-manager-alt-checkout-"));
  try {
    cpSync(join(root, "codepoint.ts"), join(alt, "codepoint.ts"));
    cpSync(join(root, "defined.ts"), join(alt, "defined.ts"));
    cpSync(join(root, "instant.ts"), join(alt, "instant.ts"));
    cpSync(join(root, "invisible.ts"), join(alt, "invisible.ts"));
    cpSync(join(root, "grapheme.ts"), join(alt, "grapheme.ts"));
    cpSync(join(root, "launchlimits.ts"), join(alt, "launchlimits.ts"));
    cpSync(join(root, "pct.ts"), join(alt, "pct.ts"));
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
    // buildPage emits `./chunk-…` refs; the server rewrites them absolute
    // (pageHtml in src/server.ts). Apply the same rewrite before comparing,
    // or the alt leg differs from the served document by prefix alone.
    const altServed = altBuilt.html
      .replaceAll('href="./chunk-', 'href="/chunk-')
      .replaceAll('src="./chunk-', 'src="/chunk-')
      .replaceAll('href="./fonts/', 'href="/fonts/')
      .replaceAll('href="./b612-', 'href="/b612-');
    const entryChunk = /src="\/(chunk-[A-Za-z0-9_-]+\.js)"/.exec(altServed)?.[1];
    // Mirror pageHtml's insertions: entry at high priority; the lanes chunk (the lazy
    // import whose bytes carry the #map-view panel) and the insights chunk (whose bytes
    // carry the "Needs attention" card, plus its full static closure — from- and
    // side-effect imports, transitively) beside it at low priority.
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
      // Mirror src/server.ts: hints are emitted in codepoint order, not
      // Bun.build chunk-discovery order (see the server comment).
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
    // pinned.assets holds only chunks the served HTML references; buildPage
    // also emits lazily-loaded chunks. Require every referenced chunk present
    // byte-identical in the alt build, and every alt chunk content-named.
    for (const name of Object.keys(pinned.assets)) {
      const identity = Buffer.from(defined(defined(pinned.assets[name]).identity).split("|")[1] ?? "", "base64");
      expect(altBuilt.assets[name], `alt-checkout ${name}`).toBe(identity.toString("base64"));
    }
    for (const name of Object.keys(altBuilt.assets)) expect(name, `alt chunk ${name}`).toMatch(/^chunk-[0-9a-f]{8}\.(js|css)$/);
    // No absolute checkout path may leak into any built byte: decode every
    // asset and font and scan the bytes (a hash-shape check over the base64
    // would pass any content). Latin-1 keeps binary fonts byte-aligned.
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

// Pin every passing tsconfig boolean strictness flag (false where stricter) plus
// useDefineForClassFields to prevent silent regressions like non-strict JS emit or catch
// variables widening to any. The strict sub-flags are pinned individually too, so
// dropping `strict` cannot silently reopen them (each verified passing; the tree
// passes all of them). Pin isolatedDeclarations with declaration and noErrorTruncation
// to catch implicit export types and truncated errors. Exclude
// noPropertyAccessFromIndexSignature (463 errors, mostly index-signature env/fixture
// reads) and checkJs/allowJs (TS5053: allowJs cannot combine with isolatedDeclarations).
// skipLibCheck is pinned false (the tree passes full lib checking since the
// duplicate GPU declarations went; AGENTS.md: never loosen it back on).
// Leave emit-only and non-strict flags unpinned
// (declarationMap, emitBOM, preserveConstEnums, …).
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
  // `scripts/sbom.ts` is a shipped entry point (`make sbom`): typecheck it
  // under the same strict flags instead of leaving it unchecked.
  expect((tsconfig as { include?: unknown }).include, "tsconfig include covers scripts").toEqual(["src", "web", "tests", "scripts"]);
});

test("git attributes pin LF everywhere", () => { const g = read(".git" + "attributes"); expect(g).toContain("text=auto eol=lf"); });

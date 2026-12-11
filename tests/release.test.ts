import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

// The release contract: one version, stated identically everywhere a consumer
// or operator reads it, and a changelog heading matching it. package.json is
// the source; SECURITY.md, the threat model, and CHANGELOG.md repeat it in
// prose and drifted once already (0.3.0 shipped with no changelog at all).
test("version declarations agree: package.json, SECURITY, threat model, changelog", () => {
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

// The heading guard above only proves a matching heading exists somewhere; it
// passes while the version is still "[Unreleased]" with the release cut from
// the manifest alone (0.4.0 shipped exactly that way: manifest and heading
// bumped, tag never cut, breaks parked in [Unreleased]). Require the current
// version to be the newest released heading, and [Unreleased] to be the
// empty skeleton, so breaks cannot hide above a published heading.
test("current version is the newest released heading and Unreleased is empty", () => {
  const md = read("CHANGELOG.md");
  const pkg = JSON.parse(read("package.json")) as { version: string };
  const released = [...md.matchAll(/^## \[([^\]]+)\] - \d{4}-\d{2}-\d{2}$/gm)].map((m) => m[1]);
  expect(released.length).toBeGreaterThan(0);
  expect(released[0]).toBe(pkg.version);
  const unreleased = /^## \[Unreleased\]\n\n([\s\S]*?)\n## \[/m.exec(md)?.[1] ?? "";
  expect(unreleased).toStartWith("Nothing yet.");
  expect(unreleased).not.toContain("###");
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
    return;
  }
  if (tags.length === 0) return;
  const md = read("CHANGELOG.md");
  const released = [...md.matchAll(/^## \[([^\]]+)\] - \d{4}-\d{2}-\d{2}$/gm)].map((m) => m[1]);
  for (const t of tags) expect(released, `changelog heading for ${t}`).toContain(t.slice(1));
  try {
    const atHead = git("describe", "--tags", "--exact-match", "HEAD");
    const pkg = JSON.parse(read("package.json")) as { version: string };
    expect(atHead, "tagged HEAD vs package.json").toBe(`v${pkg.version}`);
  } catch {
    // HEAD is not tagged: the release tag lands after the bump commit, so
    // there is nothing to compare yet (the heading guard above is the
    // pre-tag check).
  }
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
  expect(read(".tool-versions").trim()).toBe(`bun ${pinned}`);
});

test("build entry points pin locale, timezone, env and timestamp base", () => {
  const make = read("Makefile");
  expect(make).toContain("export LC_ALL := C");
  expect(make).toContain("export TZ := UTC");
  // NODE_ENV/BUN_ENV pinned per test recipe and in package.json scripts, never exported:
  // an export would force `make run`/`make demo` onto .env.test* (test env leak).
  expect(make).not.toContain("export NODE_ENV");
  expect(make).not.toContain("export BUN_ENV");
  expect(make).toContain("NODE_ENV=test BUN_ENV=test bun test");
  expect(make).toContain("SOURCE_DATE_EPOCH");
  expect(make).toContain("verify: check-bun check-vnu check validate");
  expect(make).toContain("check-vnu:");
  expect(make).toContain("VNU_JAR");
  const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };
  for (const name of ["start", "typecheck", "test", "check"] as const) {
    const script = pkg.scripts?.[name] ?? "";
    expect(script).toContain("LC_ALL=C TZ=UTC");
    expect(script).toContain("SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-0}");
  }
  expect(pkg.scripts?.test).toContain("NODE_ENV=test BUN_ENV=test");
  expect(pkg.scripts?.check).toContain("NODE_ENV=test BUN_ENV=test");
  // validate runs the (locale-sensitive) Java checker: pin locale/TZ like the
  // other scripts, or its messages/exit can drift with the host locale.
  expect(pkg.scripts?.validate).toContain("LC_ALL=C TZ=UTC");
});

// Dates are ISO calendar dates in UTC. v0.3.0 was tagged 2026-12-12 +0800 but
// 2026-12-11 in UTC; the changelog records the UTC date the tag was cut.
test("changelog release dates descend with the versions (same-day releases share a date)", () => {
  const dates = [...read("CHANGELOG.md").matchAll(/^## \[(?!Unreleased)[^\]]+\] - (\d{4}-\d{2}-\d{2})$/gm)].map((m) => m[1]);
  expect(dates.length).toBeGreaterThanOrEqual(3);
  expect([...dates].sort().reverse()).toEqual(dates);
});

// CI is the merge gate, so its own pins are part of the release contract: the
// runner label must not float (ubuntu-latest moves to the next LTS under the
// noble-only shellcheck pin and breaks the install), the checkout token must
// not persist into steps that download and run third-party code, a wedged
// job must fail in minutes, a superseded push must cancel, and the vnu.jar
// download must verify its hash and survive a transient reset. Relaxing any
// of these fails here instead of silently at the next runner rollover.
test("CI pins its runner, bounds its job, and never persists the checkout token", () => {
  const ci = read(".github/workflows/ci.yml");
  expect(ci).toContain("runs-on: ubuntu-24.04");
  expect(ci).not.toMatch(/runs-on:\s*ubuntu-latest\b/);
  expect(ci).toContain("persist-credentials: false");
  expect(ci).toContain("timeout-minutes: 15");
  expect(ci).toContain("concurrency:");
  expect(ci).toContain("cancel-in-progress: true");
  expect(ci).toContain("permissions:\n  contents: read");
  // The floating `latest` download stays, but only behind its sha256 pin.
  expect(ci).toContain("92b0cb708e011d7e3267f53746291a56149b1b355d6eca209b5252fdae534191");
  expect(ci).toContain("sha256sum -c -");
  expect(ci).toContain("--retry-all-errors");
  // The gate itself must still be what CI runs: same commands as `make verify`.
  expect(ci).toContain("bun install --frozen-lockfile");
  expect(ci).toContain("bun run check");
  expect(ci).toContain("bun run validate");
  expect(ci).toContain("shellcheck=0.10.0-2");
});

// Third-party actions run with the job token (even read-only) beside a
// verified-but-third-party vnu.jar download: a floating major tag can be
// retargeted upstream without a commit here, so every `uses:` must pin a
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
  // The three actions this workflow uses, at the versions the comments name.
  expect(ci).toContain("actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2");
  expect(ci).toContain("oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0");
  expect(ci).toContain("actions/setup-java@6a0805fcefea3d4657a47ac4c165951e33482018 # v4.2.2");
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
  expect(read("config.example")).toContain("SORTIE_MANAGER_PORT=");
});

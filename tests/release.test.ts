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
  expect(make).toContain("export NODE_ENV := test");
  expect(make).toContain("export BUN_ENV := test");
  expect(make).toContain("SOURCE_DATE_EPOCH");
  expect(make).toContain("verify: check-bun check validate");
  const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };
  for (const name of ["start", "typecheck", "test", "check"] as const) {
    const script = pkg.scripts?.[name] ?? "";
    expect(script).toContain("LC_ALL=C TZ=UTC");
    expect(script).toContain("SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-0}");
  }
  expect(pkg.scripts?.test).toContain("NODE_ENV=test BUN_ENV=test");
  expect(pkg.scripts?.check).toContain("NODE_ENV=test BUN_ENV=test");
});

// Dates are ISO calendar dates in UTC. v0.3.0 was tagged 2026-12-12 +0800 but
// 2026-12-11 in UTC; the changelog records the UTC date the tag was cut.
test("changelog release dates descend with the versions (same-day releases share a date)", () => {
  const dates = [...read("CHANGELOG.md").matchAll(/^## \[(?!Unreleased)[^\]]+\] - (\d{4}-\d{2}-\d{2})$/gm)].map((m) => m[1]);
  expect(dates.length).toBeGreaterThanOrEqual(3);
  expect([...dates].sort().reverse()).toEqual(dates);
});

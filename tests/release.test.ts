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

// Dates are ISO calendar dates in UTC. v0.3.0 was tagged 2026-12-12 +0800 but
// 2026-12-11 in UTC; the changelog records the UTC date the tag was cut.
test("changelog release dates descend with the versions (same-day releases share a date)", () => {
  const dates = [...read("CHANGELOG.md").matchAll(/^## \[(?!Unreleased)[^\]]+\] - (\d{4}-\d{2}-\d{2})$/gm)].map((m) => m[1]);
  expect(dates.length).toBeGreaterThanOrEqual(3);
  expect([...dates].sort().reverse()).toEqual(dates);
});

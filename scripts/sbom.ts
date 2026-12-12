#!/usr/bin/env bun
/**
 * Emit a CycloneDX 1.6 SBOM from `bun.lock` (no network, no extra
 * tool). `make sbom` writes `sbom.cdx.json`; the output is untracked
 * so it cannot drift from the lockfile it was generated from. Direct
 * devDependencies carry the `development` scope; the PEP 723
 * Playwright pin in `tests/browser/run.py` (never in `bun.lock`)
 * carries `excluded`. Aliased `@types/three` transitives record
 * their `@types/stats.js` target as a property.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

const pkg = JSON.parse(read("package.json")) as {
  name: string;
  version: string;
  license?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const devDirect = new Set(Object.keys(pkg.devDependencies ?? {}));
const aliased = ["@dimforge/rapier3d-compat", "@tweenjs/tween.js", "fflate", "meshoptimizer"];

function licenseFor(name: string): string {
  const base = name.startsWith("@biomejs/cli-")
    ? "@biomejs/biome"
    : name.startsWith("@typescript/typescript-")
      ? "typescript"
      : aliased.includes(name)
        ? "@types/stats.js"
        : name;
  try {
    const j = JSON.parse(read(`node_modules/${base}/package.json`)) as { license?: unknown };
    if (typeof j.license === "string" && j.license) return j.license;
  } catch {
    // No install yet: NOASSERTION beats inventing a license id.
  }
  return "NOASSERTION";
}

const purl = (name: string, version: string) => `pkg:npm/${name.replace("@", "%40")}@${version}`;

interface Component {
  type: string;
  name: string;
  version: string;
  licenses: { expression?: string; license?: { id: string } }[];
  purl: string;
  bomRef: string;
  scope?: string;
  hashes?: { alg: string; content: string }[];
  properties?: { name: string; value: string }[];
}

const components: Component[] = [];
for (const line of read("bun.lock").split("\n")) {
  const m = /^ {4}"([^"]+)": \["([^"]+@[^"]+)", .*?, "(sha512-[^"]+)"\]/.exec(line);
  if (!m) continue;
  const [, key, resolved, integrity] = m as unknown as [string, string, string, string];
  const at = resolved.lastIndexOf("@");
  const rName = resolved.slice(0, at);
  const lic = licenseFor(key);
  const c: Component = {
    type: "library",
    name: key,
    version: resolved.slice(at + 1),
    licenses: lic.includes(" OR ") ? [{ expression: lic }] : [{ license: { id: lic } }],
    purl: purl(key, resolved.slice(at + 1)),
    bomRef: purl(key, resolved.slice(at + 1)),
    hashes: [{ alg: "SHA-512", content: integrity.slice(7) }],
  };
  if (devDirect.has(key)) c.scope = "development";
  if (rName !== key) c.properties = [{ name: "aliased-to", value: rName }];
  components.push(c);
}
const pw = /playwright==([0-9][^"'\s\]]*)/.exec(read("tests/browser/run.py"))?.[1];
if (pw) {
  components.push({
    type: "library",
    name: "playwright",
    version: pw,
    licenses: [{ license: { id: "Apache-2.0" } }],
    purl: `pkg:pypi/playwright@${pw}`,
    bomRef: `pkg:pypi/playwright@${pw}`,
    scope: "excluded",
    properties: [{ name: "test-harness", value: "tests/browser/run.py (PEP 723)" }],
  });
}
components.sort((a, b) => a.bomRef.localeCompare(b.bomRef));

const sbom = {
  bomFormat: "CycloneDX",
  specVersion: "1.6",
  version: 1,
  metadata: {
    component: {
      type: "application",
      name: pkg.name,
      version: pkg.version,
      licenses: [{ license: { id: pkg.license ?? "NOASSERTION", name: pkg.license ?? "NOASSERTION" } }],
      purl: `pkg:npm/${pkg.name}@${pkg.version}`,
      bomRef: `pkg:npm/${pkg.name}@${pkg.version}`,
    },
    tools: [{ name: "scripts/sbom.ts", version: "1" }],
  },
  components,
};
const out = process.argv[2] ?? join(root, "sbom.cdx.json");
writeFileSync(out, `${JSON.stringify(sbom, null, 2)}\n`);
process.stdout.write(`sbom: ${components.length} components -> ${out}\n`);

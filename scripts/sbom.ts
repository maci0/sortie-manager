#!/usr/bin/env bun
/**
 * Emits a deterministic CycloneDX 1.6 SBOM from `bun.lock` offline.
 * Never overwrites existing output (`O_EXCL`). Dev-only packages (incl. transitives) and
 * PEP 723 pins in `tests/browser/run.py` get `scope: "excluded"` (with `cdx:npm:package:development`
 * or `test-harness` properties). Aliased `@types/three` transitives record `aliased-to` and
 * the target's `purl`, keeping `bom-ref` keyed by lock key for uniqueness. Lockfile `sha512-<b64>`
 * converts to 128-char hex; non-SPDX licenses (`UNLICENSED`, `NOASSERTION`) use `license.name`.
 */
import { closeSync, constants, fsyncSync, openSync, readFileSync, utimesSync, writeSync } from "node:fs";
import { codepoint } from "../codepoint.ts";
import { expandSeparator, rawArgv, suggestedFlag } from "../src/argv.ts";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "..");
// Fatal UTF-8 decoding strips BOM and rejects invalid bytes.
const read = (...parts: string[]) => new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(root, ...parts)));

// CLI: --help/--version exit 0 before reading files; invalid args print usage to stderr and exit 2.
const SBOM_HELP = `sbom: CycloneDX 1.6 inventory from bun.lock (no network)

Usage: bun scripts/sbom.ts [OPTIONS] [output]
       make sbom                  (same entry point, writes sbom.cdx.json)

Options:
  -h, --help       Print this help to stdout and exit 0
  -V, --version    Print the version to stdout and exit 0

Arguments:
  output           Output path (default sbom.cdx.json in the repo root)

Exit codes: 0 ok/help/version · 1 runtime failure · 2 usage error.
The status line goes to stdout; errors go to stderr.
Effects: read-only except writing the one inventory file. An existing
output file is never overwritten: remove it first
(make clean removes the default sbom.cdx.json).
Examples:
  bun scripts/sbom.ts                      (writes sbom.cdx.json)
  bun scripts/sbom.ts /path/to/out.json
`;
const sbomArgs = expandSeparator(rawArgv(), process.argv.slice(2));
// Sync writeSync ignores EPIPE on closed pipes without triggering Bun's async uncaught trace.
function cliWrite(fd: number, text: string): void {
  try { writeSync(fd, text); } catch (e) {
    if (!(typeof e === "object" && e !== null && "code" in e && (e as { code: unknown }).code === "EPIPE")) throw e;
  }
}
if (sbomArgs.length === 1 && (sbomArgs[0] === "-h" || sbomArgs[0] === "--help")) {
  cliWrite(1, SBOM_HELP);
  process.exit(0);
}
if (sbomArgs.length === 1 && (sbomArgs[0] === "-V" || sbomArgs[0] === "--version")) {
  cliWrite(1, "sbom 1\n");
  process.exit(0);
}
if (sbomArgs[0]?.startsWith("-") && !(sbomArgs[0] === "-h" || sbomArgs[0] === "--help" || sbomArgs[0] === "-V" || sbomArgs[0] === "--version")) {
  const eq = (sbomArgs[0].startsWith("--help=") || sbomArgs[0].startsWith("--version=")) ? sbomArgs[0].slice(0, sbomArgs[0].indexOf("=")) : null;
  const first = sbomArgs[0] ?? "";
  const near = suggestedFlag(first, ["--help", "--version", "-h", "-V"]);
  cliWrite(2, eq ? `sbom: ${eq} takes no value\n${SBOM_HELP}` : `sbom: unknown argument: ${sbomArgs[0]}${near ? ` (did you mean ${near}?)` : ""}\n${SBOM_HELP}`);
  process.exit(2);
}
if (sbomArgs.length > 1) {
  const known = sbomArgs[0] === "-h" || sbomArgs[0] === "--help" || sbomArgs[0] === "-V" || sbomArgs[0] === "--version";
  cliWrite(2, known ? `sbom: ${sbomArgs[0]} takes no other arguments\n${SBOM_HELP}` : `sbom: unexpected argument: ${sbomArgs[1]}\n${SBOM_HELP}`);
  process.exit(2);
}

// An empty path is a usage error (exit 2), not a failed write to "" (exit 1).
if (sbomArgs.length === 1 && sbomArgs[0] === "") {
  cliWrite(2, `sbom: output path must not be empty\n${SBOM_HELP}`);
  process.exit(2);
}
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
  const base = aliased.includes(name) ? "@types/stats.js" : name;
  let j: { license?: unknown };
  try {
    j = JSON.parse(read("node_modules", base, "package.json")) as { license?: unknown };
  } catch {
    // Direct `bun scripts/sbom.ts` bypasses check-deps; fail instead of emitting NOASSERTION.
    cliWrite(2, `sbom: cannot read node_modules/${base}/package.json; run 'make install' first\n`);
    process.exit(1);
  }
  if (typeof j.license === "string" && j.license) return j.license;
  // Missing license indicates partial/pruned install; fail rather than fabricating NOASSERTION.
  cliWrite(2, `sbom: node_modules/${base}/package.json carries no license; refusing to emit a partial-read inventory (re-run 'make install' from a clean tree)\n`);
  process.exit(1);
}

const purl = (name: string, version: string) => `pkg:npm/${name.replace("@", "%40")}@${version}`;

// Convert lockfile `sha512-<base64>` to 128-char hex; fail if decoded length !== 64.
function sha512Hex(integrity: string): string {
  const b64 = integrity.slice(7);
  const bytes = Uint8Array.fromBase64(b64, { lastChunkHandling: "strict" });
  if (bytes.length !== 64) {
    cliWrite(2, `sbom: sha512 integrity for a locked package decodes to ${bytes.length} bytes, expected 64; lockfile shape changed, refusing to emit a partial inventory\n`);
    process.exit(1);
  }
  return bytes.toHex();
}

// Non-SPDX placeholders (`UNLICENSED`, `NOASSERTION`) go in `name`; SPDX IDs go in `id`.
function licenseChoice(lic: string): { license: { id?: string; name?: string } } {
  return lic === "UNLICENSED" || lic === "NOASSERTION" ? { license: { name: lic } } : { license: { id: lic } };
}

interface Component {
  type: string;
  name: string;
  version: string;
  licenses: { expression?: string; license?: { id?: string; name?: string } }[];
  purl: string;
  "bom-ref": string;
  scope?: "excluded";
  hashes?: { alg: string; content: string }[];
  properties?: { name: string; value: string }[];
}

const components: Component[] = [];
const lock = Bun.JSONC.parse(read("bun.lock")) as { packages?: Record<string, unknown> };
const lockEntries = lock && typeof lock === "object" && lock.packages && typeof lock.packages === "object" && !Array.isArray(lock.packages)
  ? Object.entries(lock.packages)
  : [];
const pkgLines = lockEntries.length;
const devOnly = new Set<string>();
{
  const graph = new Map<string, string[]>();
  for (const [key, entry] of lockEntries) {
    if (!Array.isArray(entry)) continue;
    const meta = entry[2];
    const depNames: string[] = [];
    if (meta && typeof meta === "object") {
      const m = meta as { dependencies?: Record<string, unknown>; optionalDependencies?: Record<string, unknown> };
      if (m.dependencies && typeof m.dependencies === "object") depNames.push(...Object.keys(m.dependencies));
      if (m.optionalDependencies && typeof m.optionalDependencies === "object") depNames.push(...Object.keys(m.optionalDependencies));
    }
    graph.set(key, depNames);
  }
  const queue = [...devDirect].filter((n) => graph.has(n));
  const seen = new Set(queue);
  while (queue.length) {
    const cur = queue.pop() ?? "";
    for (const next of graph.get(cur) ?? []) {
      if (!seen.has(next) && graph.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  for (const name of seen) if (!Object.hasOwn(pkg.dependencies ?? {}, name)) devOnly.add(name);
}
for (const [key, entry] of lockEntries) {
  // Malformed entries skip here and fail the component count check below.
  if (!Array.isArray(entry)) continue;
  const resolved = typeof entry[0] === "string" ? entry[0] : "";
  const integrity = typeof entry[3] === "string" ? entry[3] : "";
  if (!resolved.includes("@") || !integrity.startsWith("sha512-")) continue;
  const at = resolved.lastIndexOf("@");
  const rName = resolved.slice(0, at);
  const lic = licenseFor(key);
  const c: Component = {
    type: "library",
    name: key,
    version: resolved.slice(at + 1),
    licenses: lic.includes(" OR ") ? [{ expression: lic }] : [licenseChoice(lic)],
    purl: purl(rName, resolved.slice(at + 1)),
    "bom-ref": purl(key, resolved.slice(at + 1)),
    hashes: [{ alg: "SHA-512", content: sha512Hex(integrity) }],
  };
  const properties: Component["properties"] = [];
  if (devOnly.has(key)) {
    c.scope = "excluded";
    properties.push({ name: "cdx:npm:package:development", value: "true" });
  }
  if (rName !== key) properties.push({ name: "aliased-to", value: rName });
  if (properties.length) c.properties = properties;
  components.push(c);
}
// Parse all PEP 723 `name==version` pins from `tests/browser/run.py` (unmapped -> NOASSERTION).
const pwPins = [...read("tests/browser/run.py").matchAll(/"([A-Za-z0-9._-]+)==([0-9][^"'\s\]]*)"/g)].map(
  (m) => ({ name: m[1] ?? "", version: m[2] ?? "" }),
);
const pwLicenses: Record<string, string> = {
  playwright: "Apache-2.0",
  pyee: "MIT",
  greenlet: "MIT AND PSF-2.0",
  "typing-extensions": "PSF-2.0",
};
if (!pwPins.length) {
  cliWrite(2, "sbom: tests/browser/run.py has no pinned packages in its inline metadata, refusing to emit a partial inventory\n");
  process.exit(1);
}
for (const pin of pwPins) {
  const lic = pwLicenses[pin.name] ?? "NOASSERTION";
  components.push({
    type: "library",
    name: pin.name,
    version: pin.version,
    licenses: lic.includes(" AND ") || lic.includes(" OR ") ? [{ expression: lic }] : [licenseChoice(lic)],
    purl: `pkg:pypi/${pin.name}@${pin.version}`,
    "bom-ref": `pkg:pypi/${pin.name}@${pin.version}`,
    scope: "excluded",
    properties: [{ name: "test-harness", value: "tests/browser/run.py (PEP 723)" }],
  });
}
if (components.length !== pkgLines + pwPins.length) {
  cliWrite(2,
    `sbom: parsed ${components.length - pwPins.length} of ${pkgLines} bun.lock packages (expected ${pkgLines + pwPins.length} with PEP 723 pins); lockfile shape changed, refusing to emit a partial inventory\n`,
  );
  process.exit(1);
}
// Locale-independent sort (codepoint, never localeCompare).
components.sort((a, b) => codepoint(a["bom-ref"], b["bom-ref"]));

const sbom = {
  bomFormat: "CycloneDX",
  specVersion: "1.6",
  version: 1,
  metadata: {
    component: {
      type: "application",
      name: pkg.name,
      version: pkg.version,
      licenses: [licenseChoice(pkg.license ?? "NOASSERTION")],
      purl: `pkg:npm/${pkg.name}@${pkg.version}`,
      "bom-ref": `pkg:npm/${pkg.name}@${pkg.version}`,
    },
    // Record Bun version for reproducible rebuilds; omit timestamps/paths.
    tools: [
      { name: "scripts/sbom.ts", version: "1" },
      { name: "bun", version: Bun.version },
    ],
  },
  components,
};
const out = sbomArgs[0] ?? join(root, "sbom.cdx.json");
try {
  // Atomic O_EXCL create + file/dir fsync for crash safety without clobbering or following symlinks.
  const fd = openSync(out, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    writeSync(fd, `${JSON.stringify(sbom, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    const dfd = openSync(dirname(out), constants.O_RDONLY);
    try { fsyncSync(dfd); } finally { closeSync(dfd); }
  } catch { /* dir fsync unsupported; file fsync stands */ }
  // Pin mtime to SOURCE_DATE_EPOCH (invalid/unset/out-of-Date-range -> 0) for reproducible CI zips.
  const epochRaw = process.env.SOURCE_DATE_EPOCH;
  const parsed = epochRaw !== undefined && /^\d+$/.test(epochRaw) ? Number(epochRaw) : 0;
  const epoch = Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 8640000000000 ? parsed : 0;
  const stamp = new Date(epoch * 1000);
  utimesSync(out, stamp, stamp);
} catch (e) {
  const detail = e instanceof Error ? e.message : String(e);
  cliWrite(2, `sbom: cannot write ${out}: ${detail}\n`);
  process.exit(1);
}
cliWrite(1, `sbom: ${components.length} components -> ${out}\n`);

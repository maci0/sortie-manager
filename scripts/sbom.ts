#!/usr/bin/env bun
/**
 * Emits a CycloneDX 1.6 SBOM from `bun.lock`, without network or extra tools.
 * `make sbom` writes `sbom.cdx.json`; the file is untracked so that it cannot
 * drift from the lockfile. An existing output is never overwritten (`wx`, like
 * `MetricHistory.backup()`): an old inventory would read as current, and a
 * symlink at the output path would have its target replaced.
 *
 * A package reached only through devDependencies, transitives included, has the
 * scope `excluded` (CycloneDX's value for non-runtime components) and the npm
 * taxonomy's property `cdx:npm:package:development`. The PEP 723 pins in
 * `tests/browser/run.py`, which are not in `bun.lock`, have `excluded` and a
 * `test-harness` property.
 *
 * package.json's overrides alias runtime dependencies of `@types/three` to
 * `@types/stats.js`. Such an entry records its target in the property
 * `aliased-to` and carries the target's purl: `pkg:npm/fflate@0.17.4` would name
 * a tarball that was never resolved (0.17.4 is the version of `@types/stats.js`),
 * and scanners would report the CVEs of the real fflate for a types-only
 * download. `bom-ref` stays keyed by the lock key, because it must be unique and
 * the four aliased keys and `@types/stats.js` itself share one purl.
 *
 * Integrity in the lockfile is `sha512-<base64>`; CycloneDX wants hex, 128
 * characters for SHA-512. A license string that is no SPDX identifier
 * (`UNLICENSED`, `NOASSERTION`) goes into the license's `name`: as an `id` it
 * makes strict validators reject the whole BOM.
 */
import { closeSync, constants, fsyncSync, openSync, readFileSync, utimesSync, writeSync } from "node:fs";
import { codepoint } from "../codepoint.ts";
import { expandSeparator, rawArgv, suggestedFlag } from "../src/argv.ts";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "..");
// Fatal UTF-8 that drops a BOM, like the other JSON readers here: a BOM kept as U+FEFF
// makes `JSON.parse` fail on a package.json saved by some editors, and a lossy read would
// replace invalid bytes in the lockfile without a word.
const read = (...parts: string[]) => new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(root, ...parts)));

// Same CLI as the server and the sortie stand-ins: help and version go to stdout with exit 0
// before any file is read, anything else is a usage error with help on stderr and exit 2. The
// one optional argument is the output path.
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
// Bun reports EPIPE on process.stdout and process.stderr asynchronously, as an uncaught stack
// trace with exit 1. A synchronous writeSync lets a closed pipe be ignored, so the exit codes
// hold; any other write error propagates.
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
// The usage line names the actual problem, as the server's parser does: a known flag followed
// by something is not an "unknown argument", and a second positional names itself.
if (sbomArgs[0]?.startsWith("-") && !(sbomArgs[0] === "-h" || sbomArgs[0] === "--help" || sbomArgs[0] === "-V" || sbomArgs[0] === "--version")) {
  // An unknown flag is named before a second positional, `--help=x` names the flag that takes no
  // value, and a near miss (`--hlep`, `-v`) suggests the flag that was meant.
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
    // `make sbom` runs check-deps first, but `bun scripts/sbom.ts` is a documented way in too. On a
    // clone without an install it must not write an inventory with NOASSERTION on every component.
    cliWrite(2, `sbom: cannot read node_modules/${base}/package.json; run 'make install' first\n`);
    process.exit(1);
  }
  if (typeof j.license === "string" && j.license) return j.license;
  // A package without a license field points at a pruned or partial install. Refuse it: the
  // lockfile names the package, so NOASSERTION would be invented.
  cliWrite(2, `sbom: node_modules/${base}/package.json carries no license; refusing to emit a partial-read inventory (re-run 'make install' from a clean tree)\n`);
  process.exit(1);
}

const purl = (name: string, version: string) => `pkg:npm/${name.replace("@", "%40")}@${version}`;

// `sha512-<base64>` from bun.lock as the 128 hex characters of CycloneDX's `hash-content`. A value
// that is not exactly 64 bytes means that the lockfile format changed: fail the whole inventory.
function sha512Hex(integrity: string): string {
  const b64 = integrity.slice(7);
  const bytes = Uint8Array.fromBase64(b64, { lastChunkHandling: "strict" });
  if (bytes.length !== 64) {
    cliWrite(2, `sbom: sha512 integrity for a locked package decodes to ${bytes.length} bytes, expected 64; lockfile shape changed, refusing to emit a partial inventory\n`);
    process.exit(1);
  }
  return bytes.toHex();
}

// A string that is no SPDX identifier (`UNLICENSED`, `NOASSERTION`) goes into `name`, everything
// else into `id`. Callers put compound expressions into the `expression` field themselves.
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
  // An entry of unexpected form is skipped here and fails the count check below, so a changed
  // lockfile format cannot give a plausible SBOM with components missing.
  if (!Array.isArray(entry)) continue;
  const resolved = typeof entry[0] === "string" ? entry[0] : "";
  const integrity = typeof entry[3] === "string" ? entry[3] : "";
  if (!resolved.includes("@") || !integrity.startsWith("sha512-")) continue;
  const at = resolved.lastIndexOf("@");
  const rName = resolved.slice(0, at);
  const lic = licenseFor(key);
  // An aliased key (`fflate` → `@types/stats.js@0.17.4`) has the purl of its target and the
  // bom-ref of its key: see the header.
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
// Every `name==version` pin in the inline metadata, so that a transitive added there
// (pyee, greenlet, typing-extensions) cannot be missing here. The licenses are the SPDX ids or
// expressions those pins ship. A pin without an entry in the map is still listed, as NOASSERTION.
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
// Codepoint order: localeCompare follows the locale of the host (ICU), and `bun scripts/sbom.ts`
// runs without the LC_ALL=C of the gates, so one lockfile could sort differently per host.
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
    // The runtime that parsed the lockfile, so that a rebuild knows which one to use. No time,
    // host or path: they would break byte equality.
    tools: [
      { name: "scripts/sbom.ts", version: "1" },
      { name: "bun", version: Bun.version },
    ],
  },
  components,
};
const out = sbomArgs[0] ?? join(root, "sbom.cdx.json");
// A runtime failure (unwritable path, missing input) is one line on stderr and exit 1, not a stack
// trace: scripts read the exit codes above, and a trace shows host paths.
try {
  // Fsync the file and its directory before reporting success, like `MetricHistory.backup()`: after a
  // power loss a torn or empty inventory would otherwise pass for the artifact of record.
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
  } catch { /* directory fsync unsupported here; the file fsync stands, like history backup */ }
  // The mtime is SOURCE_DATE_EPOCH, because CI packs this file into a zip that reads its entry times
  // from the filesystem: with the write time, two builds of one lockfile would give different zips. An
  // unset, empty or invalid (non-numeric, negative, unsafe) value counts as 0, like the wrappers'
  // `${SOURCE_DATE_EPOCH:-0}`, and does not fail a valid inventory.
  const epochRaw = process.env.SOURCE_DATE_EPOCH;
  const parsed = epochRaw !== undefined && /^\d+$/.test(epochRaw) ? Number(epochRaw) : 0;
  // Safe-integer seconds can still exceed the Date range in ms (±8.64e15). utimesSync would then throw
  // on an Invalid Date after the write.
  const epoch = Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 8640000000000 ? parsed : 0;
  const stamp = new Date(epoch * 1000);
  utimesSync(out, stamp, stamp);
} catch (e) {
  const detail = e instanceof Error ? e.message : String(e);
  cliWrite(2, `sbom: cannot write ${out}: ${detail}\n`);
  process.exit(1);
}
cliWrite(1, `sbom: ${components.length} components -> ${out}\n`);

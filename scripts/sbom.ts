#!/usr/bin/env bun
/**
 * Emit a CycloneDX 1.6 SBOM from `bun.lock` (no network, no extra
 * tool). `make sbom` writes `sbom.cdx.json`; the output is untracked
 * so it cannot drift from the lockfile it was generated from. The
 * write refuses to clobber (`wx`, like `history backup()`): a stale
 * inventory reads as current and a symlink at the output path would
 * otherwise overwrite its target. Remove the old file first. A
 * package reached only through devDependencies carries the
 * `development` scope (its transitives included, so scanners do not
 * treat dev-only platform binaries as required); the PEP 723 pins in
 * `tests/browser/run.py` (never in `bun.lock`) carry `excluded`. Aliased `@types/three` transitives record
 * their `@types/stats.js` target as a property and carry the
 * target's purl: the lock key names the aliased-away package
 * (e.g. `fflate`), so a `pkg:npm/fflate@0.17.4` purl would invent a
 * real tarball that was never resolved (0.17.4 is `@types/stats.js`'s
 * version, and scanners would flag the real fflate's CVEs against a
 * types-only download). `bomRef` stays keyed by the lock key: it is
 * the per-component unique id, and the five aliased keys plus the
 * real `@types/stats.js` entry must not collide on one bomRef.
 * Lock integrity is `sha512-<base64>`; CycloneDX hash content must
 * be hex (128 chars for SHA-512), so each value is decoded and
 * re-encoded, refusing any that is not exactly 64 bytes. Likewise a
 * non-SPDX license string (`UNLICENSED`, `NOASSERTION`) is emitted
 * as a license `name`, never an `id`: `id` must be a valid SPDX
 * identifier or strict validators reject the whole BOM.
 */
import { closeSync, constants, fsyncSync, openSync, readFileSync, utimesSync, writeSync } from "node:fs";
import { codepoint } from "../codepoint.ts";
import { expandSeparator, rawArgv } from "../src/cli.ts";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Explicit UTF-8, fatal and BOM-tolerant like every other JSON boundary here
// (`src/nomad.ts`, `src/server.ts` version reads): `readFileSync(..., "utf8")` kept a
// BOM as U+FEFF so `JSON.parse` died on an editor-saved package.json, and silently
// replaced invalid bytes in the lockfile instead of refusing it. The per-package
// license read below refuses an unreadable installed package (naming
// `make install`) instead of falling back to NOASSERTION on a throw.
const read = (...parts: string[]) => new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(root, ...parts)));

// Same CLI map as the server and the sortie stand-ins: help/version to
// stdout exit 0 before any file is read; anything else is usage exit 2
// with help on stderr. The one optional argument is the output path.
const SBOM_HELP = `sbom — CycloneDX 1.6 inventory from bun.lock (no network)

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
// A closed pipe surfaces EPIPE: through process.stdout/stderr Bun reports
// it asynchronously as an uncaught stack trace with exit 1. Write the CLI
// text with synchronous writeSync instead, swallowing EPIPE only (exit
// codes stand); any other write error propagates.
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
// Usage lines name the actual problem (like the server parser): a known
// flag with trailing garbage is not an "unknown argument", and a second
// positional names itself rather than the valid first one.
if (sbomArgs[0]?.startsWith("-") && !(sbomArgs[0] === "-h" || sbomArgs[0] === "--help" || sbomArgs[0] === "-V" || sbomArgs[0] === "--version")) {
  // An unknown flag is named before a second positional: `--bogus extra`
  // blames the bogus flag, not the (valid) extra. `=`-joined help/version
  // likewise name the flag handed a value, like the server parser. A
  // near-miss (`--hlep`, `-v`) suggests the intended flag, like the
  // server parser's `suggestedFlag`.
  const eq = (sbomArgs[0].startsWith("--help=") || sbomArgs[0].startsWith("--version=")) ? sbomArgs[0].slice(0, sbomArgs[0].indexOf("=")) : null;
  const first = sbomArgs[0] ?? "";
  const near = first.toLowerCase() === "-v" ? "-V" : ["--help", "--version"].find((k) => {
    const a = first.toLowerCase();
    const d = (x: string, y: string): number => {
      let prev = Array.from({ length: y.length + 1 }, (_, i) => i);
      for (let i = 1; i <= x.length; i++) {
        const cur = [i];
        for (let j = 1; j <= y.length; j++) cur.push(Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + (x[i - 1] === y[j - 1] ? 0 : 1)));
        prev = cur;
      }
      return prev[y.length] ?? 99;
    };
    return d(a, k) <= Math.max(1, Math.floor(k.length / 3));
  });
  cliWrite(2, eq ? `sbom: ${eq} takes no value\n${SBOM_HELP}` : `sbom: unknown argument: ${sbomArgs[0]}${near ? ` (did you mean ${near}?)` : ""}\n${SBOM_HELP}`);
  process.exit(2);
}
if (sbomArgs.length > 1) {
  const known = sbomArgs[0] === "-h" || sbomArgs[0] === "--help" || sbomArgs[0] === "-V" || sbomArgs[0] === "--version";
  cliWrite(2, known ? `sbom: ${sbomArgs[0]} takes no other arguments\n${SBOM_HELP}` : `sbom: unexpected argument: ${sbomArgs[1]}\n${SBOM_HELP}`);
  process.exit(2);
}

// An empty output names itself as usage exit 2, not a runtime write
// failure against an empty path (exit 1, `cannot write : ENOENT`): the
// value was supplied and is invalid, like the server's empty destination.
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
  const base = name.startsWith("@biomejs/cli-")
    ? "@biomejs/biome"
    : name.startsWith("@typescript/typescript-")
      ? "typescript"
      : new Set(aliased).has(name)
        ? "@types/stats.js"
        : name;
  let j: { license?: unknown };
  try {
    j = JSON.parse(read("node_modules", base, "package.json")) as { license?: unknown };
  } catch {
    // A direct `bun scripts/sbom.ts` on a bare clone (no `make install`)
    // must not exit 0 with a plausible inventory stamping NOASSERTION on
    // every locked component: `make sbom` gates this with check-deps, but
    // the generator is the documented direct entry point too, so it names
    // the missing install itself instead of shipping a wrong artifact.
    cliWrite(2, `sbom: cannot read node_modules/${base}/package.json; run 'make install' first\n`);
    process.exit(1);
  }
  if (typeof j.license === "string" && j.license) return j.license;
  // An installed package with no license field is also an unreadable
  // inventory input (a pruned or partial install): refusing beats
  // inventing NOASSERTION for a package the lockfile names.
  cliWrite(2, `sbom: node_modules/${base}/package.json carries no license; refusing to emit a partial-read inventory (re-run 'make install' from a clean tree)\n`);
  process.exit(1);
}

const purl = (name: string, version: string) => `pkg:npm/${name.replace("@", "%40")}@${version}`;

// `sha512-<base64>` (bun.lock integrity) -> 128-char hex (CycloneDX
// `hash-content` pattern ^[a-fA-F0-9]{128}$ for SHA-512). A value that
// does not decode to exactly 64 bytes is a lockfile-shape change: fail
// the whole inventory rather than emit a non-conforming hash.
function sha512Hex(integrity: string): string {
  const b64 = integrity.slice(7);
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  if (bytes.length !== 64) {
    cliWrite(2, `sbom: sha512 integrity for a locked package decodes to ${bytes.length} bytes, expected 64; lockfile shape changed, refusing to emit a partial inventory\n`);
    process.exit(1);
  }
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// A license string that is no SPDX id (`UNLICENSED`, `NOASSERTION`)
// travels as `name` only (`id` must be a valid SPDX identifier);
// a bare id-shaped value the tree actually emits (MIT, Apache-2.0,
// OFL-1.1, …) keeps `id`. Compound expressions are handled by the
// callers via the `expression` field.
function licenseChoice(lic: string): { license: { id?: string; name?: string } } {
  return lic === "UNLICENSED" || lic === "NOASSERTION" ? { license: { name: lic } } : { license: { id: lic } };
}

interface Component {
  type: string;
  name: string;
  version: string;
  licenses: { expression?: string; license?: { id?: string; name?: string } }[];
  purl: string;
  bomRef: string;
  scope?: string;
  hashes?: { alg: string; content: string }[];
  properties?: { name: string; value: string }[];
}

const components: Component[] = [];
let pkgLines = 0;
// Dev-only reachability over the locked dependency graph: seed with
// the direct devDependencies and walk each locked package's declared
// dependencies, so a transitive reachable only through dev tooling
// (Biome/TypeScript platform binaries, type-only packages) still
// carries the `development` scope instead of reading as required.
// The graph comes from the `dependencies` each lock entry echoes;
// an alias target keeps its own entry and scope.
const devOnly = new Set<string>();
{
  const graph = new Map<string, string[]>();
  // `\r?\n`: a CRLF checkout (editor on Windows before eol=lf lands) would
  // glue `\r` onto every lock entry and refuse a well-formed lockfile.
  for (const line of read("bun.lock").split(/\r?\n/)) {
    const gm = /^ {4}"([^"]+)": \[/.exec(line);
    if (!gm) continue;
    const depNames = [...line.matchAll(/"(?:optionalD|d)ependencies": \{([^}]*)\}/g)].flatMap((dm) =>
      [...(dm[1] ?? "").matchAll(/"([^"]+)":/g)].map((nm) => nm[1] ?? "")
    );
    graph.set(gm[1] ?? "", depNames);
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
for (const line of read("bun.lock").split(/\r?\n/)) {
  // Count every package entry before the integrity shape is tested, so a
  // lockfile-format change that drops the sha512 shape fails here (naming
  // the mismatch) instead of emitting a plausible SBOM with silently
  // missing components and exit 0.
  if (/^ {4}"[^"]+": \[/.test(line)) pkgLines++;
  const m = /^ {4}"([^"]+)": \["([^"]+@[^"]+)", .*?, "(sha512-[^"]+)"\]/.exec(line);
  if (!m) continue;
  const [, key = "", resolved = "", integrity = ""] = m;
  const at = resolved.lastIndexOf("@");
  const rName = resolved.slice(0, at);
  const lic = licenseFor(key);
  // Aliased lock keys (`fflate` → `@types/stats.js@0.17.4`) carry the
  // resolved target's identity in purl, never the key's: see the header
  // note. bomRef stays keyed (unique per lock entry); sorting below is
  // by bomRef, so aliased entries keep their key order.
  const c: Component = {
    type: "library",
    name: key,
    version: resolved.slice(at + 1),
    licenses: lic.includes(" OR ") ? [{ expression: lic }] : [licenseChoice(lic)],
    purl: purl(rName, resolved.slice(at + 1)),
    bomRef: purl(key, resolved.slice(at + 1)),
    hashes: [{ alg: "SHA-512", content: sha512Hex(integrity) }],
  };
  if (devOnly.has(key)) c.scope = "development";
  if (rName !== key) c.properties = [{ name: "aliased-to", value: rName }];
  components.push(c);
}
// PEP 723 harness pins: read every `name==version` pin from the inline
// metadata instead of hardcoding playwright, so the inventory cannot
// silently omit a pinned transitive (pyee/greenlet/typing-extensions)
// the day it is added. Licenses are the SPDX ids those pins ship
// (playwright Apache-2.0; pyee MIT; greenlet MIT AND PSF-2.0 as an
// expression; typing-extensions PSF-2.0) — a pin added here without a
// map entry still emits (NOASSERTION) rather than vanishing, and the
// count guard below fails if the regex stops matching the metadata.
const pwPins = [...read("tests/browser/run.py").matchAll(/"([A-Za-z0-9._-]+)==([0-9][^"'\s\]]*)"/g)].map(
  (m) => ({ name: m[1] ?? "", version: m[2] ?? "" }),
);
const pwLicenses: Record<string, string> = {
  playwright: "Apache-2.0",
  pyee: "MIT",
  greenlet: "MIT AND PSF-2.0",
  "typing-extensions": "PSF-2.0",
};
for (const pin of pwPins) {
  const lic = pwLicenses[pin.name] ?? "NOASSERTION";
  components.push({
    type: "library",
    name: pin.name,
    version: pin.version,
    licenses: lic.includes(" AND ") || lic.includes(" OR ") ? [{ expression: lic }] : [licenseChoice(lic)],
    purl: `pkg:pypi/${pin.name}@${pin.version}`,
    bomRef: `pkg:pypi/${pin.name}@${pin.version}`,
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
// Codepoint order, not localeCompare: a bare `bun scripts/sbom.ts` carries
// no LC_ALL=C/TZ=UTC pin, and localeCompare follows the runtime default
// locale (ICU), so the same lockfile could sort differently per host. A
// plain `<` comparison is locale-free, matching the probe-card ordering
// rule in src/probes.ts.
components.sort((a, b) => codepoint(a.bomRef, b.bomRef));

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
      bomRef: `pkg:npm/${pkg.name}@${pkg.version}`,
    },
    // Buildinfo: the pinned runtime that parsed the lockfile, so a rebuild
    // names the toolchain it must reproduce (Bun.version, the parsed
    // `bun.lock`; no timestamp/host/path — those would break byte equality).
    tools: [
      { name: "scripts/sbom.ts", version: "1" },
      { name: "bun", version: Bun.version },
    ],
  },
  components,
};
const out = sbomArgs[0] ?? join(root, "sbom.cdx.json");
// A runtime failure (unwritable path, missing input) is a clean one-line
// stderr message plus exit 1, never a Bun stack trace: scripts key on the
// declared 0/1/2 map, and the trace leaks host paths and source layout.
try {
  // Fsync file and parent dir before reporting success, like `MetricHistory.backup()`:
  // `writeFileSync` returned to the OS buffer cache, so a power loss right after a
  // successful `make sbom` could leave a torn/zero-length inventory that CI then
  // uploaded as the artifact of record. `wx` stays refuse-overwrite.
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
  // Normalize mtime to SOURCE_DATE_EPOCH (unset/empty defaults to 0, matching
  // the `${SOURCE_DATE_EPOCH:-0}` wrappers): file bytes are already time-free,
  // but CI uploads this file as an artifact zip whose entry mtime is read from
  // the filesystem, so two builds of the same lockfile packaged different zip
  // bytes per runner clock. A bare `bun scripts/sbom.ts` once left the write
  // time here, reproducing that leak through a direct invocation. An invalid
  // (non-numeric, negative, unsafe) epoch falls back to 0 rather than failing
  // an otherwise valid inventory, like the wrappers' belt-and-braces pin.
  const epochRaw = process.env.SOURCE_DATE_EPOCH;
  const parsed = epochRaw !== undefined && /^\d+$/.test(epochRaw) ? Number(epochRaw) : 0;
  // Safe-integer seconds can still overflow the Date range once scaled to ms
  // (past ±8.64e15 ms): the stamp would read Invalid Date and utimesSync would
  // throw after the write, failing an otherwise valid inventory over the very
  // value meant to fall back to 0.
  const epoch = Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 8640000000000 ? parsed : 0;
  const stamp = new Date(epoch * 1000);
  utimesSync(out, stamp, stamp);
} catch (e) {
  const detail = e instanceof Error ? e.message : String(e);
  cliWrite(2, `sbom: cannot write ${out}: ${detail}\n`);
  process.exit(1);
}
cliWrite(1, `sbom: ${components.length} components -> ${out}\n`);

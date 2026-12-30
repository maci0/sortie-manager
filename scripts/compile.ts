#!/usr/bin/env bun
/**
 * Compiles `sortie-manager` into one native AOT executable with Bun 1.5
 * (`Bun.build` with `compile: { aot: true, trim, disallowCodeGenerationFromStrings: "strict" }`).
 *
 * The browser bundle (`buildPage()`), the fonts, `xterm.css` and the allowed `@novnc/novnc`
 * modules go into one embedded zstd-19 pack, so the binary runs without `web/`, `node_modules/`
 * or `package.json`. Bun's AOT trimmer removes the bundler, transpiler, JIT and CLI from it.
 *
 * Bun's AOT compiler builds for the host only, and `functionSource: false` needs it. `--target` builds
 * without both: the bundle runs in Bun's interpreter and JIT. Trimming and the strict block on code
 * from strings stay. `verifyMachO` checks a Mac file; `bun-linux-x64` is the same build in a form that
 * a Linux host can run.
 */
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { codepoint } from "../codepoint.ts";
import { expandSeparator, rawArgv, suggestedFlag } from "../src/argv.ts";
import { NOVNC_MODULE, NOVNC_ROOT } from "../src/desktop.ts";
import { packEmbeddedAssets } from "../src/embedded.ts";
import { buildPage } from "../src/page.ts";
import { verifyMachO } from "./macho.ts";

const root = join(import.meta.dir, "..");
const TARGETS = ["bun-darwin-arm64", "bun-linux-x64"] as const;
const HELP = `compile: build sortie-manager as a single Bun 1.5 executable

Usage: bun scripts/compile.ts [OPTIONS] [output]
       make build                 (same entry point, writes dist/sortie-manager)
       make build-macos           (--target=bun-darwin-arm64)

Options:
  --target=TARGET  Build for ${TARGETS.join(" or ")} on any host, without AOT
                   (default: AOT for this host)
  -h, --help       Print this help to stdout and exit 0
  -V, --version    Print the version to stdout and exit 0

Arguments:
  output           Output binary path (default dist/sortie-manager,
                   with a target dist/sortie-manager-<os>-<arch>)

Exit codes: 0 ok/help/version · 1 build failure · 2 usage error.
`;

function cliWrite(fd: number, text: string): void {
  try {
    writeSync(fd, text);
  } catch (e) {
    if (!(typeof e === "object" && e !== null && "code" in e && (e as { code: unknown }).code === "EPIPE")) throw e;
  }
}

let args = expandSeparator(rawArgv(), process.argv.slice(2));
const target = TARGETS.find((t) => args[0] === `--target=${t}`);
if (target) args = args.slice(1);
else if (args[0] === "--target" || args[0]?.startsWith("--target=")) {
  cliWrite(2, `compile: --target takes ${TARGETS.map((t) => `--target=${t}`).join(" or ")}\n${HELP}`);
  process.exit(2);
}
if (args.length === 1 && (args[0] === "-h" || args[0] === "--help")) {
  cliWrite(1, HELP);
  process.exit(0);
}
if (args.length === 1 && (args[0] === "-V" || args[0] === "--version")) {
  cliWrite(1, "compile 1\n");
  process.exit(0);
}
const FLAGS = ["--help", "--version", "-h", "-V"];
const known = FLAGS.includes(args[0] ?? "");
if (args[0]?.startsWith("-") && !known) {
  const eq = ["--help", "--version"].find((f) => args[0]?.startsWith(`${f}=`));
  const near = suggestedFlag(args[0], [...FLAGS, "--target"]);
  cliWrite(2, eq ? `compile: ${eq} takes no value\n${HELP}` : `compile: unknown argument: ${args[0]}${near ? ` (did you mean ${near}?)` : ""}\n${HELP}`);
  process.exit(2);
}
if (args.length > 1) {
  cliWrite(2, known ? `compile: ${args[0]} takes no other arguments\n${HELP}` : `compile: unexpected argument: ${args[1]}\n${HELP}`);
  process.exit(2);
}
if (args.length === 1 && args[0] === "") {
  cliWrite(2, `compile: output path must not be empty\n${HELP}`);
  process.exit(2);
}

const out = resolve(args[0] ?? join(root, "dist", target ? target.replace("bun", "sortie-manager") : "sortie-manager"));
const pkg = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await Bun.file(join(root, "package.json")).bytes())) as { version?: unknown };
if (typeof pkg.version !== "string" || !pkg.version) {
  cliWrite(2, "compile: package.json carries no usable version\n");
  process.exit(1);
}
const version = pkg.version;

const page = await buildPage();

const fonts = new Map<string, Uint8Array>(page.fonts);
const fontsDir = join(root, "web", "fonts");
for (const file of readdirSync(fontsDir).filter((f) => f.endsWith(".woff2")).sort(codepoint)) {
  if (!fonts.has(file)) fonts.set(file, await Bun.file(join(fontsDir, file)).bytes());
}
const xtermCss = await Bun.file(join(root, "web", "xterm.css")).bytes();
const novncPkg = new TextDecoder("utf-8", { fatal: true }).decode(await Bun.file(join(NOVNC_ROOT, "package.json")).bytes());
const novncVersion = novncPkg.match(/"version":\s*"([^"]+)"/)?.[1] ?? "unknown";
const novnc = new Map<string, Uint8Array>();
const walkNovnc = async (rel: string): Promise<void> => {
  const dir = join(NOVNC_ROOT, ...rel.split("/"));
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => codepoint(a.name, b.name))) {
    const next = `${rel}/${entry.name}`;
    if (entry.isDirectory()) await walkNovnc(next);
    else if (entry.isFile() && NOVNC_MODULE.test(`/novnc/${next}`)) {
      novnc.set(next, await Bun.file(join(dir, entry.name)).bytes());
    }
  }
};
for (const top of ["core", "vendor"]) await walkNovnc(top);

const flight = new Map<string, Uint8Array>();
const flightDir = join(root, "flight", "dist");
for (const file of ["index.html", "flight.css", "boot.js", "flight.js", "flight_bg.wasm"].sort(codepoint)) {
  const f = Bun.file(join(flightDir, file));
  if (await f.exists()) flight.set(file, await f.bytes());
}

const packed = packEmbeddedAssets({
  html: page.html,
  assets: page.assets,
  fonts,
  xtermCss,
  novncVersion,
  novnc,
  flight,
});

const stage = mkdtempSync(join(tmpdir(), "sortie-manager-aot-"));
try {
  const packFile = join(stage, "assets.zst");
  writeFileSync(packFile, packed);
  const embeddedPath = join(root, "src", "embedded.ts");
  const embeddedSrc = readFileSync(embeddedPath, "utf8");
  const stubRe = /\/\* __EMBEDDED_STUB_START__ \*\/[\s\S]*\/\* __EMBEDDED_STUB_END__ \*\//;
  if (!stubRe.test(embeddedSrc)) throw new Error("src/embedded.ts stub markers missing");
  const replacedSrc = embeddedSrc.replace(
    stubRe,
    [
      `import packPath from ${JSON.stringify(packFile)} with { type: "file" };`,
      "export const IS_EMBEDDED: boolean = true;",
      `export const EMBEDDED_VERSION: string | null = ${JSON.stringify(version)};`,
      "let cached: Promise<EmbeddedAssets> | null = null;",
      "export function loadEmbeddedAssets(): Promise<EmbeddedAssets | null> {",
      "  cached ??= Bun.file(packPath).bytes().then(unpackEmbeddedPack);",
      "  return cached;",
      "}",
    ].join("\n"),
  );

  mkdirSync(dirname(out), { recursive: true });
  const result = await Bun.build({
    entrypoints: [join(root, "src", "server.ts")],
    minify: true,
    sourcemap: "none",
    compile: {
      outfile: out,
      ...(target ? { target } : { aot: true, functionSource: false }),
      trim: { log: true },
      disallowCodeGenerationFromStrings: "strict",
      autoloadDotenv: true,
    },
    plugins: [
      {
        name: "embed-prebuilt-assets",
        setup(build) {
          build.onLoad({ filter: /[/\\]src[/\\]embedded\.ts$/ }, () => ({
            contents: replacedSrc,
            loader: "ts",
          }));
        },
      },
    ],
  });
  for (const log of result.logs) {
    const level = log.level === "error" ? 2 : 1;
    if (log.level === "error" || log.message.startsWith("compile.trim:")) cliWrite(level, `${log.message}\n`);
  }
  if (!result.success) process.exit(1);
  if (target === "bun-darwin-arm64") {
    const signed = verifyMachO(await Bun.file(out).bytes());
    cliWrite(1, `compile: arm64 Mach-O, ${signed.adhoc ? "ad hoc " : ""}signature "${signed.identifier}" matches (${signed.pages} pages)\n`);
  }
  const sizeMiB = (Bun.file(out).size / (1024 * 1024)).toFixed(1);
  const packKiB = (packed.byteLength / 1024).toFixed(1);
  cliWrite(1, `compile: sortie-manager ${version} (${sizeMiB} MiB, embedded pack ${packKiB} KiB) -> ${out}\n`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}

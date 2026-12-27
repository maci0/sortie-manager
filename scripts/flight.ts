#!/usr/bin/env bun
/**
 * Builds the experimental Flight deck (Rust + egui + fastframe WebAssembly) into `flight/dist/`.
 * Usage:
 *   bun scripts/flight.ts          # release LTO build (+ wasm-opt if installed)
 *   bun scripts/flight.ts --quick  # fast incremental dev build
 */
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

const args = process.argv.slice(2);
let quick = false;
for (const arg of args) {
  if (arg === "--quick") quick = true;
  else if (arg === "-h" || arg === "--help") {
    process.stdout.write("Usage: bun scripts/flight.ts [--quick]\n");
    process.exit(0);
  } else {
    process.stderr.write(`flight.ts: unknown argument: ${arg}\nUsage: bun scripts/flight.ts [--quick]\n`);
    process.exit(2);
  }
}

const root = join(import.meta.dir, "..");
const crateDir = join(root, "flight");
const distDir = join(crateDir, "dist");
const profile = quick ? "quick" : "release";

for (const tool of ["cargo", "wasm-bindgen"]) {
  if (!Bun.which(tool)) {
    process.stderr.write(`flight.ts: required tool '${tool}' not found on PATH\n`);
    process.exit(1);
  }
}

function run(cmd: string[], cwd: string): void {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) {
    if (proc.signalCode) process.stderr.write(`flight.ts: ${cmd[0]} killed by ${proc.signalCode}\n`);
    process.exit(proc.exitCode ?? 1);
  }
}

run(["cargo", "build", "--locked", "--target", "wasm32-unknown-unknown", "--profile", profile, "--bin", "sortie-flight"], crateDir);

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });
const wasmIn = join(crateDir, "target", "wasm32-unknown-unknown", profile, "sortie-flight.wasm");
run(
  ["wasm-bindgen", "--target", "web", "--no-typescript", "--out-dir", distDir, "--out-name", "flight", wasmIn],
  crateDir,
);

// Mark wasm-bindgen's generated JS glue so `bun lint` skips it without weakening repo rules.
const flightJsPath = join(distDir, "flight.js");
await Bun.write(flightJsPath, `/* eslint-disable */\n${await Bun.file(flightJsPath).text()}`);

if (!quick) {
  const wasmOpt = Bun.which("wasm-opt");
  if (!wasmOpt) {
    process.stderr.write("flight.ts: wasm-opt not found on PATH (skipping post-optimization)\n");
  } else {
    const wasmOut = join(distDir, "flight_bg.wasm");
    const wasmTmp = `${wasmOut}.opt.tmp`;
    const opt = Bun.spawnSync(
      [wasmOpt, "-O3", "--enable-bulk-memory", "--enable-simd", "--enable-sign-ext", "--enable-nontrapping-float-to-int", wasmOut, "-o", wasmTmp],
      { cwd: crateDir, stdout: "inherit", stderr: "inherit" },
    );
    if (opt.exitCode === 0) {
      await rename(wasmTmp, wasmOut);
    } else {
      await rm(wasmTmp, { force: true });
      const why = opt.signalCode ? `killed by ${opt.signalCode}` : `exit ${opt.exitCode}`;
      process.stderr.write(`flight.ts: wasm-opt failed (${why}; keeping unoptimized wasm)\n`);
    }
  }
}

const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>sortie · Flight deck</title>
  <link rel="icon" href="data:,">
  <link rel="stylesheet" href="/flight/flight.css">
</head>
<body>
  <canvas id="flight"></canvas>
  <div id="flight-status" role="status">Loading Flight deck…</div>
  <script type="module" src="/flight/boot.js"></script>
</body>
</html>
`;

const flightCss = `html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: #0b0e16;
  color: #f2f5ff;
  font-family: system-ui, -apple-system, sans-serif;
}
#flight {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
  outline: none;
  touch-action: none;
}
#flight-status {
  position: fixed;
  inset: 0;
  display: grid;
  place-items: center;
  font-size: 14px;
  color: #a6b0c6;
  pointer-events: none;
}
#flight-status.hidden {
  display: none;
}
#flight-status.error {
  color: #ff8896;
  padding: 24px;
  text-align: center;
  pointer-events: auto;
  user-select: text;
}
`;

const bootJs = `import init from "/flight/flight.js";

const status = document.getElementById("flight-status");
try {
  await init();
} catch (err) {
  if (status) {
    status.classList.add("error");
    status.setAttribute("role", "alert");
    status.textContent = "Flight deck failed to start: " + (err instanceof Error ? err.message : String(err));
  }
  console.error(err);
}
`;

await Promise.all([
  Bun.write(join(distDir, "index.html"), indexHtml),
  Bun.write(join(distDir, "flight.css"), flightCss),
  Bun.write(join(distDir, "boot.js"), bootJs),
]);

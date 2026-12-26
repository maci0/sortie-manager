#!/usr/bin/env bun
/**
 * Builds the experimental Flight deck (Rust + egui + fastframe WebAssembly) into `flight/dist/`.
 * Usage:
 *   bun scripts/flight.ts          # release LTO build (+ wasm-opt if installed)
 *   bun scripts/flight.ts --quick  # fast incremental dev build
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const crateDir = join(root, "flight");
const distDir = join(crateDir, "dist");
const quick = process.argv.includes("--quick");
const profile = quick ? "quick" : "release";

function run(cmd: string[], cwd: string): void {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) {
    process.exit(proc.exitCode ?? 1);
  }
}

run(["cargo", "build", "--target", "wasm32-unknown-unknown", "--profile", profile, "--bin", "sortie-flight"], crateDir);

await mkdir(distDir, { recursive: true });
const wasmIn = join(crateDir, "target", "wasm32-unknown-unknown", profile, "sortie-flight.wasm");
run(
  ["wasm-bindgen", "--target", "web", "--no-typescript", "--out-dir", distDir, "--out-name", "flight", wasmIn],
  crateDir,
);

if (!quick) {
  const wasmOut = join(distDir, "flight_bg.wasm");
  const opt = Bun.spawnSync(["wasm-opt", "-Oz", "--enable-bulk-memory", "--enable-simd", "--enable-sign-ext", "--enable-nontrapping-float-to-int", wasmOut, "-o", wasmOut], {
    cwd: crateDir,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (opt.exitCode !== 0 && opt.exitCode !== null) {
    process.stderr.write("wasm-opt failed (continuing with unoptimized wasm)\n");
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
}
`;

const bootJs = `import init from "/flight/flight.js";

const status = document.getElementById("flight-status");
try {
  await init();
  status?.classList.add("hidden");
} catch (err) {
  if (status) {
    status.classList.add("error");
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

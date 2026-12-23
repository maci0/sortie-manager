import { defined } from "../defined.ts";
/** Opt-in Linux test with local Gauntlet, microagent and a loopback completion fixture. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { journalScript } from "../src/gauntlet.ts";
import { scrapeScript } from "../src/metrics.ts";
import { startServer } from "../src/server.ts";
import { collectOutput, GROUP_SPAWN } from "../src/spawn.ts";
import { resourceSample } from "../web/resources.ts";
import { collectorScript, type Metrics } from "../src/stats.ts";

const id = "20261211-122115";
const scratch = join(import.meta.dir, "../.scratch");
mkdirSync(scratch, { recursive: true });
const home = mkdtempSync(join(scratch, "native-telemetry-"));
const file = (name: string, data: string) => writeFileSync(join(home, name), data);
const secret = () => randomBytes(32).toString("base64url");
const otlpToken = secret();
const token = secret();
const hostname = "127.0.0.1";
let now = Date.now();
const manager = startServer({ port: 0, sortie: join(home, "sortie"), profilesDir: home, intervalS: 1, otlpToken, now: () => now },
  { version: "fixture", profiles: ["gauntlet"], backends: ["ssh"], launch: "run" }, token);
const base = `http://${hostname}:${manager.port}`;
const headers = { cookie: `sortie_manager=${token}` };
const read = async (path: string) => {
  const response = await fetch(base + path, { headers, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  return response;
};
const stats = async () => (await read(`/api/gauntlet?ids=${id},${id}`)).json();
const direct = Bun.argv.includes("--direct");
let rejected = 0;
let keptTemperature = 0;
let calls = 0;
const pages: string[] = [];
const provider = Bun.serve({ hostname, port: 0, maxRequestBodySize: 524288, async fetch(req) {
  if (new URL(req.url).pathname !== "/v1/chat/completions" || calls >= 3) return new Response(null, { status: 404 });
  const body = await req.json();
  if (direct && body.reasoning?.enabled === false && ++rejected <= 3) {
    return Response.json({ error: { message: "Reasoning is mandatory for this endpoint and cannot be disabled." } }, { status: 400 });
  }
  if (body.temperature === 0) keptTemperature++;
  // Scrape after reviews one and two while Gauntlet still serves Prometheus.
  if (++calls > 1) {
    now += 60000;
    pages.push(await (await read("/metrics")).text());
  }
  const usage = { prompt_tokens: 31, completion_tokens: 120, total_tokens: 151, completion_tokens_details: { reasoning_tokens: 20 } };
  const message = { role: "assistant", content: "OK" };
  const reply = { id: "response", model: "fixture", choices: [{ index: 0, finish_reason: "stop", ...(body.stream ? { delta: message } : { message }) }], usage };
  return body.stream ? new Response(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }) : Response.json(reply);
} });

try {
  for (const dir of ["work", "prompts", `.sortie/${id}`]) mkdirSync(join(home, dir), { recursive: true });
  const reservation = Bun.listen({ hostname, port: 0, socket: { data() {} } });
  const port = String(reservation.port);
  reservation.stop(true);
  file(`.sortie/${id}/env`, `OTEL_EXPORTER_PROMETHEUS_PORT=${port}\n`);
  file("prompts/sample-review.md", "Respond with OK only. Do not use tools or change files.\n");
  if (!direct) file("agent", '#!/bin/sh\nunset OTEL_EXPORTER_PROMETHEUS_PORT\nexport OTEL_METRICS_EXPORTER=none\nexec microagent "$@"\n');
  file("journal", journalScript(id));
  file("scrape", scrapeScript(id));
  file("summary", collectorScript(1, "watch"));
  file("stats", collectorScript(1));
  // Only execute known server-built probes. Never evaluate the supplied command.
  file("sortie", [
    "#!/bin/sh", "set -eu", 'HOME=$(dirname "$0"); export HOME',
    'if [ "$1" = -o ] && [ "$3" = ls ]; then',
    `  echo '${JSON.stringify({ items: [{ id, profile: "gauntlet", machine: "running", repo: "fixture" }] })}'`,
    "  exit", "fi",
    `[ "$1" = ssh ] && [ "$2" = "${id}" ] && [ "$3" = -- ] || exit 2`,
    'for script in journal scrape stats summary; do',
    '  if [ "$4" = "$(cat "$HOME/$script")" ]; then',
    '    echo "$script" >> "$HOME/calls"',
    '    exec sh "$HOME/$script"',
    '  fi', 'done', 'exit 2',
  ].join("\n"));
  chmodSync(join(home, "sortie"), 0o700);
  if (!direct) chmodSync(join(home, "agent"), 0o700);
  const child = Bun.spawn(["gauntlet", "--once", "--agents", "microagent",
    ...(direct ? [] : ["--bin", `microagent=${join(home, "agent")}`]),
    "--prompt-dir", join(home, "prompts"), "--reviews", "sample,sample,sample", "--hot-reload=false", "--retries", "0", "--timeout", "15s", "--yes"], {
    ...GROUP_SPAWN, cwd: join(home, "work"), stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, GIT_CEILING_DIRECTORIES: home,
      ...(direct ? { MICROAGENT_REASONING_EFFORT: "none", MICROAGENT_TEMPERATURE: "0" } : {}),
      MICROAGENT_MODEL: "fixture", MICROAGENT_API_KEY: secret(), MICROAGENT_BASE_URL: `http://${hostname}:${provider.port}/v1`,
      OTEL_EXPORTER_OTLP_ENDPOINT: `${base}/api/otlp`, OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      OTEL_EXPORTER_OTLP_HEADERS: `authorization=Bearer%20${otlpToken}`, OTEL_METRICS_EXPORTER: "prometheus",
      OTEL_EXPORTER_PROMETHEUS_PORT: port, OTEL_RESOURCE_ATTRIBUTES: `sortie.session.id=${id}` },
  });
  const result = await collectOutput(child, { maxBytes: 65536, timeoutMs: 30000 });
  assert.equal(result.code, 0, "Gauntlet failed. Check the installed CLIs and loopback access.");
  assert.equal(calls, 3);
  if (direct) {
    assert.equal(rejected, 3);
    assert.equal(keptTemperature, 3);
    console.log("Direct agent dispatch and three targeted retries preserved temperature");
  }
  assert.equal(pages.length, 2);
  pages.forEach((page, n) => {
    assert.ok(page.includes(`sortie_manager_scrape_up{machine="${id}",repo="fixture"} 1`));
    for (const [kind, value] of [["output", 120], ["thinking", 20]] as const) {
      assert.ok(page.includes(`gauntlet_tokens_total{machine="${id}",repo="fixture",gen_ai_agent_name="microagent",gauntlet_review="sample-review",gauntlet_token_type="${kind}"} ${value * (n + 1)}\n`));
    }
  });
  const data = await stats();
  assert.equal(data.fleet.live, 2);
  assert.equal(data.machines[id].live, 2);
  assert.equal(data.fleet.tokens, 360);
  assert.equal(data.fleet.thinking, 60);
  assert.deepEqual(data.traces[id], { reviews: 3, microagentRuns: 3, linkedRuns: 3 });
  assert.ok(!(await (await fetch(`${base}/metrics`)).text()).includes("gauntlet_tokens_total"));
  now += 60000;
  assert.equal((await stats()).fleet.live, null);
  console.log("Three linked reviews, 360 output tokens, 60 thinking tokens, 2 output tok/s, scrape loss cleared rate");

  const socket = (suffix: string) => new WebSocket(`${base.replace("http", "ws")}/ws/stats?id=${id}${suffix}`,
    { headers: { ...headers, origin: base } } as unknown as string[]);
  const first = socket("&summary=watch");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("first snapshot timed out")), 10000);
    let frames = 0;
    first.onmessage = ({ data }) => {
      if (JSON.parse(data).t === "m" && ++frames === 2) first.close();
    };
    first.onclose = () => {
      clearTimeout(timer);
      if (frames === 2) resolve();
      else reject(Error("incomplete snapshot"));
    };
  });
  const scan = socket("&summary=watch");
  const frames: Metrics[] = [];
  let detail: WebSocket | undefined;
  try {
    const full = await new Promise<Metrics>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("no process data")), 12000);
      scan.onmessage = ({ data }) => {
        const frame = JSON.parse(data);
        if (frame.t !== "m") return;
        frames.push(frame.m);
        if (frames.length === 2) return scan.close();
        detail = socket("");
        detail.onmessage = ({ data }) => {
          const frame = JSON.parse(data);
          if (frame.t === "m" && frame.m.top.length) {
            clearTimeout(timer);
            resolve(frame.m);
          }
        };
      };
    });
    assert.equal(frames.length, 2);
    assert.equal(defined(frames[0]).cpuPct, null);
    assert.equal(defined(frames[1]).top.length, 0);
    const sample = resourceSample(frames[1]);
    assert.ok(sample.cpu !== null && sample.memory !== null && sample.disk !== null);
    assert.ok(full.top.length > 0);
    const drm = "/sys/class/drm";
    const cards = existsSync(drm) ? readdirSync(drm).filter(name => /^card[0-9]+$/.test(name)) : [];
    const active = cards.map(name => join(drm, name, "device")).filter(path =>
      existsSync(join(path, "gpu_busy_percent")) && existsSync(join(path, "mem_info_vram_total")) &&
      (!existsSync(join(path, "power/runtime_status")) || readFileSync(join(path, "power/runtime_status"), "utf8").trim() === "active"));
    if (active.length) {
      const total = active.reduce((sum, path) => sum + Number(readFileSync(join(path, "mem_info_vram_total"), "utf8")), 0);
      assert.ok(sample.gpu !== null);
      assert.ok((defined(frames[1]).gpuMemoryTotalMiB ?? 0) >= total / 1048576);
      console.log("Verified GPU utilization and VRAM across", active.length, "active DRM devices");
    }
    assert.deepEqual(readFileSync(join(home, "calls"), "utf8").split("\n").filter(x => x === "summary" || x === "stats"), ["summary"]);
    console.log("Two snapshots, CPU, RAM, root filesystem and process detail on one stream");
  } finally {
    scan.close();
    detail?.close();
  }
} finally {
  await provider.stop(true);
  manager.stopAll();
  rmSync(home, { force: true, recursive: true });
}

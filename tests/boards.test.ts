import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { defined } from "../defined.ts";
import { DISK_FULL_PCT, MEMORY_PRESSURE_PCT } from "../pct.ts";
import { troubles } from "../web/alerts.ts";
import { meter } from "../web/dom.ts";
import { profilePanel, stopSampling } from "../web/profile-views.ts";
import { resourceOverview } from "../web/resources.ts";
import type { Item } from "../web/types.ts";
import { type FakeElement, installDom, settle } from "./fixtures/fake-dom.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";

// The workload boards and the Resources dialog, run against a held stats stream and probe answers:
// what stands in which cell, and which color it has.

type Stats = Record<string, unknown>;
let stats: Record<string, Stats> = {};
/** Answers each stats stream with the frame of its machine. */
class Stream {
  private readonly on = new Map<string, (e: { data: string }) => void>();
  constructor(url: string) {
    const id = new URL(url).searchParams.get("id") ?? "";
    queueMicrotask(() => this.on.get("message")?.({ data: JSON.stringify({ t: "m", m: { cpuPct: 5, diskReadBps: 0, diskWriteBps: 0, netRxBps: 0, netTxBps: 0, ...stats[id] } }) }));
  }
  addEventListener(type: string, fn: (e: { data: string }) => void) { this.on.set(type, fn); }
  removeEventListener() {}
  close() {}
}

let dom: ReturnType<typeof installDom>;
beforeEach(() => { dom = installDom({ WebSocket: Stream, location: { origin: "http://127.0.0.1:7777" }, requestAnimationFrame: (f: () => void) => { queueMicrotask(f); return 1; }, cancelAnimationFrame: () => {} }); stats = {}; });
afterEach(() => { stopSampling(); dom.restore(); });

/** Waits for the scan that `area`'s button started. */
async function quiet(area: FakeElement) {
  for (let n = 0; n < 50; n++) {
    await settle();
    if (!area.querySelector("[aria-busy]")) return;
  }
  throw new Error("the scan did not end");
}

const kv = (title: string, rows: [string, string][], paths?: string[]) => ({ kind: "kv", title, rows, ...(paths && { paths }) });
const exit = (status: string) => kv("Profile", [["Exit status", status]]);

/** The board of `profile` after its first scan. A machine without an answer has a probe that failed. */
async function board(profile: string, answers: (object[] | null)[], over: Partial<Item> = {}) {
  const items = answers.map((_, n): Item => ({ id: `s${n}`, backend: "ssh", host: "build-01.example.net", machine: "running", profile, repo: "acme/docs", branch: "main", created: "2026-12-12T00:00:00Z", sortie_version: null, gauntlet_version: null, microagent_version: null, ...over }));
  const timers = fakeTimers();
  const api = <T>(path: string) => {
    const cards = answers[Number(/s(\d+)/.exec(path)?.[1])];
    return cards ? Promise.resolve({ cards } as T) : Promise.reject(new Error("ssh timed out"));
  };
  const [panel, plan] = profilePanel(profile, items, {}, () => {}, { api, interval: 2, nowMs: () => 0, monoMs: () => 0, timers, hubOf: (i) => `ssh ${i.host}`, hostOf: () => "build-01" }) as unknown as FakeElement[];
  dom.document.body.append(defined(panel));
  const warn = console.warn;
  console.warn = () => {};
  timers.advance(250);
  await quiet(defined(panel));
  console.warn = warn;
  const table = defined(defined(panel).querySelector("table"));
  const rows = table.querySelectorAll("tbody tr");
  return {
    panel: defined(panel), plan, table, rows,
    heads: table.querySelectorAll("th").map((h) => h.textContent),
    cell: (row: number, name: string) => defined(rows[row]?.querySelectorAll("td").find((c) => c.dataset["name"] === name)),
    read: (row: number, name: string) => { const c = defined(rows[row]?.querySelectorAll("td").find((x) => x.dataset["name"] === name)); return c.children.map((line) => line.textContent); },
    lead: () => defined(defined(panel).querySelector(".kpi")).children.flatMap((line) => line.className === "kpi-sub" ? line.children.map((note) => note.textContent) : [line.textContent]),
  };
}
const tone = (cell: FakeElement) => cell.querySelector(".bar-meter")?.className.replace("bar-meter", "").trim();

test("a board has a column for each reading of its workload, and its figure says how many are well", async () => {
  const b = await board("k0s", [
    [exit("still running"), kv("Worker", [["Kubelet health", "ok"]]), kv("Tailscale paths", [["gw", "peer relay 203.0.113.40"], ["worker-z", "DERP sin"], ["old", "offline"]], ["Peer relay", "DERP", "Offline"])],
    [exit("1"), kv("Worker", [["Kubelet health", "[-]etcd failed"]])],
    null,
  ]);
  expect(b.heads).toEqual(["Machine", "Kubelet", "Peer paths", "Run", "CPU", "Memory", "Net in", "Net out"]);
  expect([b.read(0, "Kubelet"), b.read(0, "Peer paths"), b.read(0, "Run")]).toEqual([["ok"], ["1\u00a0peer\u00a0relay, 1\u00a0DERP", "1\u00a0offline"], ["running"]]);
  // Only trouble is red. A probe without an answer is missing, not failed.
  expect([0, 1, 2].map((n) => ["Kubelet", "Run"].map((name) => b.cell(n, name).className))).toEqual([["", ""], ["failed", "failed"], ["missing", "missing"]]);
  expect(b.read(1, "Run")).toEqual(["exited 1"]);
  expect(b.read(2, "Kubelet")).toEqual(["n/a", "Probe unavailable"]);
  // A count keeps to its name: the line under a figure breaks after a comma.
  expect(b.lead()).toEqual(["Kubelets ok", "1 / 3", "1\u00a0failing, 1\u00a0n/a", "Peer paths: 1\u00a0peer\u00a0relay, 1\u00a0DERP, 1\u00a0offline"]);
  expect(defined(b.rows[0]?.querySelector(".who")).textContent).toBe("docsrunning\u00a0· build-01\u00a0· s0");
  // Filtered by a path, the cell names the peers on it.
  defined(b.panel.querySelector("select")).choose("DERP");
  expect(b.rows.map((r) => r.hidden)).toEqual([false, true, true]);
  expect(b.read(0, "Peer paths")).toEqual(["worker-z: DERP sin"]);
});

test("both drawings of the k0s plan say how many peers were seen on each route", async () => {
  const b = await board("k0s", [[exit("still running"), kv("Worker", [["Kubelet health", "ok"]]), kv("Tailscale paths", [["gw", "direct 198.51.100.7"], ["w1", "peer relay"], ["w2", "peer relay"]], ["Direct", "Peer relay", "Peer relay"])]]);
  const drawings = defined(b.plan).querySelectorAll("svg");
  expect(drawings.map((d) => d.querySelectorAll("text").map((t) => t.textContent).slice(-3))).toEqual(Array(2).fill(["Direct UDP · 1 path", "Public DERP fallback", "Encrypted worker traffic · 2 paths"]));
  // The style sheet shows one of the two at any width.
  const css = readFileSync("web/insights.css", "utf8");
  expect(css).toContain("@container (width >= 48rem) { .dashboard .plan.down { display: none; } }");
  expect(css).toContain("@container (width < 48rem) { .dashboard .plan.across { display: none; } }");
});

test("what a workload measured gets columns of its own, the rest is counted, and a missing one reads n/a", async () => {
  const b = await board("bench", [
    [exit("0"), kv("Result", [["cpu_sha256", "1874.2 MiB/s"], ["memory_copy", "9120 MiB/s"], ["seed", "18446744073709551615"], ["disk", "38211 IOPS"], ["extra", "1"], ["profile", "bench"]])],
    [exit("still running")],
  ]);
  expect(b.heads.slice(1, 6)).toEqual(["Run", "cpu sha256", "memory copy", "seed", "disk"]);
  expect([b.read(0, "cpu sha256"), b.read(0, "seed"), b.read(0, "Run")]).toEqual([["1874.2", "MiB/s"], ["18446744073709551615"], ["exited 0", "1 more result"]]);
  // Figures end where their heading ends. A long row of digits is a name, and may break.
  expect(["cpu sha256", "seed"].map((name) => b.cell(0, name).className)).toEqual(["num", "free"]);
  expect([b.read(1, "disk"), b.cell(1, "disk").classList.contains("missing"), b.read(1, "Run")]).toEqual([["n/a"], true, ["running"]]);
  expect(b.lead()).toEqual(["Still running", "1 / 2", "1\u00a0exited\u00a00"]);
});

test("a column holds figures only where every machine measured one, in whatever order they answer", async () => {
  const [figure, words] = ["1200 MiB/s", "timed out"].map((said) => [exit("0"), kv("Result", [["cpu_sha256", said]])]);
  for (const answers of [[figure, words], [words, figure]]) {
    const b = await board("bench", answers.map((a) => defined(a)));
    const head = defined(b.table.querySelectorAll("th").find((h) => h.textContent === "cpu sha256"));
    expect([head.classList.contains("num"), ...[0, 1].map((n) => b.cell(n, "cpu sha256").classList.contains("num"))]).toEqual([false, false, false]);
    b.panel.remove();
  }
});

test("a machine that does not run is marked, so a narrow board can leave its missing readings out", async () => {
  const b = await board("devcontainer", [[]], { machine: "stopped" });
  expect(b.rows[0]?.className).toBe("off");
  expect(b.read(0, "Checkout")).toEqual(["acme/docs", "main"]);
  expect(b.cell(0, "CPU").className).toBe("num missing");
});

const busy = (memory: number, disk: number, pressure: number | null) => ({ cpuPct: 97, memUsedKiB: memory, memTotalKiB: 100, psi: { cpu: 60, memory: pressure, io: 0 }, fs: [{ mount: "/", sizeKiB: 100, usedKiB: disk }] });

test("a reading takes a warning color only at the limits of the alerts", async () => {
  // Below them a machine is at work: warning colors there would make a healthy fleet look like trouble.
  stats = { s0: busy(94, 89, 9), s1: busy(40, 90, 10), s2: busy(94, 20, null) };
  const b = await board("devcontainer", [[], [], []]);
  expect([0, 1, 2].map((n) => ["CPU", "Memory", "Root disk"].map((name) => tone(b.cell(n, name))))).toEqual([["", "", ""], ["", "caution", "failed"], ["", "", ""]]);
  expect(b.cell(1, "Memory").textContent).toBe("40%pressure 10%");
  // The same bounds as "Needs attention", from one place.
  const named = (disk: number, psi: number) => [...troubles({ fs: [{ mount: "/", sizeKiB: 100, usedKiB: disk }], psiMemory: psi, oomKills: 0 }, 0).keys()].length;
  expect([named(DISK_FULL_PCT - 1, MEMORY_PRESSURE_PCT - 1), named(DISK_FULL_PCT, MEMORY_PRESSURE_PCT)]).toEqual([0, 2]);
  expect([0.899, 0.9, 1, Number.NaN].map((v) => (meter(v) as unknown as FakeElement).className.trim())).toEqual(["bar-meter", "bar-meter failed", "bar-meter failed", "bar-meter"]);
});

test("the Resources table has the colors of the boards, and a GPU column only when a machine reports one", async () => {
  stats = { a: busy(94, 89, 9), b: busy(40, 95, 23.4) };
  const fleet = [{ id: "a", name: "ledger", machine: "running" }, { id: "b", name: "b", machine: "running" }, { id: "c", name: "docs", machine: "stopped" }];
  const open = resourceOverview(() => fleet, () => 3, () => 2, fakeTimers());
  open();
  await quiet(dom.get("resources"));
  const dialog = dom.get("resources");
  const row = (name: string) => defined(dialog.querySelectorAll("tbody tr").find((r) => r.querySelector("th")?.textContent.startsWith(name)));
  const cell = (name: string, column: string) => defined(row(name).querySelectorAll("td").find((c) => c.dataset["name"] === column));
  const shown = () => dialog.querySelectorAll("thead th").filter((h) => !h.hidden).map((h) => h.textContent);
  expect(dialog.querySelectorAll("tbody th").map((h) => h.textContent)).toEqual(["brunning", "docsstopped · c", "ledgerrunning · a"]);
  expect(shown()).toEqual(["Machine", "CPU", "Memory", "Root disk", "Read", "Write", "Net in", "Net out"]);
  expect(cell("ledger", "GPU").hidden).toBe(true);
  expect(["ledger", "b"].map((name) => ["CPU", "Memory", "Root disk"].map((column) => tone(cell(name, column))))).toEqual([["", "", ""], ["", "caution", "failed"]]);
  expect(cell("b", "Memory").textContent).toBe("40.0%pressure 23%");
  expect([cell("docs", "CPU").textContent, cell("docs", "CPU").className, row("docs").className]).toEqual(["n/a", "missing", "off"]);
  stats["a"] = { ...stats["a"], gpuPct: 0 };
  dialog.querySelector("[data-refresh]")?.click();
  await quiet(dom.get("resources"));
  expect(shown().slice(0, 3)).toEqual(["Machine", "CPU", "GPU"]);
  expect([cell("ledger", "GPU").textContent, cell("b", "GPU").textContent, cell("b", "GPU").hidden]).toEqual(["0.0%", "n/a", false]);
});

test("stopSampling cancels the pending 250 ms scan timer and unchanged gauntlet skips rebuilding", async () => {
  const items: Item[] = [{ id: "g1", backend: "ssh", host: "h1", machine: "running", profile: "gauntlet", repo: "acme/docs", branch: "main", created: "2026-12-12T00:00:00Z", sortie_version: null, gauntlet_version: null, microagent_version: null }];
  const timers = fakeTimers();
  let calls = 0;
  const ctx = {
    api: <T>() => { calls++; return Promise.resolve({ cards: [] } as T); },
    interval: 2, nowMs: () => 0, monoMs: () => 0, timers,
    hubOf: (i: Item) => `ssh ${i.host}`, hostOf: () => "h1",
  };
  const [panel] = profilePanel("k0s", [{ ...defined(items[0]), profile: "k0s" }], {}, () => {}, ctx) as unknown as FakeElement[];
  dom.document.body.append(defined(panel));
  stopSampling();
  timers.advance(500);
  await settle();
  expect(calls).toBe(0);

  const runs = { g1: { live: 10, tokPerS: 5, tokPerAgentS: null, tokens: 100, thinking: 0, reviews: 2, ok: 2, failed: 0, timeouts: 0, skipped: 0, other: 0, inFlight: 1, linesAdded: null, linesRemoved: null, byAgent: {}, started: null, truncated: false, trend: [], trendSpans: 0 } };
  const [first] = profilePanel("gauntlet", items, runs, () => {}, ctx);
  const [second] = profilePanel("gauntlet", items, runs, () => {}, ctx);
  expect(second).toBe(first);
  const [third] = profilePanel("gauntlet", items, { g1: { ...runs.g1, reviews: 3 } }, () => {}, ctx);
  expect(third).not.toBe(first);
});

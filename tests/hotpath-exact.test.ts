import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { groupByBackend, layout, pickMachine, type Graph } from "../web/viz/model.ts";

/** Pre-cut labelled layout: flat order, per-group ys array and reduce mean. Kept as reference. */
function refLabelled(g: Graph, w: number, h: number) {
  const names = [...new Set(g.machines.map((m) => m.backend))].sort();
  const byBackend = groupByBackend(g.machines);
  const groups = names.map((n) => byBackend.get(n) ?? []);
  const count = g.machines.length;
  const x0 = 70;
  const machines = new Map<string, { x: number; y: number }>();
  const backends = new Map<string, { x: number; y: number }>();
  const room = h - 2 * 24;
  const row = Math.min(64, room / Math.max(count, 1));
  const top = h / 2 - (row * (count - 1)) / 2;
  const x1 = Math.max(x0 + 120, w - 280);
  const ordered = groups.flat();
  for (let k = 0; k < ordered.length; k++) {
    const m = defined(ordered[k]);
    machines.set(m.id, { x: x1, y: top + k * row });
  }
  groups.forEach((ms, n) => {
    const ys = ms.map((m) => machines.get(m.id)?.y ?? h / 2);
    backends.set(names[n] ?? "", { x: x0 + (x1 - x0) * 0.42, y: ys.reduce((a, b) => a + b, 0) / ys.length });
  });
  return { machines, backends };
}

const fleet = (n: number, backend: (i: number) => string): Graph => ({
  machines: Array.from({ length: n }, (_, i) => ({ id: `m${i}`, label: `m${i}`, detail: "", lamp: "running" as const, backend: backend(i) })),
  selected: null,
  activity: null,
});

test("labelled layout stays bit-exact against the flat+reduce form", () => {
  const cases: [Graph, number, number][] = [
    [fleet(0, () => "grok"), 900, 400],
    [fleet(1, () => "ssh"), 900, 400],
    [fleet(6, (i) => (i % 3 ? "grok" : "ssh host")), 900, 400],
    [fleet(20, (i) => `b${i % 5}`), 1200, 800],
    [fleet(12, (i) => (i % 2 ? "agy" : "provider")), 640, 480],
  ];
  for (const [g, w, h] of cases) {
    const L = layout(g, w, h);
    expect(L.cell).toBeNull();
    const ref = refLabelled(g, w, h);
    expect([...L.machines]).toEqual([...ref.machines]);
    expect([...L.backends]).toEqual([...ref.backends]);
  }
});

test("pickMachine grid test stays exact against the per-machine half-cell form", () => {
  const g = fleet(200, (i) => (i % 3 ? "grok" : "ssh host"));
  const L = layout(g, 900, 400);
  expect(L.cell).not.toBeNull();
  for (let t = 0; t < 500; t++) {
    const x = (t * 37) % 900;
    const y = (t * 91) % 400;
    let ref: string | null = null;
    for (const [id, p] of L.machines) {
      if (Math.abs(x - p.x) <= defined(L.cell) / 2 && Math.abs(y - p.y) <= defined(L.cell) / 2) {
        ref = id;
        break;
      }
    }
    expect(pickMachine(L, x, y)).toBe(ref);
  }
});

/** Pre-cut dense layout: block/height closures re-run per probe cell, names carries the
 *  loop index. Kept as reference for the hoisted form; arithmetic verbatim, only loop shape differs. */
function refGridded(g: Graph, w: number, h: number) {
  const names = [...new Set(g.machines.map((m) => m.backend))].sort();
  const byBackend = groupByBackend(g.machines);
  const groups = names.map((n) => byBackend.get(n) ?? []);
  const machines = new Map<string, { x: number; y: number }>();
  const backends = new Map<string, { x: number; y: number }>();
  const room = h - 2 * 24;
  const gx = Math.min(470, Math.max(70, Math.round(w * 0.53)));
  const gw = Math.max(6, w - 20 - gx);
  const gaps = (groups.length - 1) * 8;
  const minBlock = Math.min(22, (room - gaps) / groups.length);
  let cell = 34;
  let cols = 1;
  const block = (ms: { length: number }) => Math.max(minBlock, Math.ceil(ms.length / cols) * cell);
  const height = () => groups.reduce((sum, ms) => sum + block(ms), gaps);
  for (; ; cell--) {
    cols = Math.max(1, Math.floor(gw / cell));
    if (cell <= 6 || height() <= room + 0.5) break;
  }
  let y = Math.max(24, h / 2 - height() / 2);
  groups.forEach((ms, n) => {
    const top = y + (block(ms) - Math.ceil(ms.length / cols) * cell) / 2;
    ms.forEach((m, k) => { machines.set(m.id, { x: gx + (k % cols) * cell + cell / 2, y: top + Math.floor(k / cols) * cell + cell / 2 }); });
    backends.set(names[n] ?? "", { x: gx - 22, y: y + block(ms) / 2 });
    y += block(ms) + 8;
  });
  return { machines, backends, cell };
}

test("dense grid layout stays bit-exact against the closure form", () => {
  const cases: [Graph, number, number][] = [
    [fleet(200, (i) => (i % 3 ? "grok" : "ssh host")), 900, 400],
    [fleet(100, (i) => `b${i % 7}`), 640, 300],
    [fleet(50, (i) => (i % 2 ? "agy" : "provider")), 500, 240],
    [fleet(12, (i) => `h${i % 4}`), 900, 120],
  ];
  for (const [g, w, h] of cases) {
    const L = layout(g, w, h);
    expect(L.cell).not.toBeNull();
    const ref = refGridded(g, w, h);
    expect(L.cell).toBe(ref.cell);
    expect([...L.machines]).toEqual([...ref.machines]);
    expect([...L.backends]).toEqual([...ref.backends]);
  }
});

test("layout carries the groups it placed, so a draw groups the fleet once", () => {
  // Both renderers reuse the caller’s layout and its sorted groups. Previously `layout` and
  // each renderer grouped the fleet separately to iterate members.
  for (const [g, w, h] of [
    [fleet(6, (i) => (i % 3 ? "grok" : "ssh host")), 900, 400],
    [fleet(200, (i) => (i % 3 ? "grok" : "ssh host")), 900, 400],
    [fleet(0, () => "grok"), 900, 400],
  ] as [Graph, number, number][]) {
    const L = layout(g, w, h);
    const names = [...new Set(g.machines.map((m) => m.backend.normalize("NFC")))].sort();
    expect([...L.groups.keys()]).toEqual(names);
    expect([...L.backends.keys()]).toEqual(names);
    for (const [name, ms] of L.groups) {
      expect(ms.map((m) => m.id)).toEqual(g.machines.filter((m) => m.backend.normalize("NFC") === name).map((m) => m.id));
      expect(ms.every((m) => L.machines.has(m.id))).toBe(true);
    }
  }
  const potato = readFileSync("web/viz/potato.ts", "utf8");
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  const app = readFileSync("web/app.ts", "utf8");
  expect(potato).not.toContain("groupByBackend");
  expect(gpu).not.toContain("groupByBackend");
  expect(potato).toContain("L.groups.get(name)");
  expect(gpu).toContain("L.groups.get(bname)");
  expect(potato).toContain("passed ?? layout(g, w, h)");
  expect(gpu).toContain("pendingLayout ?? layout(g, w, h)");
  expect(app).toContain("layoutOf(g, host.clientWidth, host.clientHeight)");
});

test("ribbon and scope hot loops keep their exact forms (source pins)", () => {
  // ribbon() builds three.js geometries needing a WebGPU host, so no unit can call it
  // headless; pin the source shape instead: one scratch Vector2 per ribbon, reused
  // via set/copy, and the previous tangent copied (not aliased) into it.
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).not.toContain("new Vector2(b.x - a.x, b.y - a.y)");
  expect(gpu).toContain("const t = new Vector2();");
  expect(gpu).toContain("t.set(b.x - a.x, b.y - a.y);");
  expect(gpu).toContain("prevT.copy(t.normalize())");
  expect(gpu).toContain("t.copy(prevT)");
  // Per-sample scope y bases are hoisted per series in both renderers; the division
  // itself stays verbatim (a reciprocal multiply is not bit-exact).
  const potato = readFileSync("web/viz/potato.ts", "utf8");
  expect(potato).toContain("const yBase = y0 + ch;");
  expect(gpu).not.toContain("const yBase = y0 + ch;");
  // Share first (`ch * (clamped / max)`): the old `ch * clamped / max` overflowed to Infinity
  // for a chart max past ~1e307, putting the trace point off-canvas despite a finite sample.
  expect(potato).toContain("yBase - ch * (Math.min(Math.max(v, 0), chartMax) / chartMax)");
  // GPU y grows upward from the bottom edge y0 (the grid's base), so a value rises with it;
  // a `yBase +` form put zero at the top and max above the chart, inverting potato's trace.
  expect(gpu).toContain("y0 + ch * (Math.min(Math.max(v, 0), chartMax) / chartMax)");
  expect(gpu).not.toContain("yBase + ch *");
  expect(potato).not.toContain("invChartMax");
  expect(gpu).not.toContain("invChartMax");
  // Square plates replaced the five ctx.arc dots: the rect half-extent form stays exact,
  // and no arc end angle (TAU) survives in the hot path.
  expect(potato).toContain("ctx.rect(x - half, y - half, half * 2, half * 2);");
  expect(potato.match(/plate\(ctx,/g)?.length).toBe(5);
  expect(potato).not.toContain("TAU");
  // wire() samples link() points with a plain loop: same `-p.y` and `i / LINK_STEPS`
  // values ribbon() received from the map form, no per-point closure call.
  expect(gpu).not.toContain(".map((p, i) => ({ x: p.x, y: -p.y, u: i / LINK_STEPS }))");
  expect(gpu).toContain("pts[i] = { x: p.x, y: -p.y, u: i / LINK_STEPS };");
  // A reduced-motion-still or hover/focus-paused loop skips presenting an unchanged
  // scene; a rebuild still presents once via sceneDirty, so the picture is unchanged.
  expect(gpu).toContain("if (paused && !sceneDirty) return;");
  expect(gpu).toContain("sceneDirty = false;");
});

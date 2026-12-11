import { expect, test } from "bun:test";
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
    const m = ordered[k]!;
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
      if (Math.abs(x - p.x) <= L.cell! / 2 && Math.abs(y - p.y) <= L.cell! / 2) {
        ref = id;
        break;
      }
    }
    expect(pickMachine(L, x, y)).toBe(ref);
  }
});

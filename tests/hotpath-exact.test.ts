import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ceiling, layout, picture, pickMachine, SWEEP, type Group } from "../web/viz/flow.ts";
import type { Graph, MachineNode } from "../web/viz/model.ts";

const fleet = (sizes: number[]): Group[] => sizes.map((n, s) => ({
  name: `s${s}`, machines: Array.from({ length: n }, (_, i): MachineNode => ({ id: `m${s}-${i}`, label: "", detail: "", lamp: "running", backend: "b", rate: (i * 37) % 101 })),
}));

test("pickMachine stays exact against the per-machine leaning cell", () => {
  for (const sizes of [[4, 2], [24, 6, 5], [150, 50]]) {
    const L = layout(fleet(sizes), 900, 400);
    for (let t = 0; t < 2000; t++) {
      const x = (t * 37.3) % 900;
      const y = (t * 91.7) % 400;
      let ref: string | null = null;
      for (const [id, p] of L.machines) {
        const up = p.y - y;
        const left = p.left + Math.max(0, up) / SWEEP;
        if (up <= L.climb && up > -L.block && x >= left && x < left + L.pitch) { ref = id; break; }
      }
      const got = pickMachine(L, x, y);
      if (got !== ref) expect(got, `${x},${y}`).toBe(ref);
      expect(got === null || L.machines.has(got)).toBe(true);
    }
  }
});

test("the traffic an airway carries is exact against summing what lies ahead of each machine", () => {
  // `picture` runs the sum down machine by machine; the reference adds up the rest of the row each time.
  const groups = fleet([24, 6, 5]);
  const L = layout(groups, 900, 300);
  const sum = (ms: MachineNode[]) => ms.reduce((a, m) => a + (m.rate ?? 0), 0);
  const most = Math.max(...groups.map((g) => sum(g.machines)));
  const want = L.stations.flatMap((s) => s.rows.flatMap((row) => row.machines.map((_, i) => (L.lines > 1 ? 2 : 1) + Math.round((L.lines > 1 ? 4 : 3) * (sum(row.machines.slice(i)) / most)))));
  const at = new Map([...L.machines].map(([id, p]) => [`${Math.round(p.y)} ${p.x}`, id]));
  const airways = picture(L, { selected: null }, null).under.filter((s) => !s.strip && at.has(`${Math.round(defined(s.p[1]) + Math.floor((defined(s.p[5]) - defined(s.p[1])) / 2))} ${s.p[2]}`));
  expect(airways.map((s) => defined(s.p[5]) - defined(s.p[1]))).toEqual(want);
  expect(ceiling(L)).toBe(100);
});

test("layout carries the groups it placed, so a draw groups the fleet once", () => {
  // Grouping belongs to `lanes.ts`; both renderers paint the layout they are given.
  const groups = fleet([4, 2]);
  const L = layout(groups, 900, 400);
  expect(L.stations.map((s) => s.machines)).toEqual(groups.map((g) => g.machines));
  for (const [i, s] of L.stations.entries()) expect(s.machines).toBe(defined(groups[i]).machines);
  const g: Pick<Graph, "selected"> = { selected: null };
  expect(picture(L, g, null)).toEqual(picture(L, g, null));
  for (const f of ["gpu", "potato"]) {
    const src = readFileSync(`web/viz/${f}.ts`, "utf8");
    expect(src, f).toContain("picture(");
    expect(src, f).toContain("traces(charts, rows, ");
    expect(src, f).not.toMatch(/\blayout\(|groupBy|LAMP_COLOR/);
  }
});

test("ribbon and scope hot loops keep their exact forms (source pins)", () => {
  // The ribbon's corners are compared with the plain band in viz.test.ts; pin what costs time:
  // one scratch Vector2 per ribbon, reused via set/copy, and the previous tangent copied (not aliased) into it.
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).not.toContain("new Vector2(b.x - a.x, b.y - a.y)");
  expect(gpu).toContain("const t = new Vector2();");
  expect(gpu).toContain("t.set(b.x - a.x, b.y - a.y);");
  expect(gpu).toContain("prevT.copy(t.normalize())");
  expect(gpu).toContain("t.copy(prevT)");
  // Share first (`h * (1 - v / max)`): a height times a sample overflowed to Infinity past ~1e307, and the point left the canvas.
  const trace = readFileSync("web/viz/trace.ts", "utf8");
  expect(trace).toContain("plot.y + plot.h * (1 - Math.min(Math.max(v, 0), scale) / scale)");
  // All rows are measured before the first figure is written, or each would lay the page out again.
  expect(trace.indexOf("plotOf(chart, rows[i], base)")).toBeLessThan(trace.indexOf("label(chart, row, plot, base, stepS);"));
  // A settled map asks for no frames: never in a reduced-motion or hover-paused picture, nor in one without a route.
  expect(gpu).toContain("if (!(climbing || flowing || sinceData < GROW_MS || sincePick < PICK_MS)) sleep();");
  expect(gpu).toContain("if (awake || reducedMotion() ||");
});

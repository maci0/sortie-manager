import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ceiling, layout, picture, pickMachine, SWEEP, type Group } from "../web/viz/flow.ts";
import type { MachineNode } from "../web/viz/model.ts";

const fleet = (sizes: number[]): Group[] => sizes.map((n, s) => ({
  name: `s${s}`, machines: Array.from({ length: n }, (_, i): MachineNode => ({ id: `m${s}-${i}`, label: "", detail: "", lamp: "running", backend: "b", rate: (i * 37) % 101 })),
}));

test("pickMachine finds the machine whose leaning cell holds the point, and none beside them", () => {
  for (const sizes of [[4, 2], [24, 6, 5], [150, 50]]) {
    const L = layout(fleet(sizes), 900, 400);
    let hits = 0;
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
      if (got !== null) hits++;
    }
    expect(hits, `${sizes}: points on a machine`).toBeGreaterThan(100);
    expect(hits, `${sizes}: points beside every machine`).toBeLessThan(1900);
  }
});

test("an airway carries the traffic of all machines that lie ahead", () => {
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

test("the layout hands over the groups it placed, and no renderer groups the fleet itself", () => {
  // Grouping belongs to `lanes.ts`; both renderers paint the layout they are given.
  const groups = fleet([4, 2]);
  const L = layout(groups, 900, 400);
  expect(L.stations.map((s) => s.machines)).toEqual(groups.map((g) => g.machines));
  for (const [i, s] of L.stations.entries()) expect(s.machines).toBe(defined(groups[i]).machines);
  for (const f of ["gpu", "potato"]) {
    const src = readFileSync(`web/viz/${f}.ts`, "utf8");
    expect(src, f).toContain("picture(");
    expect(src, f).toContain("traces(charts, rows, ");
    expect(src, f).not.toMatch(/\blayout\(|groupBy|LAMP_COLOR/);
  }
});

test("the hot loops of the ribbon and the charts keep their form, and a settled map asks for no frame", () => {
  // viz.test.ts compares the corners of a ribbon with the plain band. Here is what costs time: the vectors are made
  // once for a ribbon, not once for each point. The previous tangent is copied: an alias would change with `t`.
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu.match(/new Vector2\(.*\)/g)).toEqual(["new Vector2(1, 0)", "new Vector2()", "new Vector2()"]);
  expect(gpu).toContain("const t = new Vector2();");
  expect(gpu).toContain("t.set(b.x - a.x, by - ay);");
  expect(gpu).toContain("prevT.copy(t.normalize())");
  expect(gpu).toContain("t.copy(prevT)");
  // The share is taken first: a height times a sample past about 1e307 is Infinity, and the point leaves the canvas.
  const trace = readFileSync("web/viz/trace.ts", "utf8");
  expect(trace).toContain("plot.y + plot.h * (1 - Math.min(Math.max(v, 0), scale) / scale)");
  // All rows are measured before the first figure is written, or each would lay the page out again.
  expect(trace.indexOf("plotOf(chart, rows[i], base, text)")).toBeLessThan(trace.indexOf("label(chart, row, entry.plot, entry.rect, base, stepS, text);"));
  // A settled map asks for no frames: never in a reduced-motion or hover-paused picture, nor in one without a route.
  expect(gpu).toContain("if (!(climbing || flowing || sinceData < GROW_MS || sincePick < PICK_MS) || (paused && !busy && !climbing)) sleep();");
  expect(gpu).toContain("if (awake || reducedMotion() ||");
});

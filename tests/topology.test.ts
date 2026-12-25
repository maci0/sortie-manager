import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { linkOf } from "../web/lanes.ts";
import { band, ceiling, fastest, FIN, FIN_ROUTE, FIN_TOP, layout, picture, pickMachine, scaleLines, stateMark, stepMachine, stepRow, SWEEP, type Group, type Layout, type Shape } from "../web/viz/flow.ts";
import { COLORS, isMachineState, LAMP_COLOR, lampOf, type Lamp, type MachineNode } from "../web/viz/model.ts";

/** Stations of these sizes, their machines numbered through. */
function fleet(sizes: number[], over: Partial<MachineNode> = {}): Group[] {
  let id = 0;
  return sizes.map((n, i) => ({ name: `station ${i}`, machines: Array.from({ length: n }, (): MachineNode => ({ id: `m${id++}`, label: "m", detail: "", lamp: "running", backend: "grok", ...over })) }));
}
const W = 1046;
const H = 264;

/** Every mark inside the map, no cell over another, each machine picked at its mark and nothing beside the fleet. */
function check(L: Layout, count: number, where: string): void {
  expect(L.machines.size, where).toBe(count);
  const all = [...L.machines];
  expect(all.filter(([, p]) => !(p.x - L.mark >= 0 && p.x + L.mark <= L.w && p.y - L.mark >= 0 && p.y + L.mark <= L.h)), `${where}: outside`).toEqual([]);
  // Every machine of a small fleet, and about 50 across a large one: a pick walks all of them.
  expect(all.filter(([id, p], i) => i % Math.ceil(count / 50) === 0 && pickMachine(L, p.x, p.y) !== id), `${where}: another machine picked`).toEqual([]);
  const least = (at: number[]): number => at.sort((a, b) => a - b).reduce((min, v, i) => (i ? Math.min(min, v - defined(at[i - 1])) : min), Infinity);
  const rows = Map.groupBy(all.map(([, p]) => p), (p) => p.y);
  expect(least([...rows.keys()]), `${where}: rows apart`).toBeGreaterThanOrEqual(L.climb + L.block - 1e-6);
  expect(Math.min(...[...rows.values()].map((row) => least(row.map((p) => p.left)))), `${where}: cells apart`).toBeGreaterThanOrEqual(L.pitch - 1e-6);
}

test("a small fleet shows all of a machine's text; a large one fits by showing less of it", () => {
  // Text lines under a machine: name, rate, age. A fleet that has no room for a level takes the next, whole.
  for (const [sizes, lines] of [[[4, 2], 3], [[24, 4, 4, 4, 2, 2], 1], [[120, 20, 20, 20, 10, 10], 0]] as const) {
    const L = layout(fleet([...sizes]), W, H);
    expect(L.lines).toBe(lines);
    check(L, sizes.reduce<number>((a, b) => a + b, 0), `${sizes}`);
  }
});

test("machines lie inside the map however many stations there are, each one pickable, on every size of map", () => {
  // From the 19th SSH host on, machines were below the edge of the map in a 1440x960 window.
  for (const [w, h] of [[1500, 340], [1046, 264], [1046, 172], [650, 230], [358, 304], [294, 304], [1000, 76]] as const) {
    for (const stations of [1, 5, 18, 43, 80, 200]) for (const each of [1, 8, 20]) for (const own of [false, true]) {
      check(layout(fleet(Array(stations).fill(each)), w, h, 1, own), stations * each, `${stations} stations with ${each} on ${w}x${h}, own rows ${own}`);
    }
  }
});

test("a station keeps its machines together and its name clear of them", () => {
  const groups = fleet([30, 6, 6, 2]);
  const L = layout(groups, W, H);
  for (const [i, s] of L.stations.entries()) {
    expect(s.machines).toBe(defined(groups[i]).machines); // the graph's own nodes: a draw groups the fleet once
    expect(s.rows.flatMap((r) => r.machines)).toEqual(s.machines);
    for (const row of s.rows) {
      const spots = row.machines.map((m) => defined(L.machines.get(m.id)));
      expect(new Set(spots.map((p) => p.y))).toEqual(new Set([row.y]));
      expect(row.end).toBe(Math.max(...spots.map((p) => p.x)));
      // The name stands over the start of the first airway.
      for (const p of spots) expect(p.left - (s.x - L.hub)).toBeGreaterThanOrEqual(s.width - 1e-6);
    }
    // Stations on one row stand apart.
    for (const other of L.stations.slice(0, i)) if (other.rows.some((r) => r.y === s.y)) expect(Math.abs(other.x - s.x)).toBeGreaterThanOrEqual(s.width);
  }
});

test("Connections gives every station a row of its own", () => {
  const rows = (own: boolean) => new Set(layout(fleet([4, 2]), W, H, 1, own).stations.map((s) => s.y)).size;
  expect([rows(true), rows(false)]).toEqual([2, 1]);
});

test("Connections shares rows where only that leaves room for names", () => {
  const own = layout(fleet([20, 2, 1, 1, 1, 1]), W, H, 1, true);
  expect(own.lines).toBeGreaterThan(0);
  expect(new Set(own.stations.map((s) => s.y)).size).toBeLessThan(6);
});

test("machines that will never report a rate take no room for a climb", () => {
  const [rated, still] = [false, true].map((s) => layout(fleet([4]), W, H, 1, false, s));
  expect([rated?.lines, still?.lines]).toEqual([3, 3]);
  expect(still?.climb).toBeLessThan((rated?.climb ?? 0) / 2);
  const y = defined(still?.stations[0]).y;
  expect(Math.abs(y - (still?.climb ?? 0) / 2 + (still?.block ?? 0) / 2 - H / 2)).toBeLessThan(1); // in the middle
});

test("a station takes the room its name needs, and a longer name never pushes a machine out", () => {
  const named = (chars: number) => layout(fleet([4, 2]).map((g) => ({ ...g, chars })), W, H);
  expect(defined(named(4).stations[0]).width).toBeLessThan(defined(named(22).stations[0]).width);
  for (const chars of [4, 22, 300, 1e9]) check(named(chars), 6, `${chars} letters`);
});

test("names on the map get rows and columns for the browser's text size", () => {
  const usual = layout(fleet([4, 2]), W, H);
  const large = layout(fleet([4, 2]), W, H, 2);
  expect([usual.lines, usual.text, large.text]).toEqual([3, 1, 2]);
  expect(large.lines).toBeLessThan(3); // six machines with three lines of double text do not fit
  // Room per line of text, at any size of it.
  for (const text of [1, 1.25, 1.5, 2]) for (const n of [1, 3, 6, 12, 40]) {
    const L = layout(fleet([n]), W, H, text);
    if (!L.lines) continue;
    expect(L.block, `${n} at ${text}`).toBeGreaterThanOrEqual(defined([0, 26, 45, 70][L.lines]) * text - 1e-6);
    expect(L.pitch, `${n} at ${text}`).toBeGreaterThanOrEqual(defined([0, 60, 84, 112][L.lines]) * text - 1e-6);
    check(L, n, `${n} at ${text}`);
  }
});

test("pickMachine takes a machine's whole cell, which leans at the sweep above its airway", () => {
  const L = layout(fleet([4, 2]), W, H);
  const p = defined(L.machines.get("m1"));
  // Under the airway the cell stands upright: left edge in, right edge the next machine's.
  expect(pickMachine(L, p.left, p.y + 5)).toBe("m1");
  expect(pickMachine(L, p.left - 0.5, p.y + 5)).toBe("m0");
  expect(pickMachine(L, p.left + L.pitch, p.y + 5)).toBe("m2");
  expect(pickMachine(L, p.x, p.y + L.block - 0.5)).toBe("m1");
  expect(pickMachine(L, p.x, p.y + L.block)).toBeNull();
  // Over it the cell goes along with the climb: the top of a climb is its own machine's, though it stands over the next one.
  const up = L.reach;
  expect(pickMachine(L, p.x + L.mark + up / SWEEP, p.y - up)).toBe("m1");
  expect(pickMachine(L, p.left + up / SWEEP - 0.5, p.y - up)).toBe("m0");
  expect(pickMachine(L, p.left + L.climb / SWEEP, p.y - L.climb)).toBe("m1");
  expect(pickMachine(L, p.left + L.climb / SWEEP + 1, p.y - L.climb - 0.5)).toBeNull();
  // A station and the space beside the fleet are no machine.
  const s = defined(L.stations[0]);
  expect(pickMachine(L, s.x, s.y)).toBeNull();
  expect(pickMachine(L, W - 1, 1)).toBeNull();
});

test("an empty fleet and a one-machine fleet lay out without NaN", () => {
  const empty = layout([], W, H);
  expect([empty.machines.size, empty.stations.length, fastest(empty), ceiling(empty)]).toEqual([0, 0, null, 0]);
  expect(picture(empty, { selected: null }, null).over.flatMap((s) => s.p).every(Number.isFinite)).toBe(true);
  check(layout(fleet([1]), W, H), 1, "one");
});

test("lampOf reads the six machine states, and any other as one that needs a look", () => {
  expect(lampOf("running")).toBe("running");
  expect(lampOf("finished")).toBe("caution");
  expect(lampOf("unknown")).toBe("caution");
  expect(lampOf("failed")).toBe("failed");
  expect(lampOf("refused")).toBe("failed");
  expect(lampOf("stopped")).toBe("idle");
  expect(lampOf("anything-else")).toBe("caution");
  // The guard lampOf reads through: exactly the six known states pass,
  // near-miss spellings (case, whitespace, prototype names) never do — a
  // looser membership check would let a stranger wire string pick a lamp.
  for (const known of ["running", "finished", "unknown", "failed", "refused", "stopped"]) {
    expect(isMachineState(known), known).toBe(true);
  }
  for (const stranger of ["Running", " running", "running ", "", "idle", "caution", "constructor", "toString", "__proto__"] as unknown[]) {
    expect(isMachineState(stranger), JSON.stringify(stranger)).toBe(false);
  }
  expect(isMachineState(null)).toBe(false);
  expect(isMachineState(42)).toBe(false);
  expect(isMachineState(undefined)).toBe(false);
});

test("the four states differ by shape as well as by color, and the two that need a look are larger", () => {
  const width = (s: Shape): number => { const xs = s.p.filter((_, i) => i % 2 === 0); return Math.max(...xs) - Math.min(...xs); };
  const height = (s: Shape): number => { const ys = s.p.filter((_, i) => i % 2 === 1); return Math.max(...ys) - Math.min(...ys); };
  const [running, caution, failed, idle] = (["running", "caution", "failed", "idle"] as const satisfies Lamp[]).map((l) => stateMark(l, 50, 50, 5));
  for (const [lamp, shapes] of [["running", running], ["caution", caution], ["failed", failed], ["idle", idle]] as const) expect(defined(shapes?.[0]).c).toBe(LAMP_COLOR[lamp]);
  expect(defined(running?.[0]).p.length).toBeGreaterThan(40); // a filled disc
  expect(running).toHaveLength(1);
  expect(caution).toHaveLength(2); // an open ring, its stroke 2px wide
  expect(defined(caution?.[1]).c).toBe(COLORS.night);
  expect((width(defined(caution?.[0])) - width(defined(caution?.[1]))) / 2).toBeCloseTo(2, 9);
  expect(defined(failed?.[0]).p).toHaveLength(8); // a diamond on its corner
  expect(defined(failed?.[0]).p.slice(0, 2)).toEqual([57.5, 50]);
  expect(width(defined(idle?.[0])) / height(defined(idle?.[0]))).toBeCloseTo(10 / 3, 9); // a short flat bar
  expect(width(defined(failed?.[0]))).toBeGreaterThan(width(defined(running?.[0])));
  expect(width(defined(caution?.[0]))).toBeGreaterThan(width(defined(running?.[0])));
});

test("stepMachine walks layout order and wraps for keyboard use", () => {
  const L = layout(fleet([3]), W, H);
  const ids = [...L.machines.keys()];
  expect(stepMachine(L, null, 1)).toBe(ids[0] ?? "");
  expect(stepMachine(L, null, -1)).toBe(ids[ids.length - 1] ?? "");
  expect(stepMachine(L, ids[0] ?? "", 1)).toBe(ids[1] ?? "");
  expect(stepMachine(L, ids[0] ?? "", -1)).toBe(ids[ids.length - 1] ?? "");
  expect(stepMachine(L, "gone", 1)).toBe(ids[0] ?? "");
  // JS remainder keeps the dividend's sign: steps back past the start must still wrap, by any count.
  expect(stepMachine(L, ids[1] ?? "", -5)).toBe(ids[2] ?? "");
  expect(stepMachine(L, ids[0] ?? "", -4)).toBe(ids[2] ?? "");

  expect(stepMachine(layout([], W, H), null, 1)).toBeNull();
  // Whole steps only: a fractional count truncates, NaN holds position, an infinity
  // steps as one in its sign's direction, and a step larger than the fleet wraps.
  expect(stepMachine(L, ids[0] ?? "", 1.5)).toBe(ids[1] ?? "");
  expect(stepMachine(L, ids[1] ?? "", Number.NaN)).toBe(ids[1] ?? ""); // NaN stays put (see above)
  expect(stepMachine(L, ids[0] ?? "", Number.NaN)).toBe(ids[0] ?? "");
  expect(stepMachine(L, ids[1] ?? "", Number.POSITIVE_INFINITY)).toBe(ids[2] ?? "");
  expect(stepMachine(L, ids[0] ?? "", -5)).toBe(ids[1] ?? "");
  expect(stepMachine(L, ids[0] ?? "", 7)).toBe(ids[1] ?? "");
  // Past the safe-integer range the count has already rounded (9007199254740993
  // reads as ...992, whose remainder mod 3 would land elsewhere): step once.
  expect(stepMachine(L, ids[0] ?? "", 9007199254740992)).toBe(ids[1] ?? "");
  expect(stepMachine(L, ids[0] ?? "", -9007199254740992)).toBe(ids[2] ?? "");
});

test("stepRow goes to the machine above or below, and on in order from the last row", () => {
  const L = layout(fleet([4, 2, 3]), W, H, 1, true); // m0-m3, m4-m5, m6-m8
  expect(stepRow(L, "m1", 1)).toBe("m5");
  expect(stepRow(L, "m3", 1)).toBe("m5"); // the nearest there is
  expect(stepRow(L, "m5", 1)).toBe("m7");
  expect(stepRow(L, "m5", -1)).toBe("m1");
  expect(stepRow(L, "m8", 1)).toBe("m0");
  expect(stepRow(L, "m0", -1)).toBe("m8");
  expect(stepRow(L, null, 1)).toBe("m0");
  expect(stepRow(L, "gone", -1)).toBe("m8");
  expect(stepRow(layout([], W, H), null, 1)).toBeNull();
});

test("linkOf knows every transport by the first word of a backend", () => {
  for (const [backend, link] of [["grok", "tailcat relay"], ["agy", "tailcat relay"], ["ssh", "SSH"], ["provider", "SSH"], ["ssh myhost", "SSH"], ["ssh-myhost", "link"], ["mystery", "link"], ["constructor", "link"], ["__proto__", "link"]] as const) {
    expect(linkOf(backend), backend).toBe(link);
  }
});

const rated = (...rates: (number | null)[]): Layout => layout([{ name: "grok", machines: rates.map((rate, i): MachineNode => ({ id: `m${i}`, label: "", detail: "", lamp: "running", backend: "grok", rate })) }], W, H);

test("the scale ends at the next round figure, and no rate means no scale", () => {
  for (const [rate, full] of [[169, 200], [788, 800], [1000, 1000], [1001, 1200], [12, 12], [13, 15], [0.4, 0.4], [0.41, 0.5]] as const) expect(ceiling(rated(5e-3, rate)), String(rate)).toBeCloseTo(full, 9);
  for (const none of [[], [0], [null], [Number.NaN], [-4], [Number.POSITIVE_INFINITY]]) expect(ceiling(rated(...none))).toBe(0);
  for (const far of [Number.MAX_VALUE, Number.MIN_VALUE]) expect(ceiling(rated(far))).toBeGreaterThanOrEqual(far);
  expect(fastest(rated(3, 9, 9, null))?.id).toBe("m1");
  // Half of it has a line of its own only where the figure clears the station's name.
  expect(scaleLines(rated(5))).toEqual([1, 0.5]);
  expect(scaleLines(layout(fleet([4, 2]), W, 170))).toEqual([1]);
  expect(scaleLines(layout(fleet([200]), 300, 200))).toEqual([]);
});

const tall = (s: Shape): number => { const ys = s.p.filter((_, i) => i % 2 === 1); return Math.max(...ys) - Math.min(...ys); };

test("a climb is as high as its rate on the scale, leans at the sweep and ends in a flat edge at the exact height", () => {
  const L = rated(200, 100, 50, 0, null, Number.NaN);
  const { climbs, tops } = picture(L, { selected: null }, null);
  // Zero is a reading: an edge on the airway. No reading draws nothing at all.
  expect(climbs).toHaveLength(3);
  expect(tops).toHaveLength(4);
  for (const [i, share] of [1, 0.5, 0.25].entries()) {
    const at = defined(L.machines.get(`m${i}`));
    const [x0, y0, x1, , x2, y2, x3, y3] = defined(climbs[i]).p as [number, number, number, number, number, number, number, number];
    expect(y0).toBe(Math.round(at.y));
    expect(y0 - y3).toBeCloseTo(L.reach * share, 9);
    expect((y0 - y3) / (x3 - x0)).toBeCloseTo(14 / 11, 9);
    expect([x1 - x0, x2 - x3]).toEqual([L.fin, L.fin].map((v) => expect.closeTo(v, 9)));
    expect(y2).toBe(y3);
    expect(defined(tops[i]).p.slice(0, 4)).toEqual([x3, y3, x2, y3]);
  }
  expect(defined(tops[3]).p[1]).toBe(Math.round(defined(L.machines.get("m3")).y));
  // Nothing leaves the map, the last column's climb included.
  for (const s of [...climbs, ...tops]) for (let i = 0; i < s.p.length; i += 2) expect(defined(s.p[i])).toBeLessThanOrEqual(W);
});

test("the fastest machine is the bright one, the picked one the route's color, whichever is which", () => {
  const colors = (selected: string | null) => picture(rated(50, 200, 100), { selected }, null).climbs.map((s) => s.c);
  expect(colors(null)).toEqual([FIN, FIN_TOP, FIN]);
  expect(colors("m0")).toEqual([FIN_ROUTE, FIN_TOP, FIN]);
  expect(colors("m1")).toEqual([FIN, FIN_ROUTE, FIN]);
  const lum = (hex: string): number => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * defined([0.2126, 0.7152, 0.0722][i]), 0);
  for (const c of [FIN, FIN_TOP, FIN_ROUTE, COLORS.ruleFaint]) expect((lum(c) + 0.05) / (lum(COLORS.night) + 0.05), c).toBeGreaterThanOrEqual(3);
});

test("an airway is as heavy as the throughput it still carries", () => {
  const L = rated(100, 100, 100, 100);
  const airway = picture(L, { selected: null }, null).under.filter((s) => s.c === COLORS.ruleFaint);
  expect(airway.map(tall)).toEqual([6, 5, 4, 3]); // 2px for the airway itself, up to 4 for the traffic
  expect(picture(rated(null, null), { selected: null }, null).under.filter((s) => s.c === COLORS.ruleFaint).map(tall)).toEqual([2, 2]);
});

test("a route runs from the station straight to its machine and turns at the sweep where it changes rows", () => {
  const L = layout(fleet([24, 4], { rate: 10 }), W, H);
  const s = defined(L.stations[0]);
  const second = defined(s.rows[1]);
  const id = defined(second.machines[1]).id;
  const at = defined(L.machines.get(id));
  const { routes, over } = picture(L, { selected: id }, "m2");
  expect(routes.map((r) => r.selected)).toEqual([true, false]);
  const [from, down, on, to] = defined(routes[0]).points;
  expect([from, to]).toEqual([{ x: s.x, y: s.y }, { x: at.x, y: at.y }]);
  expect(defined(down).x).toBe(s.x);
  expect(defined(on).y).toBe(second.y);
  expect((defined(on).y - defined(down).y) / (defined(on).x - defined(down).x)).toBeCloseTo(14 / 11, 9);
  expect(defined(routes[1]).points).toEqual([{ x: s.x, y: s.y }, { x: defined(L.machines.get("m2")).x, y: s.y }]);
  // The ring around the picked machine goes over everything else, so no neighbour cuts it.
  const ring = over.findLastIndex((shape) => shape.c === COLORS.route);
  expect(over.slice(ring + 1).map((shape) => shape.c)).toEqual([COLORS.night, COLORS.green]);
});

test("the ring of the picked machine stays inside its cell at every density", () => {
  for (const n of [1, 6, 40, 200, 1000]) {
    const L = layout(fleet([n]), W, H);
    const id = `m${Math.floor(n / 2)}`;
    const at = defined(L.machines.get(id));
    const { over } = picture(L, { selected: id }, null);
    const ring = defined(over.findLast((s) => s.c === COLORS.route));
    const r = Math.max(...ring.p.filter((_, i) => i % 2 === 0)) - at.x;
    expect(r, `${n}`).toBeGreaterThan(L.mark);
    expect(r + L.mark, `${n}`).toBeLessThanOrEqual(Math.max(L.pitch, L.mark * 2.3)); // no neighbour's mark under it
  }
});

test("reviews in flight stand on their machine's climb, as many as it has room for", () => {
  const machines = [3, 0, null, 500].map((flight, i): MachineNode => ({ id: `m${i}`, label: "", detail: "", lamp: "running", backend: "b", rate: 100, flight }));
  const L = layout([{ name: "b", machines }], W, H);
  const { traffic } = picture(L, { selected: null }, null);
  expect(traffic).toHaveLength(2);
  expect(defined(traffic[0]).n).toBe(3);
  expect(defined(traffic[1]).n).toBe(Math.floor(L.reach / 7));
  for (const t of traffic) expect((t.a.y - t.b.y) / (t.b.x - t.a.x)).toBeCloseTo(SWEEP, 1);
});

test("a band keeps its width through a turn and holds a bad point back", () => {
  const p = band([{ x: 0, y: 0 }, { x: 0, y: 20 }, { x: 11, y: 34 }], 4);
  expect(p.slice(0, 4)).toEqual([2, 0, -2, 0]);
  const [lx, ly, rx, ry] = p.slice(4, 8) as [number, number, number, number];
  expect([(lx + rx) / 2, (ly + ry) / 2]).toEqual([expect.closeTo(0, 9), expect.closeTo(20, 9)]);
  // Both corners of the joint are 2px off both lines: a mitre, not a pinch.
  for (const [x, y] of [[lx, ly], [rx, ry]] as const) {
    expect(Math.abs(x)).toBeCloseTo(2, 9);
    expect(Math.abs((x * 14 - (y - 20) * 11) / Math.hypot(14, 11))).toBeCloseTo(2, 9);
  }
  expect(band([{ x: 5, y: 5 }, { x: 5, y: 5 }], 4).every(Number.isFinite)).toBe(true);
});

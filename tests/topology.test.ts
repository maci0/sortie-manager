import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { link } from "../web/viz/flow.ts";
import { dotRadius, groupByBackend, hubCaption, isMachineState, routeCaption, lampOf, layout, pickMachine, stepMachine, type Graph, type MachineNode } from "../web/viz/model.ts";

function fleet(n: number): Graph {
  const machines: MachineNode[] = Array.from({ length: n }, (_, i) => ({ id: `m${i}`, label: `m${i}`, detail: "", lamp: "running", backend: i % 3 ? "grok" : "ssh host" }));
  return { machines, selected: null, activity: null };
}
const W = 900;
const H = 400;

test("a small fleet keeps one labelled row per machine", () => {
  const L = layout(fleet(6), W, H);
  expect(L.cell).toBeNull();
  expect(new Set([...L.machines.values()].map((p) => p.x)).size).toBe(1);
  const p = defined(L.machines.get("m4"));
  expect(pickMachine(L, p.x + 100, p.y)).toBe("m4"); // labels accept hits
});

test("200 machines pack into a grid inside the panel, none overlapping, each one pickable", () => {
  const g = fleet(200);
  const L = layout(g, W, H);
  expect(L.cell).not.toBeNull();
  const spots = new Set<string>();
  for (const [id, p] of L.machines) {
    expect(p.x).toBeGreaterThan(0);
    expect(p.x).toBeLessThan(W);
    expect(p.y).toBeGreaterThan(0);
    expect(p.y).toBeLessThan(H);
    spots.add(`${p.x},${p.y}`);
    expect(pickMachine(L, p.x, p.y)).toBe(id);
  }
  expect(spots.size).toBe(200);
  expect(pickMachine(L, 5, 5)).toBeNull();
  const hub = defined(L.backends.get("grok"));
  const block = g.machines.filter((m) => m.backend === "grok").map((m) => defined(L.machines.get(m.id)));
  expect(hub.x).toBeLessThan(Math.min(...block.map((p) => p.x))); // the hub sits left of its block
  expect(hub.y).toBeGreaterThan(Math.min(...block.map((p) => p.y)) - defined(L.cell));
  expect(hub.y).toBeLessThan(Math.max(...block.map((p) => p.y)) + defined(L.cell));
});

test("many hubs in a short panel stay inside it", () => {
  const machines: MachineNode[] = Array.from({ length: 200 }, (_, i) => ({ id: `m${i}`, label: "", detail: "", lamp: "running", backend: `ssh host-${i % 20}` }));
  const L = layout({ machines, selected: null, activity: null }, W, 300);
  for (const p of [...L.machines.values(), ...L.backends.values()]) {
    expect(p.y).toBeGreaterThan(0);
    expect(p.y).toBeLessThan(300);
  }
});

test("more hubs than one stack can hold go side by side, each machine inside the panel and each caption in its own stack", () => {
  // From the 19th SSH host on, machines were below the edge of the map in a 1440x960 window.
  // Low and narrow maps: from the 37th and the 17th on.
  for (const [hosts, w, h] of [[20, 1046, 267], [30, 1046, 267], [45, 1046, 267], [60, 1046, 267], [80, 1000, 168], [40, 296, 239]] as const) {
    const machines: MachineNode[] = Array.from({ length: hosts > 60 || w < 1000 ? hosts : 200 }, (_, i) => ({ id: `m${i}`, label: "", detail: "", lamp: "running", backend: `ssh host-${i % hosts}` }));
    const L = layout({ machines, selected: null, activity: null }, w, h);
    const r = dotRadius(L);
    for (const [id, p] of L.machines) {
      expect(p.y - r).toBeGreaterThan(0);
      expect(p.y + r).toBeLessThan(h);
      expect(p.x + r).toBeLessThan(w);
      expect(pickMachine(L, p.x, p.y)).toBe(id);
    }
    const hubs = [...L.backends.values()];
    expect(new Set(hubs.map((b) => `${b.x},${b.y}`)).size).toBe(hosts);
    for (const b of hubs) {
      const left = b.x - (b.x % L.stack);
      for (const p of L.machines.values()) expect(p.x > b.x || p.x < left).toBe(true); // no machine under the caption
    }
  }
});

test("machines lie inside the map however many hosts there are, and as large as the split allows", () => {
  const hosts = (n: number, each: number) => layout({ machines: Array.from({ length: n * each }, (_, i): MachineNode => ({ id: `m${i}`, label: "", detail: "", lamp: "running", backend: `ssh host-${i % n}` })), selected: null, activity: null }, w, h);
  let w = 0;
  let h = 0;
  for ([w, h] of [[294, 239], [650, 230], [928, 280], [1400, 340]] as const) {
    for (const n of [5, 18, 30, 43, 80, 137, 200]) for (const each of [1, 8, 20]) {
      const L = hosts(n, each);
      const r = dotRadius(L);
      for (const [id, p] of L.machines) {
        const where = `${n} hosts with ${each} on ${w}x${h}: ${id} at ${p.x},${p.y}`;
        expect(p.x - r >= 0 && p.x + r <= w && p.y - r >= 0 && p.y + r <= h, where).toBe(true);
        expect(pickMachine(L, p.x, p.y), where).toBe(id);
      }
    }
  }
  // The smallest squares were kept once there were two stacks, with half of the map empty.
  [w, h] = [928, 280];
  expect(defined(hosts(18, 1).cell)).toBeGreaterThan(14);
});

test("names on the map get rows and columns for the browser's text size", () => {
  const L = layout(fleet(9), W, H);
  const large = layout(fleet(9), W, H, 1.5);
  expect([L.cell, L.text, large.text]).toEqual([null, 1, 1.5]);
  expect(large.cell).not.toBeNull(); // nine rows of 45 px do not fit
  const few = layout(fleet(6), W, H, 1.5);
  const [a, b] = [...few.machines.values()];
  expect(defined(b).y - defined(a).y).toBeGreaterThanOrEqual(45);
  expect(defined(a).x).toBe(W - 420);
  expect(pickMachine(few, defined(a).x + 400, defined(a).y + 20)).toBe("m1"); // grok sorts before ssh
});

test("pickMachine hits exactly the half-cell square in the grid branch (inclusive edge)", () => {
  // The grid arm admits |d| <= cell/2 on both axes: a click on the shared edge
  // belongs to the first machine in map order, and one pixel past it belongs
  // to the next. Exact-centre picks alone pass even with the edge flipped.
  const L = layout(fleet(200), W, H);
  const cell = defined(L.cell);
  const p = defined(L.machines.get("m0"));
  expect(pickMachine(L, p.x + cell / 2 - 1, p.y)).toBe("m0");
  expect(pickMachine(L, p.x + cell / 2, p.y)).toBe("m0");
  expect(pickMachine(L, p.x + cell / 2 + 1, p.y)).not.toBe("m0");
  expect(pickMachine(L, p.x, p.y + cell / 2 - 1)).toBe("m0");
  expect(pickMachine(L, p.x, p.y + cell / 2)).toBe("m0");
  expect(pickMachine(L, p.x, p.y + cell / 2 + 1)).not.toBe("m0");
});

test("pickMachine in the label branch admits 13px and the 280px label reach, not 14", () => {
  // The label arm is strict on purpose: |dy| < 14 and x-open (-14, +280) about
  // the dot. Pinning only the dot centre would pass with every bound widened.
  const L = layout(fleet(3), W, H);
  expect(L.cell).toBeNull();
  const p = defined(L.machines.get("m0"));
  expect(pickMachine(L, p.x, p.y - 13)).toBe("m0");
  expect(pickMachine(L, p.x, p.y - 14)).toBeNull();
  expect(pickMachine(L, p.x, p.y + 14)).toBeNull();
  expect(pickMachine(L, p.x - 13, p.y)).toBe("m0");
  expect(pickMachine(L, p.x - 14, p.y)).toBeNull();
  expect(pickMachine(L, p.x + 279, p.y)).toBe("m0");
  expect(pickMachine(L, p.x + 280, p.y)).toBeNull();
});

test("a narrow panel keeps the packed grid on-canvas instead of past its right edge", () => {
  // Short and narrow: rows no longer fit, so the grid branch runs. At the fixed gx=470 every dot
  // sat outside a 200px panel and nothing drew; the grid now pulls left until one cell fits.
  for (const [w, h] of [[200, 150], [320, 240], [480, 200]] as const) {
    const L = layout(fleet(200), w, h);
    expect(L.cell).not.toBeNull();
    for (const [id, p] of L.machines) {
      expect(p.x).toBeGreaterThan(0);
      expect(p.x).toBeLessThan(w);
      expect(pickMachine(L, p.x, p.y)).toBe(id);
    }
  }
  // Wide panels keep the unclamped label room: the grid column and cell are unchanged at 900px.
  const wide = layout(fleet(200), W, H);
  expect(wide.cell).toBe(24);
  expect(Math.min(...[...wide.machines.values()].map((p) => p.x))).toBe(482);
});

test("an empty fleet and a one-machine fleet lay out without NaN", () => {
  expect(layout(fleet(0), W, H).machines.size).toBe(0);
  const p = defined(layout(fleet(1), W, H).machines.get("m0"));
  expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
});

test("dotRadius, hubCaption and lampOf state the diagram constants", () => {
  expect(dotRadius(layout(fleet(2), W, H))).toBe(5);
  // 200-machine grid at 900x400 pins cell 24, so the dot fills 34% of it: 24 * 0.34.
  expect(layout(fleet(200), W, H).cell).toBe(24);
  expect(dotRadius(layout(fleet(200), W, H))).toBe(8.16);
  // Degenerate-grid floor: a cell below the floor still draws a 1.5px dot, never 0.
  expect(dotRadius({ backends: new Map(), machines: new Map(), cell: 1, stack: 100, text: 1, groups: new Map() })).toBe(1.5);
  expect(dotRadius({ backends: new Map(), machines: new Map(), cell: 10, stack: 100, text: 1, groups: new Map() })).toBeCloseTo(3.4, 12);
  expect(hubCaption("grok", 3)).toBe("tailcat relay \u00b7 3");
  expect(hubCaption("ssh host-1", 2)).toBe("SSH \u00b7 2");
  expect(hubCaption("mystery", 1)).toBe("link \u00b7 1");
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

test("a grid with empty backends lays out no NaN hubs", () => {
  const L = layout({ machines: [], selected: null, activity: null }, W, 300);
  expect(L.backends.size).toBe(0);
  const small = layout({ machines: [], selected: null, activity: null }, W, H);
  expect(small.backends.size).toBe(0);
});

test("stepMachine walks layout order and wraps for keyboard use", () => {
  const L = layout(fleet(3), W, H);
  const ids = [...L.machines.keys()];
  expect(stepMachine(L, null, 1)).toBe(ids[0] ?? "");
  expect(stepMachine(L, null, -1)).toBe(ids[ids.length - 1] ?? "");
  expect(stepMachine(L, ids[0] ?? "", 1)).toBe(ids[1] ?? "");
  expect(stepMachine(L, ids[0] ?? "", -1)).toBe(ids[ids.length - 1] ?? "");
  expect(stepMachine(L, "gone", 1)).toBe(ids[0] ?? "");
  // JS remainder keeps the dividend's sign: steps back past the start must still wrap, by any count.
  expect(stepMachine(L, ids[1] ?? "", -5)).toBe(ids[2] ?? "");
  expect(stepMachine(L, ids[0] ?? "", -4)).toBe(ids[2] ?? "");

  expect(stepMachine(layout(fleet(0), W, H), null, 1)).toBeNull();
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

test("hubCaption knows every LINK_OF transport, prefixing ssh hosts", () => {
  expect(hubCaption("grok", 2)).toBe("tailcat relay · 2");
  expect(hubCaption("agy", 2)).toBe("tailcat relay · 2");
  expect(hubCaption("ssh", 2)).toBe("SSH · 2");
  expect(hubCaption("provider", 2)).toBe("SSH · 2");
  expect(hubCaption("ssh myhost", 2)).toBe("SSH · 2"); // first word is the transport
  expect(hubCaption("ssh-myhost", 2)).toBe("link · 2"); // a hyphenated host is not the bare transport
});

test("groupByBackend buckets in first-seen order, preserving member order", () => {
  const a = { backend: "ssh", id: "a" };
  const b = { backend: "grok", id: "b" };
  const c = { backend: "ssh", id: "c" };
  const by = groupByBackend([a, b, c]);
  expect([...by.keys()]).toEqual(["ssh", "grok"]);
  expect(by.get("ssh")).toEqual([a, c]);
  expect(by.get("grok")).toEqual([b]);
  expect(groupByBackend([]).size).toBe(0);
});

test("link is the cubic with horizontal tangents: exact endpoints, midpoint pulled toward the shared mid-x", () => {
  const pts = link({ x: 0, y: 0 }, { x: 100, y: 40 }, 4);
  expect(pts).toHaveLength(5);
  expect(pts[0]).toEqual({ x: 0, y: 0 });
  expect(pts[4]).toEqual({ x: 100, y: 40 });
  // At t=0.5 the cubic with both control points at mid-x (50) gives x=50, y=20 exactly.
  expect(defined(pts[2]).x).toBeCloseTo(50, 12);
  expect(defined(pts[2]).y).toBeCloseTo(20, 12);
  // Horizontal tangent at the start: the first step moves mostly in x, barely in y.
  expect(Math.abs(defined(pts[1]).y - defined(pts[0]).y)).toBeLessThan(Math.abs(defined(pts[1]).x - defined(pts[0]).x) / 3);
  expect(Math.abs(defined(pts[4]).y - defined(pts[3]).y)).toBeLessThan(Math.abs(defined(pts[4]).x - defined(pts[3]).x) / 3);
  // Degenerate steps collapse to a straight two-point segment, never NaN.
  expect(link({ x: 1, y: 2 }, { x: 3, y: 4 }, -2)).toEqual([{ x: 1, y: 2 }, { x: 3, y: 4 }]);
  expect(link({ x: 1, y: 2 }, { x: 3, y: 4 }, Number.NaN)).toHaveLength(2);
  // A finite but unallocatable step count clamps instead of throwing RangeError.
  const huge = link({ x: 0, y: 0 }, { x: 1, y: 1 }, 1e308);
  expect(huge.length).toBeLessThanOrEqual(1_000_001);
  expect(huge[0]).toEqual({ x: 0, y: 0 });
});

test("connection captions distinguish running and total machines at both widths", () => {
  const nodes = fleet(3).machines;
  defined(nodes[0]).lamp = "failed";
  expect(routeCaption("grok", nodes, 500)).toBe("grok · tailcat relay · 2/3 running");
  expect(routeCaption("grok", nodes, 120)).toBe("2/3 · grok");
});

test("routeCaption fits by display columns, not UTF-16 units, on non-ASCII hub names", () => {
  // Unknown backends caption as "link \u00b7 3/3 running" (21 columns after the name): the fit
  // threshold in px is (name columns + 21) * 7 whatever the spelling. UTF-16 units would
  // fit CJK wide text too wide (10 units but 20 columns) and combining/flag/ZWJ text too narrow.
  const nodesNamed = (name: string): MachineNode[] => Array.from({ length: 3 }, () => ({ id: "x", label: "", detail: "", lamp: "running" as const, backend: name }));
  const fits = (name: string, px: number): boolean => routeCaption(name, nodesNamed(name), px).includes("running");
  // NFD and NFC spellings of one name fit at the same width: units differ (25 vs 20), columns do not (20).
  expect(fits("cafe\u0301".repeat(5), (20 + 21) * 7)).toBe(true);
  expect(fits("caf\u00e9".repeat(5), (20 + 21) * 7)).toBe(true);
  expect(fits("cafe\u0301".repeat(5), (20 + 21) * 7 - 1)).toBe(false);
  // Wide text: 10 CJK characters are 20 columns, not 10 units.
  expect(fits("\u6a5f".repeat(10), (20 + 21) * 7)).toBe(true);
  expect(fits("\u6a5f".repeat(10), (20 + 21) * 7 - 1)).toBe(false);
  // One grapheme, two columns each: astral emoji, flag pairs, ZWJ families, composed Hangul Jamo.
  expect(fits("\u{1f600}".repeat(12), (24 + 21) * 7)).toBe(true);
  expect(fits("\u{1f1eb}\u{1f1f7}".repeat(5), (10 + 21) * 7)).toBe(true);
  expect(fits("\u{1f468}\u200d\u{1f469}\u200d\u{1f467}".repeat(3), (6 + 21) * 7)).toBe(true);
  expect(fits("\u1100\u1161\u11a8".repeat(4), (8 + 21) * 7)).toBe(true);
});

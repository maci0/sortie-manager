import { expect, test } from "bun:test";
import { dotRadius, hubCaption, lampOf, layout, pickMachine, stepMachine, type Graph, type MachineNode } from "../web/viz/model.ts";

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
  const p = L.machines.get("m4")!;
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
  const hub = L.backends.get("grok")!;
  const block = g.machines.filter((m) => m.backend === "grok").map((m) => L.machines.get(m.id)!);
  expect(hub.x).toBeLessThan(Math.min(...block.map((p) => p.x))); // the hub sits left of its block
  expect(hub.y).toBeGreaterThan(Math.min(...block.map((p) => p.y)) - L.cell!);
  expect(hub.y).toBeLessThan(Math.max(...block.map((p) => p.y)) + L.cell!);
});

test("many hubs in a short panel stay inside it", () => {
  const machines: MachineNode[] = Array.from({ length: 200 }, (_, i) => ({ id: `m${i}`, label: "", detail: "", lamp: "running", backend: `ssh host-${i % 20}` }));
  const L = layout({ machines, selected: null, activity: null }, W, 300);
  for (const p of [...L.machines.values(), ...L.backends.values()]) {
    expect(p.y).toBeGreaterThan(0);
    expect(p.y).toBeLessThan(300);
  }
});

test("an empty fleet and a one-machine fleet lay out without NaN", () => {
  expect(layout(fleet(0), W, H).machines.size).toBe(0);
  const p = layout(fleet(1), W, H).machines.get("m0")!;
  expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
});

test("dotRadius, hubCaption and lampOf state the diagram constants", () => {
  expect(dotRadius(layout(fleet(2), W, H))).toBe(5);
  expect(dotRadius(layout(fleet(200), W, H))).toBeGreaterThanOrEqual(1.5);
  expect(hubCaption("grok", 3)).toBe("tailcat relay \u00b7 3");
  expect(hubCaption("ssh host-1", 2)).toBe("SSH \u00b7 2");
  expect(hubCaption("mystery", 1)).toBe("link \u00b7 1");
  expect(lampOf("running")).toBe("running");
  expect(lampOf("finished")).toBe("caution");
  expect(lampOf("unknown")).toBe("caution");
  expect(lampOf("failed")).toBe("failed");
  expect(lampOf("refused")).toBe("failed");
  expect(lampOf("stopped")).toBe("idle");
  expect(lampOf("anything-else")).toBe("idle");
});

test("a grid with empty backends lays out no NaN hubs", () => {
  const L = layout({ machines: [], selected: null, activity: null }, W, 300);
  expect(L.backends.size).toBe(0);
  const small = layout({ machines: [], selected: null, activity: null }, W, H);
  expect(small.backends.size).toBe(0);
  expect(Number.isFinite(small.local.x) && Number.isFinite(small.local.y)).toBe(true);
});

test("stepMachine walks layout order and wraps for keyboard use", () => {
  const L = layout(fleet(3), W, H);
  const ids = [...L.machines.keys()];
  expect(stepMachine(L, null, 1)).toBe(ids[0] ?? "");
  expect(stepMachine(L, null, -1)).toBe(ids[ids.length - 1] ?? "");
  expect(stepMachine(L, ids[0] ?? "", 1)).toBe(ids[1] ?? "");
  expect(stepMachine(L, ids[0] ?? "", -1)).toBe(ids[ids.length - 1] ?? "");
  expect(stepMachine(L, "gone", 1)).toBe(ids[0] ?? "");
  expect(stepMachine(layout(fleet(0), W, H), null, 1)).toBeNull();
});

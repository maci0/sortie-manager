import { expect, test } from "bun:test";
import { layout, pickMachine, type Graph, type MachineNode } from "../web/viz/model.ts";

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
  expect(pickMachine(L, p.x + 100, p.y)).toBe("m4"); // the label is part of the target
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

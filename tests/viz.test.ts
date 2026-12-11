import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { advancePhase, COLORS, LAMP_COLOR } from "../web/viz/model.ts";

test("advancePhase advances by cycles per second times pulses and wraps into [0, 1)", () => {
  expect(advancePhase(0.9, 100, 0.12, 3)).toBeCloseTo(0.936, 9);
  expect(advancePhase(0, 1000, 1.2, 3)).toBeCloseTo(0.6, 9);
  expect(advancePhase(0.5, 10_000, 0.12, 3)).toBeCloseTo(0.1, 9);
});

test("advancePhase stays bounded over a long session and survives bad inputs without NaN", () => {
  let p = 0;
  for (let i = 0; i < 200_000; i++) p = advancePhase(p, 33.3, 1.32, 3);
  expect(p).toBeGreaterThanOrEqual(0);
  expect(p).toBeLessThan(1);
  expect(advancePhase(Number.NaN, 100, 1, 3)).toBeCloseTo(0.3, 12);
  expect(advancePhase(0.5, Number.NaN, 1, 3)).toBe(0.5);
  expect(advancePhase(0.5, 100, Number.POSITIVE_INFINITY, 3)).toBe(0.5);
  expect(advancePhase(0.5, 0, 1, 3)).toBe(0.5);
  expect(advancePhase(1.5, 0, 1, 3)).toBe(0.5);
  expect(advancePhase(-0.25, 0, 1, 3)).toBeCloseTo(0.75, 12);
});

test("the GPU pulse clock is a bounded CPU phase, not an unbounded shader time", () => {
  const src = readFileSync("web/viz/gpu.ts", "utf8");
  expect(src).toContain("advancePhase");
  expect(src).not.toMatch(/from "three\/tsl"[^;]*\btime\b/);
});

test("smoothstep edges in gpu.ts are all increasing (low < high)", () => {
  const src = readFileSync("web/viz/gpu.ts", "utf8");
  for (const m of src.matchAll(/smoothstep\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,/g)) {
    expect(Number(m[1])).toBeLessThan(Number(m[2])!);
  }
});

test("viz COLORS and lamp colours agree with the CSS custom properties they mirror", () => {
  const css = readFileSync("web/style.css", "utf8");
  const vars = new Map<string, string>();
  for (const m of css.matchAll(/(--[\w-]+):\s*(#[0-9a-fA-F]{6})/g)) vars.set(m[1]!, m[2]!.toLowerCase());
  const pairs: [string, string][] = [
    ["--night", COLORS.night],
    ["--panel", COLORS.panel],
    ["--rule", COLORS.rule],
    ["--text", COLORS.text],
    ["--dim", COLORS.dim],
    ["--cyan", COLORS.cyan],
    ["--magenta", COLORS.magenta],
    ["--amber", COLORS.amber],
    ["--red", COLORS.red],
    ["--green", COLORS.green],
    ["--green", LAMP_COLOR.running],
    ["--amber", LAMP_COLOR.caution],
    ["--red", LAMP_COLOR.failed],
  ];
  for (const [name, hex] of pairs) expect(vars.get(name), name).toBe(hex.toLowerCase());
  expect(css).toContain(`.lamp.idle { background: ${COLORS.idle}; }`);
});

import { defined } from "../defined.ts";
import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { LOGIN_PAGE, MARK } from "../src/loginpage.ts";
import { draw, type Lane } from "../web/history.ts";
import { type Camera, Color, type Mesh, type MeshBasicNodeMaterial, NormalBlending, type Object3D, Vector3, WebGPURenderer } from "three/webgpu";
import { createGpuScope, createGpuTopology } from "../web/viz/gpu.ts";
import { PotatoScope, PotatoTopology } from "../web/viz/potato.ts";
import { advancePhase, band, layout, picture, type Layout, type Point, type TopologyView, widthOf } from "../web/viz/flow.ts";
import { traces } from "../web/viz/trace.ts";
import { canvasScale, chartScale, COLORS, GRID_ALPHA, LAMP_COLOR, type Chart, type Graph, type Lamp, type MachineNode, type ScopeView } from "../web/viz/model.ts";

test("a ribbon keeps its direction where the next tangent has no finite length", () => {
  // A huge tangent squares to Infinity, which is above 0, and would be normalized to (0, 0): the corner would fall
  // onto the sample.
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("const lsq = t.lengthSq();");
  expect(gpu).toContain("lsq > 0 && Number.isFinite(lsq)");
});

test("the history plots finite readings only", () => {
  const history = readFileSync("web/history.ts", "utf8");
  expect(history).toContain("point.value === null || !Number.isFinite(point.value)");
  // So does the dot that rides on a lane.
  expect(history).toContain("result.points.filter(({ value }) => value !== null && Number.isFinite(value))");
});

test("the history canvas has the capped scale and whole pixels of the other canvases", () => {
  const history = readFileSync("web/history.ts", "utf8");
  expect(history).toContain("const scale = canvasScale();");
  // A canvas cuts off a part of a pixel, which moves every x. The scale is set and not multiplied, or it would grow
  // with each paint.
  expect(history).toContain("canvas.width = Math.round(width * scale);");
  expect(history).toContain("ctx.setTransform(scale, 0, 0, scale, 0, 0);");
  expect(history).toContain("if (!Number.isFinite(width) || width <= 0) return;");
});

/** Draws one lane, 600 by 64, and returns each fill and stroke with its color, opacity and points. */
function drawn(lane: Partial<Lane>): { does: string; color: string; alpha: number; width: number; at: number[] }[] {
  const calls: { does: string; color: string; alpha: number; width: number; at: number[] }[] = [];
  let path: number[] = [];
  const ctx = {
    fillStyle: "", strokeStyle: "", globalAlpha: 1, lineWidth: 1,
    setTransform() {}, beginPath() { path = []; }, moveTo(x: number, y: number) { path.push(x, y); }, lineTo(x: number, y: number) { path.push(x, y); },
    arc(x: number, y: number) { path.push(x, y); },
    stroke() { calls.push({ does: "line", color: this.strokeStyle, alpha: this.globalAlpha, width: this.lineWidth, at: path }); },
    fill() { calls.push({ does: "shape", color: this.fillStyle, alpha: this.globalAlpha, width: 0, at: path }); },
    fillRect(...box: number[]) { calls.push({ does: "box", color: this.fillStyle, alpha: this.globalAlpha, width: 0, at: box }); },
  };
  const canvas = { clientWidth: 600, clientHeight: 64, width: 0, height: 0, getContext: () => ctx } as unknown as HTMLCanvasElement;
  const had = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: { devicePixelRatio: 1 }, configurable: true });
  try {
    draw(canvas, { points: [], buckets: 1, max: 100, ticks: [], marks: [], ...lane });
  } finally {
    if (had) Object.defineProperty(globalThis, "window", had);
    else Reflect.deleteProperty(globalThis, "window");
  }
  return calls;
}
const at = (bucket: number, value: number | null, peak = value) => ({ bucket, value, peak });

test("a history lane has crisp gridlines from its top to its zero line, and at each tick, inside the canvas", () => {
  const calls = drawn({ ticks: [0.5] });
  // Under them an opaque plate: paper drops the color of the panel, and near-white traces would stand on white.
  expect(calls[0]).toEqual({ does: "box", color: COLORS.night, alpha: 1, width: 0, at: [0, 0, 600, 64] });
  // A half-pixel centre keeps each 1px line on one pixel row; 13.5 and 63.5 sit inside the 64px canvas.
  expect(calls.slice(1).map((c) => [c.color, c.width, ...c.at])).toEqual([[0, 63.5, 600, 63.5], [0, 38.5, 600, 38.5], [0, 13.5, 600, 13.5], [300.5, 13, 300.5, 63]].map((line) => [COLORS.grid, 1, ...line]));
});

test("a history lane draws the average as its line, the highest reading as its shade, and leaves gaps gray", () => {
  const points = [at(0, 0), at(1, 50, 100), at(4, 20), at(6, 100), at(7, 100)];
  const calls = drawn({ points, buckets: 11 }), by = (does: string, color: string) => calls.filter((c) => c.does === does && c.color === color).map((c) => ({ ...c, at: c.at.map((n) => Number(n.toFixed(3))) }));
  const x = (bucket: number) => Number((1 + 598 * bucket / 10).toFixed(3));
  // The line breaks where a bucket has no reading; a lone reading is a square.
  expect(by("line", COLORS.trace).map((c) => c.at)).toEqual([[x(0), 63, x(1), 38], [x(6), 13, x(7), 13]]);
  expect(by("box", COLORS.trace).map((c) => c.at)).toEqual([[x(4) - 2, 51, 4, 4]]);
  expect(by("shape", COLORS.trace).map((c) => [c.alpha, ...c.at])[0]).toEqual([0.22, x(0), 63, x(0), 63, x(1), 13, x(1), 63]);
  expect(by("box", COLORS.idle).map((c) => [c.at[0], Number(((c.at[0] ?? 0) + (c.at[2] ?? 0)).toFixed(3))])).toEqual([[61, 240], [240, 360], [420, 599]]);
  // Without a first reading the gap starts at the edge of the screen.
  expect(drawn({ points: [at(2, 5)], buckets: 11 }).filter((c) => c.color === COLORS.idle).map((c) => [c.at[0], c.at[2]])).toEqual([[0, 121], [121, 478]]);
  // The newest bucket has only begun: without a reading it is no gap yet.
  expect(drawn({ points: [at(0, 1), at(1, 1)], buckets: 3 }).filter((c) => c.color === COLORS.idle)).toEqual([]);
  expect(drawn({ points: [at(0, null), at(1, Infinity), at(2, Number.NaN)], buckets: 3 }).filter((c) => c.color === COLORS.trace)).toEqual([]);
});

test("a history lane marks lost work with a red diamond and warnings with an amber ring", () => {
  const marks = drawn({ marks: [{ at: 0.5, grave: false }, { at: 1, grave: true }] }).filter((c) => c.color === COLORS.red || c.color === COLORS.amber);
  expect(marks.map((c) => [c.does, c.color, c.at.length])).toEqual([["line", COLORS.amber, 4], ["line", COLORS.amber, 2], ["line", COLORS.red, 4], ["shape", COLORS.red, 8]]);
  // A mark at the newest moment stays whole inside the lane.
  expect(Math.max(...(marks[3]?.at.filter((_, n) => n % 2 === 0) ?? []))).toBeLessThanOrEqual(600);
});

test("the history canvas paints again when the window moves to a display of another scale", () => {
  const history = readFileSync("web/history.ts", "utf8");
  // A ResizeObserver does not tell of that.
  expect(history).toContain('import { COLORS, GRID_ALPHA, canvasScale, watchScale } from "./viz/model.ts";');
  expect(history).toContain("unwatch ??= watchScale(() => paint?.());");
  expect(history).toContain("unwatch?.(); unwatch = undefined;");
});

test("the browser suite looks at the pixels of Full graphics, not only at the name of the renderer", () => {
  const run = readFileSync("tests/browser/run.py", "utf8");
  // After a failed frame the name and the labels are there, and the canvas has only its clear color.
  expect(run).toContain("def assert_presented_canvas(page: Page, host_name: str) -> None:");
  expect(run).toContain('assert_presented_canvas(page, "topology")');
  expect(run).toContain('assert_presented_canvas(page, "scope")');
  expect(run.match(/assert_presented_canvas\(page, "topology"\)/g)?.length).toBe(3); // Plain, Full, and Full at its least height
  // Full must differ from Plain, or the plain renderer may have drawn both.
  expect(run).toContain('page.get_by_role("radio", name="Plain").check()');
  expect(run).toContain("def presented_pixels(page: Page, host_name: str) -> tuple[int, int, list[tuple[int, int, int]]]:");
  expect(run).toContain("differing > 0.001 * len(full_pixels)");
  expect(run).toContain("Full-vs-Plain topology pixels differ in");
  expect(run).toContain("len(lit) >= min_lit and distinct >= 8");
  expect(run).toContain("assert ch_lit[1] >= 20 and ch_lit[2] >= 20");
  expect(run).toContain("assert frac_in_cell(cx, cy) > 0.0005"); // each cell of the centre, not only the whole frame
  expect(run).toContain("centre > 0.002");
  // Another height and back gives the same picture, compared while nothing moves in it.
  const resized = run.indexOf("assert resized_pixels == full_pixels");
  const still = run.lastIndexOf('page.emulate_media(reduced_motion="reduce")', resized);
  expect(still).toBeGreaterThan(-1);
  expect(run.slice(still, resized)).toContain('resized_width, resized_height, resized_pixels = presented_pixels(page, "topology")');
});

test("advancePhase goes on by the cycles per second times the pulses, and stays in [0, 1)", () => {
  expect(advancePhase(0.9, 100, 0.12, 3)).toBeCloseTo(0.936, 9);
  expect(advancePhase(0, 1000, 1.2, 3)).toBeCloseTo(0.6, 9);
  expect(advancePhase(0.5, 10_000, 0.12, 3)).toBeCloseTo(0.1, 9);
});

test("advancePhase keeps the phase through a long session and bad inputs", () => {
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
  // Finite factors with an infinite product leave the phase as it is.
  expect(advancePhase(0.5, 100, 1e308, 1e308)).toBe(0.5);
  expect(advancePhase(0.5, 1e307, 1e307, 1)).toBe(0.5);
});

test("only the picked route has pulses, and their clock is a phase that does not grow", () => {
  const src = readFileSync("web/viz/gpu.ts", "utf8");
  expect(src.match(/advancePhase\(/g)?.length).toBe(1);
  expect(src).toContain("way.selected ? routeFlow : null");
  // A time that grows loses its steps in the float32 of a shader. `time` of three.js is one.
  expect(src).toMatch(/^import \{[^}]*\buniform\b[^}]*\} from "three\/tsl";/m);
  expect(src).not.toMatch(/import \{[^}]*\btime\w*\b[^}]*\} from "three\/tsl"|elapsedTime|getElapsed/i);
});

test("every smoothstep of the GPU shaders has its lower edge first", () => {
  const src = readFileSync("web/viz/gpu.ts", "utf8");
  const calls = [...src.matchAll(/smoothstep\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,/g)];
  expect(calls.length).toBe(2); // pulse head and tail; a third must be checked here too
  for (const m of calls) {
    expect(Number(m[1])).toBeLessThan(defined(Number(m[2])));
  }
});

test("the colors of the drawings are those of the style sheet, and each state has a shape of its own", () => {
  const css = readFileSync("web/style.css", "utf8");
  const vars = new Map<string, string>();
  // The first value of each counts: under prefers-contrast --hair and --grid take that of --rule.
  for (const m of css.matchAll(/(--[\w-]+):\s*(#[0-9a-fA-F]{6})/g)) if (!vars.has(defined(m[1]))) vars.set(defined(m[1]), defined(m[2]).toLowerCase());
  const pairs: [string, string][] = [
    ["--night", COLORS.night],
    ["--panel", COLORS.panel],
    ["--panel-raised", COLORS.raised],
    ["--hair", COLORS.hair],
    ["--rule", COLORS.rule],
    ["--text", COLORS.text],
    ["--dim", COLORS.dim],
    ["--cyan", COLORS.cyan],
    ["--route", COLORS.route],
    ["--amber", COLORS.amber],
    ["--red", COLORS.red],
    ["--idle", COLORS.idle],
    ["--green", COLORS.green],
    ["--green", LAMP_COLOR.running],
    ["--amber", LAMP_COLOR.caution],
    ["--red", LAMP_COLOR.failed],
  ];
  for (const [name, hex] of pairs) expect(vars.get(name), name).toBe(hex.toLowerCase());
  // Disc, open ring, diamond, flat bar.
  expect(css).toContain(".lamp.running { color: var(--green); }");
  expect(css).toContain(".lamp.caution { color: var(--amber); background: none; border: 2px solid; }");
  expect(css).toContain(".lamp.failed { color: var(--red); border-radius: 0; transform: rotate(45deg) scale(0.9); }");
  expect(css).toContain(".lamp.idle { color: var(--idle); border-radius: 0; clip-path: inset(0.15625rem 0); }");
  expect(css).toContain("@media (forced-colors: active) { .lamp.lamp, #alarm .lamp { color: CanvasText; } }");
  expect(css).toContain(`.stack .idle { background: var(--idle); }`);
  expect(css).not.toContain(`background: ${COLORS.idle};`);
  expect(css).not.toMatch(/#fff\b/);
  expect(COLORS.trace).toBe(COLORS.cyan);
  expect(COLORS.trace2).toBe(COLORS.text);
  // The middle between the first two (#70ccff and #f2f5ff), so that no third series takes the color of the route.
  expect(COLORS.trace3).toBe("#b1e1ff");
  expect(vars.get("--selection")).toBe(COLORS.selection.toLowerCase());
  expect(vars.get("--grid")).toBe(COLORS.grid.toLowerCase());
  expect(LOGIN_PAGE).toContain(`stroke: ${vars.get("--hair")}`);
});

test("controls have round corners and lamps are round", () => {
  const css = readFileSync("web/style.css", "utf8");
  expect(css).toContain("--radius: 0.5rem;");
  expect(css).toContain("border-radius: var(--radius);");
  expect(css).toMatch(/\.lamp \{[^}]*border-radius: 50%/);
  expect(css).toContain("border: 1px solid var(--hair);");
  expect(css).toContain(".mark { font-size: var(--step-1); --lh: 1.3; }");
  expect(css).toContain(".mark a { color: inherit; padding-block: 1px; text-decoration: none; text-transform: capitalize; }");
  expect(css).toContain("padding: 0.5rem 0.75rem; background: transparent; min-width: 0;");
});

test("lines are whole pixels high, those of pseudo-elements too", () => {
  // `*` does not match a pseudo-element. One in larger text than its element would inherit the pixels of the smaller text,
  // and the first reading of a chart would then move its heading.
  expect(readFileSync("web/style.css", "utf8")).toContain("\n*, ::before, ::after { line-height: round(var(--lh) * 1em, 1px); }");
  for (const sheet of new Bun.Glob("web/*.css").scanSync(".")) {
    if (sheet === "web/xterm.css") continue; // a copy of the package's
    expect(readFileSync(sheet, "utf8"), sheet).not.toMatch(/line-height: [\d.]+[;\s}]/);
  }
});

test("map, start page and heading take their ages from the time of the list, so a machine has one age on the page", () => {
  const app = readFileSync("web/app.ts", "utf8");
  expect(app).toContain("const since = (iso: string): string => sinceAt(parseInstantMs(iso), agesAt);");
  expect(app).toContain("view: view.value, now: agesAt, duration, since,");
  expect(app).toContain("age: sinceAt(memoOf(i).createdMs, agesAt),");
  expect(app).toContain("const now = nowMs();\n  agesAt = now;");
});

test("the marks of every chart are square, for where they end is the reading", () => {
  // The polygons that both renderers paint are compared below.
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  const potato = readFileSync("web/viz/potato.ts", "utf8");
  const insights = readFileSync("web/insights.ts", "utf8");
  expect(potato).not.toContain("ctx.arc(");
  expect(gpu).not.toContain("CircleGeometry");
  expect(potato).not.toMatch(/lineJoin = "round"/);
  expect(insights).not.toContain('"stroke-linejoin": "round"');
  // On the start page only the frame of a chart and that of a desktop have round corners.
  const rules = readFileSync("web/insights.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{};]+)\{[^{}]*border-radius/g);
  expect([...rules].map(([, selector]) => defined(selector).trim())).toEqual([":where(.dashboard) .rate-chart", ":where(.dashboard) .wall-screen"]);
});

test("a telemetry line has the color of a trace, never that of a state or of the picked machine", () => {
  const drawScope = readFileSync("web/telemetry.ts", "utf8");
  expect(drawScope).toContain("COLORS.trace");
  expect(drawScope).toContain("COLORS.trace2");
  expect(drawScope).not.toMatch(/COLORS\.(route|amber|red|green)/);
});

test("a maximum that is not positive and finite gives a chart no scale", () => {
  expect(chartScale(100)).toBe(100);
  expect(chartScale(0)).toBe(0);
  expect(chartScale(-5)).toBe(0);
  expect(chartScale(Number.NaN)).toBe(0);
  expect(chartScale(Number.POSITIVE_INFINITY)).toBe(0);
  const telemetry = readFileSync("web/telemetry.ts", "utf8");
  expect(telemetry).toContain("const NET_FLOOR_BPS = 64 * 1024;");
  expect(telemetry).toContain("const DISK_FLOOR_BPS = 1024 * 1024;");
});

test("the GPU canvas is opaque and clears to the color of the night plate", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("alpha: false");
  expect(gpu).toContain(`setClearColor(\`#\${COLORS.night.slice(1)}\`, 1)`);
});

test("a GPU error hands over to the plain renderer, once", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("r.debug.onShaderError = () => fireLost();");
  expect(gpu).toContain("r.onError = (info) => {");
  expect(gpu.match(/catch \(e\) \{\s*\n\s*console\.warn\("sortie-manager: GPU .*frame failed, using Canvas 2D", e\);\s*\n\s*fireLost\(\)/g)?.length).toBe(3); // the loop, a rebuild of the map and a draw of the charts
  expect(gpu).toContain("if (disposed || lostFired) return;");
});

test("three's own handlers of a lost device keep their renderer as this", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  // `onDeviceLost` sets `_isDeviceLost` on `this`. Unbound it throws: the views would go on drawing to the dead
  // device, and no plain picture would replace the old one.
  expect(gpu).toContain("r.onDeviceLost.bind(r)");
  expect(gpu).toContain("r.onError.bind(r)");
});

test("a GPU view that fails while it is built frees its renderer", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  // `makeRenderer` hands over its disposer as soon as the renderer exists. The caller never gets the view, so nothing
  // else could free the context, and each retry would leave one more.
  expect(gpu).toContain("if (partial) partial.dispose = dispose;");
  expect(gpu.match(/await partial\.dispose\?\.\(\)\.catch/g)?.length).toBe(1); // in `makeGpuView`, which builds both views
  expect(gpu).toContain("createGpuTopologyLive");
  expect(gpu).toContain("createGpuScopeLive");
});

test("the test for WebGL frees its context, for a browser allows only so many", () => {
  const app = readFileSync("web/app.ts", "utf8");
  expect(app).toContain('getExtension("WEBGL_lose_context")');
  expect(app).toContain("loseContext()");
});

test("disposing a renderer removes its canvas", () => {
  // After a failed build too: a cleared canvas left in the host would cover the plain picture.
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("try {\n      await r.dispose();\n    } finally {\n      r.domElement.remove();\n    }");
  expect(gpu.match(/r\.domElement\.remove\(\)/g)?.length).toBe(1);
});

test("a lost GPU is told once, and not after the view is gone", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("let lostFired = false;");
  expect(gpu).toContain("if (disposed || lostFired) return;");
  expect(gpu).toContain("const dispose = async () => {");
  expect(gpu).toContain("disposed = true;");
  expect(gpu).toContain("await r.dispose();"); // three's dispose is async: awaited so the context is freed before a successor mounts
  expect(gpu).toContain("await disposeRenderer().catch(");
  expect(gpu.match(/await disposeRenderer\(\)\.catch\(/g)?.length).toBe(1); // in `disposeGpuView`, which both views call
  expect(gpu.match(/\br\.dispose\(\)/g)?.length).toBe(1);
});

test("the graphics are mounted again only after the old views are gone", () => {
  const app = readFileSync("web/app.ts", "utf8");
  // A GPU view owns its host until its teardown has ended.
  expect(app).toContain("await disposeStep(topo?.dispose.bind(topo));");
  expect(app).toContain("await disposeStep(scope?.dispose.bind(scope));");
  expect(app).toContain("await oldTopo?.dispose();");
  expect(app).toContain("await oldScope?.dispose();");
  expect(app).toContain("await newTopo.dispose();");
  expect(app).toContain("await newScope.dispose();");
});

test("a map without a finite size still has finite points", () => {
  const groups = [{ name: "b", machines: [{ id: "a", label: "a", detail: "", lamp: "idle" as const, backend: "b", rate: 4 }] }];
  for (const [w, h] of [[Number.NaN, 100], [100, Number.NaN], [Number.POSITIVE_INFINITY, 100], [100, Number.NEGATIVE_INFINITY]] as const) {
    const L = layout(groups, w, h);
    expect(L.machines.size).toBe(1);
    const { under, climbs, tops, over } = picture(L, { selected: "a" }, "a");
    for (const v of [...L.stations, ...L.machines.values()].flatMap((p) => [p.x, p.y]).concat([...under, ...climbs, ...tops, ...over].flatMap((s) => s.p))) expect(Number.isFinite(v), `${w}x${h}`).toBe(true);
  }
});

test("a canvas longer than the GPU's limit is drawn with fewer pixels, for past it nothing is drawn", async () => {
  const ratios = spyOn(WebGPURenderer.prototype, "setPixelRatio");
  try {
    await onStage(async ({ host, size, ratio, lost }) => {
      const scope = await createGpuScope(host, lost);
      ratio(2);
      scope.render([busyChart([1, 2])], [scopeRow()], 2);
      expect(ratios.mock.lastCall).toEqual([2]);
      size(1048, 5506);
      scope.render([busyChart([1, 2])], [scopeRow()], 2);
      expect(Number(ratios.mock.lastCall?.[0]) * 5506).toBeCloseTo(8192, 6);
      await scope.dispose();
    });
  } finally {
    ratios.mockRestore();
  }
});

test("with large text on a phone the station gives room before the machines lose their names", () => {
  const groups = [{ name: "grok", chars: 4, machines: fleet([4]).g.machines }, { name: "build-01", chars: 8, machines: fleet([2]).g.machines }];
  for (const w of [364, 340, 310]) expect(layout(groups, w, 640, 2).lines, String(w)).toBe(1);
});

test("canvasScale is at most 2, and 1 for a ratio that is not positive and finite", () => {
  const withDpr = (v: number) => {
    Object.defineProperty(globalThis, "window", { value: { devicePixelRatio: v }, configurable: true });
    return canvasScale();
  };
  const prev = (globalThis as { window?: { devicePixelRatio?: number } }).window?.devicePixelRatio;
  try {
    expect(withDpr(3)).toBe(2);
    expect(withDpr(1.5)).toBe(1.5);
    expect(withDpr(Number.NaN)).toBe(1);
    expect(withDpr(Number.POSITIVE_INFINITY)).toBe(1);
    expect(withDpr(0)).toBe(1);
    expect(withDpr(-2)).toBe(1);
    // A canvas longer than the GPU draws loses sharpness, not its picture.
    expect(withDpr(2) && [canvasScale(4096, 8192), canvasScale(5506, 8192) * 5506, canvasScale(20000, 8192) * 20000]).toEqual([2, expect.closeTo(8192, 6), expect.closeTo(8192, 6)]);
  } finally {
    if (prev === undefined) delete (globalThis as { window?: unknown }).window;
    else Object.defineProperty(globalThis, "window", { value: { devicePixelRatio: prev }, configurable: true });
  }
});

test("a GPU mesh is drawn in one pass, not once for each side", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  // One factory makes the material of every mesh.
  expect(gpu.match(/forceSinglePass: true/g)?.length).toBe(1);
  expect(gpu.match(/new MeshBasicNodeMaterial\(/g)?.length).toBe(1);
  expect(gpu).toContain("GPU device/context lost, using Canvas 2D");
});

test("the gridlines of both renderers are opaque, in the grid color as it looks on the night plate", () => {
  const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
  const night = rgb(COLORS.night);
  const mixed = rgb(COLORS.grid).map((c, i) => Math.round(c * GRID_ALPHA + (night[i] ?? 0) * (1 - GRID_ALPHA)));
  expect(rgb(COLORS.gridline)).toEqual(mixed);
  for (const f of ["gpu", "potato", "trace", "flow"]) expect(readFileSync(`web/viz/${f}.ts`, "utf8"), f).not.toContain("GRID_ALPHA");
});

test("the pulses of a route go on from where they stood when they were held", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  // Whatever holds them leaves the phase alone: set to 0 they would jump.
  expect(gpu.match(/routeFlow\.value = [^;]+;/g)).toEqual(["routeFlow.value = routePhase;"]);
});

test("a remount disposes both GPU views even when the first dispose rejects", () => {
  const app = readFileSync("web/app.ts", "utf8");
  // On a lost device the map may reject. The charts would keep their context, and no view would be mounted.
  const start = app.indexOf("await disposeStep(topo?.dispose.bind(topo));");
  expect(start).toBeGreaterThan(-1);
  const end = app.indexOf("topo = null;", start);
  const leg = app.slice(start, end);
  expect(leg.indexOf("topo?.dispose.bind(topo)")).toBeLessThan(leg.indexOf("scope?.dispose.bind(scope)"));
  expect(app).toContain("graphics view dispose failed during remount");
});

test("a browser without WebGPU and WebGL2 does not download the GPU chunk", () => {
  const app = readFileSync("web/app.ts", "utf8");
  const probe = app.indexOf('getContext("webgl2")');
  const gpuImport = app.indexOf('import("./viz/gpu.ts")');
  expect(probe).toBeGreaterThan(-1);
  const potatoFirst = app.indexOf("await mountPotato(topoHost, scopeHost, gen);");
  expect(potatoFirst).toBeGreaterThan(-1);
  expect(potatoFirst).toBeLessThan(probe);
  expect(probe).toBeLessThan(gpuImport);
  expect(app).toContain("if (!gpuCapable) return;");
});

test("every edge of the mark is level or on the sweep: 14 up for 11 across", () => {
  const edges: [number, number][] = [];
  let [x, y, startX, startY] = [0, 0, 0, 0];
  const go = (nx: number, ny: number) => { edges.push([nx - x, ny - y]); [x, y] = [nx, ny]; };
  for (const [, op, args] of MARK.matchAll(/([MLHhlz])([^MLHhlz]*)/g)) {
    const n = (defined(args).match(/-?[\d.]+/g) ?? []).map(Number);
    if (op === "z") { go(startX, startY); continue; }
    if (op === "h") { go(x + defined(n[0]), y); continue; }
    for (let i = 0; i < n.length; i += 2) {
      const [a, b] = [defined(n[i]), defined(n[i + 1])];
      if (op === "M" && i === 0) [x, y, startX, startY] = [a, b, a, b];
      else if (op === "l") go(x + a, y + b);
      else go(a, b);
    }
  }
  expect(edges).toHaveLength(12);
  for (const [dx, dy] of edges) if (dy !== 0) expect(-dx / dy).toBeCloseTo(11 / 14, 3);
});

test("a terminal that loses its WebGL context says so in the log and draws on without it", () => {
  const term = readFileSync("web/term.ts", "utf8");
  expect(term).toContain("terminal WebGL context lost, using the DOM renderer");
  expect(term).toContain("webgl.dispose()");
});

test("every view takes its colors from one palette, also the sign-in page", () => {
  const login = readFileSync("src/loginpage.ts", "utf8");
  const insights = readFileSync("web/insights.ts", "utf8");
  const history = readFileSync("web/history.ts", "utf8");
  const instrument = readFileSync("web/instrument.ts", "utf8");
  const views = readFileSync("web/profile-views.ts", "utf8");
  const css = readFileSync("web/style.css", "utf8");
  // The sign-in page has no style sheet of the app: it repeats the colors, and has no other.
  for (const hex of [COLORS.night, COLORS.panel, COLORS.hair, COLORS.route, COLORS.selection, COLORS.text, COLORS.dim, COLORS.amber, COLORS.red]) {
    expect(login.toLowerCase()).toContain(hex.toLowerCase());
  }
  const palette = new Set([...css.matchAll(/--[\w-]+: (#[0-9a-f]{6});/g)].map((m) => defined(m[1])));
  for (const hex of Object.values(COLORS)) if (typeof hex === "string") palette.add(hex.toLowerCase());
  palette.add("#5655d9"); // the mark on light ground, which only the tab icon meets
  for (const [hex] of login.matchAll(/(?<=%23|#)[0-9a-f]{6}\b/g)) expect([...palette], hex).toContain(`#${hex}`);
  expect(css).toContain("--route-hover: #bbc5ff;");
  expect(css).toContain("background: var(--route-hover)");
  // No color stands for a machine, a profile or a session: names do. That of the route marks the picked machine and
  // the primary button, so no reading takes it.
  expect(history).not.toMatch(/COLORS\.(route|green|dim)\b/);
  for (const source of [insights, history, instrument, views]) {
    expect(source).not.toMatch(/#[0-9a-fA-F]{6}/);
    expect(source).not.toMatch(/linearGradient|SERIES/);
  }
  expect(insights + instrument).not.toContain("--route");
  // system-ui stands in until B612 has loaded.
  expect(css).toContain('--ui: "B612", system-ui, sans-serif;');
});

test("behind a dialog the page is dimmed with the night plate, and no sheet writes in capitals", () => {
  expect(readFileSync("web/panels.css", "utf8")).toContain("dialog::backdrop { background: rgba(11, 14, 22, 0.78); }");
  for (const file of new Bun.Glob("**/*.css").scanSync("web")) expect(readFileSync(`web/${file}`, "utf8"), file).not.toMatch(/uppercase/);
  expect(readFileSync("web/index.html", "utf8")).toContain('id="open-launch"><svg class="icon" aria-hidden="true"');
});

test("the color of the route is the same in the sheet, the mark and the drawings", () => {
  const css = readFileSync("web/style.css", "utf8");
  const html = readFileSync("web/index.html", "utf8");
  expect(css).toContain("--route: #9eabff;");
  expect(css).toContain("--route-hover: #bbc5ff;");
  expect(COLORS.route).toBe("#9eabff");
  expect(html).toContain("%239eabff");
  for (const sheet of [css, readFileSync("web/branches.css", "utf8")]) expect(sheet).not.toMatch(/linear-gradient|radial-gradient|backdrop-filter|glass/i);
});

test("the text sizes, the faces and the corners are those of the design", () => {
  const css = readFileSync("web/style.css", "utf8");
  expect(css).toContain("--step--2: 0.75rem;");
  expect(css).toContain("--step--1: 0.8125rem;");
  expect(css).toContain("--step-0: 0.9375rem;");
  expect(css).toContain("--step-1: 1.125rem;");
  expect(css).toContain("--step-2: 1.75rem;");
  // Readings take the text face: its digits are as wide as each other, and the mono's full-cell
  // period reads "7. 0M". The mono stays on code, ids and logs.
  expect(css).toContain("--num: var(--ui);");
  expect(css).toContain('--mono: "B612 Mono", ui-monospace, monospace;');
  expect(readFileSync("web/panels.css", "utf8")).toContain("border: 1px solid var(--hair); border-radius: 1rem;");
  expect(LOGIN_PAGE).toContain("border-radius: 0.5rem;");
});

test("the page, the sign-in page and the terminal have the same ground, and one mark stands everywhere", () => {
  const html = readFileSync("web/index.html", "utf8");
  const login = readFileSync("src/loginpage.ts", "utf8");
  const term = readFileSync("web/term.ts", "utf8");
  expect(html).toContain('content="#0b0e16"');
  expect(login).toContain('content="#0b0e16"');
  expect(term).toContain("background: COLORS.night");
  expect(term).toContain("cursor: COLORS.route");
  // The bar, both tab icons, the share plate, the drawing of the sign-in page and the files of the README.
  const icon = `viewBox='0%200%2032%2032'%3E%3Cstyle%3E@media(prefers-color-scheme:light)%7Bpath%7Bfill:%235655d9%7D%7D%3C/style%3E%3Cpath%20fill='%239eabff'%20d='${MARK.replaceAll(" ", "%20")}'/%3E`;
  expect(html).toContain(`viewBox="0 0 32 32" fill="currentColor"><path d="${MARK}"/></svg>`);
  expect(html).toContain(icon);
  expect(html.split(MARK.replaceAll(" ", "%20"))).toHaveLength(3);
  expect(LOGIN_PAGE).toContain(icon);
  expect(LOGIN_PAGE).toContain(`<path class="wing" d="${MARK}"/>`);
  for (const file of ["mark", "banner", "lockup-dark", "lockup-light"]) expect(readFileSync(`docs/assets/brand/${file}.svg`, "utf8"), file).toContain(`d="${MARK}"`);
  // Each of the 16 ANSI colors is one of the palette: one left out would be xterm's own.
  for (const slot of ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"]) {
    expect(term).toContain(`${slot}: COLORS.`);
  }
  expect(term).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
});

test("the page has flat paint, two weights, and text sizes from its scale", () => {
  const css = readFileSync("web/style.css", "utf8");
  // Nothing grows under the pointer, and no text has a shadow.
  expect(css).not.toMatch(/:hover[^{]*\{[^}]*scale\(/i);
  expect(css).not.toMatch(/text-shadow/i);
  // The fonts have 400 and 700. The browser would make up the weights between them.
  expect(css).not.toMatch(/font-weight:\s*(500|600)\b/);
  // The figures of the start page, a workload view and a machine are the largest type beside their units.
  expect(readFileSync("web/insights.css", "utf8")).toContain(".hero { font-size: min(3.5rem, 20cqi); font-weight: 700; --lh: 1;");
  expect(readFileSync("web/insights.css", "utf8")).toContain(".kpi-value { font-size: var(--step-2); font-weight: 700; --lh: 1.1;");
  expect(readFileSync("web/machine.css", "utf8")).toContain(".figure-value { font-size: 1.375rem; font-weight: 700; --lh: 1.5;");
  expect(css).toContain("font: var(--step-0)/1.45 var(--ui);");
  expect(css).toContain(".fleet-list .repo { grid-area: repo; font-weight: 700; font-size: var(--step-0);");
  // A text size is a step of the scale, or one of the display sizes DESIGN.md names (vendored xterm and win2kcss sheets keep their own).
  const sizes = [...new Bun.Glob("**/*.css").scanSync("web")].filter((file) => file !== "xterm.css" && !file.startsWith("win2k/")).flatMap((file) =>
    [...readFileSync(`web/${file}`, "utf8").matchAll(/font(?:-size)?:[^;}]*?([\d.]+(?:rem|px|em)\b)/g)].map((m) => m[1]));
  expect([...new Set(sizes)].sort()).toEqual(["1.375rem", "1.5rem", "3.5rem"]);
});

test("the sign-in page has the name, the focus ring and the scrollbars of the app", () => {
  const css = readFileSync("web/style.css", "utf8");
  const login = readFileSync("src/loginpage.ts", "utf8");
  expect(login).toContain("<title>sortie manager sign-in</title>");
  expect(login).toContain("a:focus-visible, button:focus-visible { outline: 2px solid #f8c46a; outline-offset: 1px; }");
  expect(new Set(login.match(/outline-offset: [^;]+/g))).toEqual(new Set(["outline-offset: 1px"]));
  expect(css).toContain("scrollbar-width: thin; scrollbar-color: var(--faint) transparent;");
  expect(css).toContain("--faint: #6b758b;");
  expect(login).toContain("scrollbar-width: thin; scrollbar-color: #6b758b transparent;");
});

test("folds, bars, boxes and selects have the look of the page, not that of the browser", () => {
  const css = readFileSync("web/style.css", "utf8");
  const html = readFileSync("web/index.html", "utf8");
  expect(css).toContain('.group-head[aria-expanded="true"]::before, details[open] > summary::after { transform: rotate(45deg); }');
  expect(css).toContain("progress, .bar-meter { border: 1px solid CanvasText; }");
  // Ticks and radios are drawn by the sheet, in forced colors too.
  expect(css).toContain("appearance: none; -webkit-appearance: none;");
  expect(css).toContain('input[type="checkbox"]:is(:checked, :indeterminate)::before { background: var(--route); border-color: var(--route); }');
  expect(css).not.toContain("accent-color");
  expect(css).not.toContain("@media (forced-colors: none)");
  expect(html).toContain('<span class="mark-name">sortie <span>manager</span></span>');
  expect(css).toContain(".mark-name span { color: var(--dim); font-weight: 400; }");
  // The nodes of the k0s diagram and the bars of a trend are square, like the marks of the charts.
  expect(readFileSync("web/profile-views.ts", "utf8")).not.toMatch(/\brx:/);
  expect(css).toContain(".js-progress-skin::-webkit-progress-value { background: var(--route); }");
  expect(html).toContain('id="bulk-progress" class="js-progress-skin"');
  // The arrow of a select is the only image in the sheet: the policy of the page allows data: images. Forced colors keep the browser's own.
  expect(css.match(/data:image\//g)).toHaveLength(1);
  expect(css).toMatch(/\nselect \{\n {2}cursor: pointer; appearance: none;[^}]*url\("data:image\/svg\+xml,/);
  expect(css).toContain("@media (forced-colors: active) { select { appearance: auto; background-image: none; } }");
  expect(readFileSync("src/server.ts", "utf8")).toContain("img-src 'self' blob: data:;");
  expect(css).toContain('input[type="search"]::-webkit-search-cancel-button {');
  // The cross is painted: a clip-path would leave only its strokes to click on.
  expect(css.slice(css.indexOf("::-webkit-search-cancel-button {"), css.indexOf("::-webkit-search-cancel-button:hover"))).not.toContain("clip-path:");
});

test("the words of the map and the charts are text of the page, which grows with the browser's text size", () => {
  for (const f of ["gpu", "potato"]) expect(readFileSync(`web/viz/${f}.ts`, "utf8"), f).not.toMatch(/fillText|\.font\b|CSS2DRenderer/);
  expect(readFileSync("web/branches.css", "utf8")).not.toMatch(/font-size:\s*[\d.]+(?:rem|px)/);
  const insights = readFileSync("web/insights.ts", "utf8");
  expect(insights).not.toMatch(/font-size|fontSize|svg\("text"/);
  // The k0s plan is a drawing: its words scale with its boxes. Each of its two shapes has a size of its own.
  const plans = [...readFileSync("web/profile-views.ts", "utf8").matchAll(/box: "[^"]+", size: (\d+)/g)].map((m) => Number(m[1]));
  expect(plans).toEqual([11, 12]);
  // xterm takes a number: 13px is --step--1.
  expect(readFileSync("web/term.ts", "utf8")).toContain("fontSize: drawnSize(13)");
});

test("a shared link shows the mark on the night plate, with a description", () => {
  const html = readFileSync("web/index.html", "utf8");
  expect(html).toContain('property="og:image" content="data:image/svg+xml,');
  expect(html).toContain("%230b0e16");
  expect(html).toContain("%239eabff");
  expect(html).toContain('name="description" content="sortie manager: browser cockpit');
  // It has the size of a share, 1200 by 630. The icon of the tab would be scaled up from 32.
  expect(html).toContain("viewBox='0%200%201200%20630'");
  expect(html).toContain('property="og:image:width" content="1200"');
  expect(html).toContain('property="og:image:height" content="630"');
});

test("the examples of the launch form show an instruction and a flag", () => {
  const html = readFileSync("web/launch.ts", "utf8");
  expect(html).toContain('placeholder="e.g. run the review and leave the tree clean"');
  expect(html).toContain('placeholder="--flag=value"');
});

test("the button of a confirm names the action, and says Confirm without one", () => {
  const html = ["web/index.html", "web/launch.ts", "web/dialog.ts"].map((f) => readFileSync(f, "utf8")).join("\n");
  expect(html).toContain('id="confirm-ok" class="primary">Confirm</button>');
  expect(html).not.toContain(">OK</button>");
  expect(readFileSync("web/dialog.ts", "utf8")).toContain('ok.textContent = okLabel || "Confirm";');
});

test("a card of a run without output says so", () => {
  expect(readFileSync("web/machine.ts", "utf8")).toContain('text.join("\\n") || "no output"');
});

test("the page says what it connects to", () => {
  const term = readFileSync("web/term.ts", "utf8");
  const desktop = readFileSync("web/desktop.ts", "utf8");
  const wall = readFileSync("web/wall.ts", "utf8");
  expect(term).toContain("term.write(`Connecting to ${title}…`);");
  expect(desktop).toContain("note.textContent = `Connecting to the desktop of ${id}…`;");
  expect(wall).toContain('toggle.textContent = "Connecting to live desktops…";');
  for (const file of new Bun.Glob("**/*.ts").scanSync("web")) expect(readFileSync(`web/${file}`, "utf8"), file).not.toMatch(/(=|\() ?"Connecting…"/);
});

test("a slow connection or data saver stays with plain graphics until Full is picked", () => {
  const app = readFileSync("web/app.ts", "utf8");
  // The GPU chunk is about 259 KB gzipped, for a map that is painted already.
  expect(app).toContain('if (!picked && (connection?.saveData || connection?.effectiveType === "2g" || connection?.effectiveType === "3g")) return;');
  expect(app).toContain("void mountGraphics(true).catch(");
  expect(app.indexOf("saveData")).toBeLessThan(app.indexOf('import("./viz/gpu.ts")'));
  expect(app.indexOf("effectiveType")).toBeLessThan(app.indexOf('import("./viz/gpu.ts")'));
});

test("no renderer is part of the first chunk, and one that fails to load is told", () => {
  const app = readFileSync("web/app.ts", "utf8");
  // The browser parses that one before it paints. src/server.ts preloads the plain renderer at low priority.
  expect(app).not.toMatch(/^import (?!type\b)[^;]*from "\.\/viz\/(?!model\.ts")/m);
  expect(app).toContain('import("./viz/potato.ts")');
  expect(app).toContain("Plain graphics failed to load");
  expect(app).toContain("async function mountPotato(topoHost: HTMLElement, scopeHost: HTMLElement, gen: number)");
});

test("the terminal chunk and its style sheet load when the pointer or the focus comes to a button that needs them", () => {
  const app = readFileSync("web/app.ts", "utf8");
  expect(app).toContain("function warmDock()");
  expect(app).toContain("warmDockOnIntent();");
  expect(app).toContain('"pointerenter", warmDock');
  expect(app).toContain('"focus", warmDock');
  expect(app).toContain('link.href = "/xterm.css"');
  expect(app).toContain('link.dataset.xtermCssFailed = "true"');
});

test("the rows of the charts are transparent, for the canvas lies behind them", () => {
  const css = readFileSync("web/machine.css", "utf8");
  expect(css).toMatch(/\.scope-row\s*\{[^}]*background: transparent;/);
});

/** One thing a canvas painted, in order: a filled polygon, a stroked line or the plate under both. */
type Paint = { op: "fill" | "stroke" | "plate"; c: string; w: number; p: Point[] };
/** A 2D context with only the calls the plain renderers may make: an arc, a gradient, a letter or a shadow throws. */
function recorder(): { ctx: object; paints: Paint[] } {
  const paints: Paint[] = [];
  let p: Point[] = [];
  const ctx = Object.seal({
    fillStyle: "", strokeStyle: "", lineWidth: 1, lineJoin: "round", miterLimit: 10,
    setTransform() {},
    beginPath() { p = []; },
    lineTo(x: number, y: number) { p.push({ x, y }); },
    fill() { paints.push({ op: "fill", c: ctx.fillStyle, w: 0, p }); },
    stroke() { expect([ctx.lineJoin, ctx.miterLimit]).toEqual(["miter", 4]); paints.push({ op: "stroke", c: ctx.strokeStyle, w: ctx.lineWidth, p }); },
    fillRect(x: number, y: number, w: number, h: number) { paints.push({ op: "plate", c: ctx.fillStyle, w: 0, p: [{ x, y }, { x: x + w, y: y + h }] }); },
  });
  return { ctx, paints };
}

const W = 900;
const H = 260;
type Host = HTMLElement & { w: number; h: number; hover: boolean; fire: (type: string) => void };
type Stage = {
  host: Host;
  paints: Paint[];
  /** What the GPU views presented, and with which camera. */
  frames: { scene: Object3D; camera: Camera }[];
  /** The animation loop of the map, or null while it sleeps. */
  loop: () => ((now: number) => void) | null;
  /** Whether three's own loop asks for the next frame. */
  spinning: () => boolean;
  ratio: (dpr: number) => void;
  window: (type: string) => void;
  /** Gives the host and every canvas another size. */
  size: (w: number, h: number) => void;
  /** How often the page was told that the GPU was lost. */
  lost: () => void;
  losses: () => number;
};

/** Runs `body` on a page of stubs, `W` by `H`, with three.js up to its draw call. */
async function onStage(body: (s: Stage) => void | Promise<void>, over: Partial<{ render: () => void }> = {}): Promise<void> {
  const { ctx, paints } = recorder();
  const frames: Stage["frames"] = [];
  let loop: ReturnType<Stage["loop"]> = null;
  let spinning = false;
  let losses = 0;
  const listeners = new Map<string, Set<() => void>>();
  const on = (type: string, f: () => void) => { if (!listeners.has(type)) listeners.set(type, new Set()); defined(listeners.get(type)).add(f); };
  const off = (type: string, f: () => void) => { listeners.get(type)?.delete(f); };
  const fire = (type: string) => { for (const f of [...listeners.get(type) ?? []]) f(); };
  class Element {}
  const made: { w: number; h: number }[] = [];
  const node = (): object => {
    const children: object[] = [];
    const e = Object.assign(new Element(), {
      w: W, h: H, hover: false, fire, children, width: 0, height: 0, textContent: "", className: "",
      style: { setProperty() {} }, setAttribute() {}, addEventListener: on, removeEventListener: off, remove() {}, prepend() {},
      append(...more: object[]) { children.push(...more); }, querySelector: () => null, contains: () => false,
      parentNode: null, ownerDocument: { defaultView: { Element } }, getContext: () => ctx, matches: () => (e as unknown as Host).hover,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: e.w, bottom: e.h, width: e.w, height: e.h }),
    });
    for (const [k, from] of [["clientWidth", "w"], ["clientHeight", "h"]] as const) Object.defineProperty(e, k, { get: () => e[from] });
    made.push(e);
    return e;
  };
  const view = { devicePixelRatio: 1 };
  const stubs: Record<string, unknown> = {
    document: { createElement: node, createElementNS: node, activeElement: null },
    window: view,
    matchMedia: (query: string) => ({ matches: query.includes("reduced-motion"), addEventListener: (_: string, f: () => void) => { on("ratio", f); }, removeEventListener: (_: string, f: () => void) => { off("ratio", f); } }),
    addEventListener: on, removeEventListener: off,
    requestAnimationFrame: (f: () => void) => { f(); return 0; },
    ResizeObserver: class { observe() {} disconnect() {} },
  };
  const saved = Object.keys(stubs).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  const spies = [
    // Each `render()` of three starts a frame loop of its own, which only its private `stop()` ends.
    spyOn(WebGPURenderer.prototype, "init").mockImplementation(async function (this: WebGPURenderer) { return Object.assign(this, { _animation: { stop: () => { spinning = false; } } }); }),
    spyOn(WebGPURenderer.prototype, "render").mockImplementation((scene, camera) => { over.render?.(); spinning = true; frames.push({ scene, camera }); }),
    spyOn(WebGPURenderer.prototype, "setAnimationLoop").mockImplementation(async (cb) => { loop = cb as ReturnType<Stage["loop"]>; }),
    spyOn(WebGPURenderer.prototype, "dispose").mockImplementation(async () => {}),
  ];
  for (const [k, value] of Object.entries(stubs)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  try {
    await body({
      host: node() as Host, paints, frames, loop: () => loop, spinning: () => spinning, window: fire,
      ratio(dpr) { view.devicePixelRatio = dpr; fire("ratio"); },
      size(w, h) { for (const e of made) Object.assign(e, { w, h }); },
      lost: () => { losses++; }, losses: () => losses,
    });
  } finally {
    for (const s of spies) s.mockRestore();
    for (const [k, d] of saved) if (d) Object.defineProperty(globalThis, k, d); else Reflect.deleteProperty(globalThis, k);
  }
}

const LAMPS: Lamp[] = ["running", "running", "caution", "failed", "idle"];
/** A fleet on stations of these sizes: every state, rates from none and zero up, reviews in flight. */
function fleet(sizes: number[], over: Partial<MachineNode> = {}): { g: Graph; at: (own?: boolean) => Layout } {
  const groups = sizes.map((n, s) => ({ name: `s${s}`, machines: Array.from({ length: n }, (_, i): MachineNode => {
    const k = s * 7 + i;
    return { id: `m${s}-${i}`, label: "m", detail: "", lamp: defined(LAMPS[k % 5]), backend: "grok", rate: k % 5 > 1 ? null : (k * 37) % 211, flight: k % 3, ...over };
  }) }));
  return { g: { machines: groups.flatMap((s) => s.machines), selected: null, activity: null }, at: (own = false) => layout(groups, W, H, 1, own) };
}

const meshes = (scene: Object3D): Mesh[] => (scene.children as Mesh[]).toSorted((a, b) => a.renderOrder - b.renderOrder);
type Poly = { c: string; p: Point[]; area: number };
/** The polygons of a mesh, each with the area its triangles cover. The third attribute may hold another color than the current one. */
function polygons(m: Mesh, paint = "color"): Poly[] {
  const pos = m.geometry.getAttribute("position");
  const col = m.geometry.getAttribute(paint);
  const idx = defined(m.geometry.index);
  const all: Poly[] = [];
  let end = -1;
  for (let i = 0; i < idx.count; i += 3) {
    const t = [idx.getX(i), idx.getX(i + 1), idx.getX(i + 2)];
    if (Math.min(...t) > end) all.push({ c: `#${new Color().setRGB(col.getX(defined(t[0])), col.getY(defined(t[0])), col.getZ(defined(t[0]))).getHexString()}`, p: [], area: 0 });
    const poly = defined(all.at(-1));
    for (const v of t) if (v > end) { end = v; poly.p.push({ x: pos.getX(v), y: -pos.getY(v) }); }
    const [a, b, c] = t.map((v) => ({ x: pos.getX(v), y: pos.getY(v) })) as [Point, Point, Point];
    poly.area += Math.abs((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y)) / 2;
  }
  return all;
}
const areaOf = (p: Point[]): number => Math.abs(p.reduce((sum, a, i) => { const b = defined(p[(i + 1) % p.length]); return sum + a.x * b.y - b.x * a.y; }, 0)) / 2;
const near = (a: Point, b: Point): boolean => Math.abs(a.x - b.x) < 2e-3 && Math.abs(a.y - b.y) < 2e-3;
const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** The same polygons in the same order and colors: every corner of one is a corner of the other, and they cover as much. */
function alike(gpu: Poly[], plain: Paint[], where: string): void {
  expect(gpu.map((s) => s.c), `${where}: colors in order`).toEqual(plain.map((s) => s.c));
  const off = gpu.filter((s, i) => {
    const other = defined(plain[i]).p;
    return s.p.length !== other.length || !s.p.every((a) => other.some((b) => near(a, b))) || !other.every((a) => s.p.some((b) => near(a, b))) || Math.abs(s.area - areaOf(other)) > 0.05 + s.area * 1e-3;
  });
  expect(off, `${where}: shapes that differ`).toEqual([]);
}
/** Centre line and half width of a ribbon, corner by corner. */
function centre(m: Mesh): { p: Point; half: number }[] {
  const at = m.geometry.getAttribute("position");
  return Array.from({ length: at.count / 2 }, (_, i) => {
    const [a, b] = [{ x: at.getX(2 * i), y: -at.getY(2 * i) }, { x: at.getX(2 * i + 1), y: -at.getY(2 * i + 1) }];
    return { p: mid(a, b), half: Math.hypot(a.x - b.x, a.y - b.y) / 2 };
  });
}

test("both maps paint the same picture, for every size of fleet and every pick", async () => {
  await onStage(async ({ host, paints, frames, lost, losses }) => {
    const gpu = await createGpuTopology(host, lost);
    const plain = new PotatoTopology(host);
    for (const [name, sizes, own, selected, traced] of [
      ["one machine", [1], false, "m0-0", null],
      ["small", [4, 2], false, "m1-1", "m0-1"],
      ["small with nothing picked", [4, 2], false, null, null],
      ["Connections", [4, 2, 1], true, "m2-0", "m0-3"],
      ["forty", [24, 6, 5, 3, 2], false, "m0-20", "m2-1"],
      ["two hundred", [120, 40, 20, 12, 8], false, "m0-118", "m4-7"],
      ["a pick the filters hide", [4], false, "gone", null],
      ["empty", [], false, null, null],
    ] as const) {
      const { g, at } = fleet([...sizes]);
      const L = at(own);
      g.selected = selected;
      gpu.render(g, L);
      plain.render(g, L);
      gpu.onFocus(traced);
      paints.length = 0;
      plain.onFocus(null);
      plain.onFocus("nothing by this name");
      plain.onFocus(traced);
      const last = paints.slice(paints.findLastIndex((p) => p.op === "plate"));
      expect(last[0], name).toEqual({ op: "plate", c: COLORS.night, w: 0, p: [{ x: 0, y: 0 }, { x: W, y: H }] });
      const drawn = last.slice(1);
      const { traffic, routes, over } = picture(L, g, traced);
      const reviews = traffic.reduce((n, t) => n + t.n, 0);
      const marksFrom = drawn.length - over.length;
      const routesFrom = marksFrom - routes.length;
      const [, front, ...rest] = meshes(defined(frames.at(-1)).scene);
      const marks = defined(rest.pop());
      alike(polygons(defined(front)), drawn.slice(0, routesFrom - reviews), `${name}, map`);
      alike(polygons(marks), drawn.slice(marksFrom), `${name}, marks`);
      const lines = rest.filter((m) => m.renderOrder === 3);
      expect(lines.length, `${name}, routes`).toBe(routes.length);
      for (const [i, line] of lines.entries()) {
        // The ribbon has one pixel more on each side, for its soft edge; the band is the line itself.
        const flat = defined(drawn[routesFrom + i]);
        const w = defined(routes[i]).w;
        expect(flat.c).toBe(COLORS.route);
        for (const [k, { p, half }] of centre(line).entries()) {
          const [a, b] = [defined(flat.p[k]), defined(flat.p[flat.p.length - 1 - k])];
          expect(near(p, mid(a, b)), `${name}, route ${i} corner ${k}`).toBe(true);
          expect(half / (Math.hypot(a.x - b.x, a.y - b.y) / 2)).toBeCloseTo((w + 2) / w, 3);
        }
      }
      // Reviews at rest: the shader's start, way and turn come to the plain map's slices.
      const slices = drawn.slice(routesFrom - reviews, routesFrom);
      const run = rest.find((m) => m.renderOrder === 2);
      expect(run ? run.geometry.getAttribute("position").count / 4 : 0, `${name}, reviews`).toBe(reviews);
      if (run) for (const [i, slice] of slices.entries()) for (let k = 0; k < 4; k++) {
        const read = (attribute: string, axis: "getX" | "getY") => run.geometry.getAttribute(attribute)[axis](i * 4 + k);
        const turn = read("turn", "getX");
        expect(Number.isInteger(read("turn", "getY"))).toBe(true);
        expect(near({ x: read("start", "getX") + read("way", "getX") * turn + read("position", "getX"), y: -(read("start", "getY") + read("way", "getY") * turn + read("position", "getY")) }, defined(slice.p[k])), `${name}, review ${i}`).toBe(true);
      }
    }
    expect(losses()).toBe(0);
    plain.dispose();
    await gpu.dispose();
  });
});

test("the Full map adds depth behind the picture, which stays the same wherever the eye stands", async () => {
  await onStage(async ({ host, frames, loop }) => {
    const gpu = await createGpuTopology(host, () => { throw new Error("lost"); });
    const { g, at } = fleet([6, 5]);
    for (const selected of [null, "m0-0", "m1-4"]) {
      gpu.render({ ...g, selected }, at());
      for (let now = 1000; loop() && now < 7000; now += 50) loop()?.(now); // the eye has arrived
      const { scene, camera } = defined(frames.at(-1));
      camera.updateMatrixWorld();
      for (const [x, y] of [[0, 0], [W, 0], [0, H], [W, H], [317.5, 88.25]] as const) {
        const seen = new Vector3(x, -y, 0).project(camera);
        expect([(seen.x + 1) / 2 * W, (1 - seen.y) / 2 * H]).toEqual([expect.closeTo(x, 3), expect.closeTo(y, 3)]);
      }
      const solid = defined(meshes(scene)[0]);
      const z = solid.geometry.getAttribute("position");
      const depths = Array.from({ length: z.count }, (_, i) => z.getZ(i));
      expect(Math.max(...depths)).toBe(0);
      expect(Math.min(...depths)).toBeGreaterThan(-H); // inside the camera's far plane
      const paint = solid.material as MeshBasicNodeMaterial;
      expect([paint.depthTest, paint.depthWrite, paint.transparent]).toEqual([true, true, false]);
    }
    // One face lies along the top of a climb: two in one plane would show as stripes of both colors.
    const solid = polygons(defined(meshes(defined(frames.at(-1)).scene)[0]));
    const { climbs } = picture(at(), { selected: "m1-4" }, null);
    expect(climbs.length).toBeGreaterThan(2);
    for (const { p } of climbs) {
      const [right, left] = [{ x: defined(p[4]), y: defined(p[5]) }, { x: defined(p[6]), y: defined(p[7]) }];
      expect(solid.filter((s) => s.p.some((v) => near(v, right)) && s.p.some((v) => near(v, left)))).toHaveLength(1);
    }
    await gpu.dispose();
  });
});

test("the GPU map presents every change at once and asks for frames only while something moves", async () => {
  await onStage(async ({ host, frames, loop, spinning, losses, lost }) => {
    const topo = await createGpuTopology(host, lost);
    let now = 1000;
    /** Runs the loop for `ms` on a screen of `hz`: the frames drawn. */
    const run = (ms: number, hz = 60): number => {
      const before = frames.length;
      const end = now + ms;
      for (; now < end; now += 1000 / hz) loop()?.(now);
      return frames.length - before;
    };
    const drawn = (f: () => void): number => { const before = frames.length; f(); return frames.length - before; };
    const calm = fleet([4, 2], { flight: 0 });
    // Sizing the canvas clears it: each rebuild must present before it returns, not on a later tick.
    expect(drawn(() => { topo.render(calm.g, calm.at()); })).toBe(1);
    expect([loop(), spinning()]).toEqual([null, false]); // the first picture stands still
    const L = calm.at();
    expect(drawn(() => { topo.render(calm.g, L); })).toBe(1);
    // A telemetry tick changes only the traffic of the open machine.
    expect(drawn(() => { topo.render({ ...calm.g, activity: 0.7 }, L); })).toBe(0);
    expect(drawn(() => { topo.onFocus("m0-1"); })).toBe(1);
    expect(drawn(() => { topo.onFocus("m0-1"); })).toBe(0);
    expect(loop()).toBeNull();
    // A pick: every frame until its light has arrived, then 30 a second for the pulses of its route.
    const picked = { ...calm.g, selected: "m0-2" };
    const placed = calm.at();
    expect(drawn(() => { topo.render(picked, placed); })).toBe(1);
    expect(run(400)).toBeGreaterThanOrEqual(23);
    // Pulses run at a measured rate: none to a machine that reports nothing, and from its first sample on.
    expect(run(1000)).toBe(0);
    expect(loop()).toBeNull();
    picked.activity = 0;
    expect(drawn(() => { topo.render(picked, placed); })).toBe(0);
    expect(run(1000)).toBeWithin(29, 32);
    expect(run(1000, 144)).toBeWithin(27, 32);
    // The pointer or the keyboard on the map holds them, and the loop goes to sleep.
    host.hover = true;
    expect(run(200)).toBe(0);
    expect(loop()).toBeNull();
    host.hover = false;
    host.fire("pointerleave");
    expect(run(1000)).toBeWithin(29, 32);
    topo.render({ ...picked, selected: "not listed" }, calm.at()); // selected, but filtered out of the map
    run(500);
    expect(loop()).toBeNull();
    // New figures: the climbs grow, the reviews run for a few seconds and rest.
    const busy = fleet([4, 2], { flight: 2 });
    topo.render(busy.g, busy.at());
    expect(spinning()).toBe(true);
    expect(run(4700)).toBeGreaterThan(100);
    expect([loop(), spinning()]).toEqual([null, false]);
    expect(run(5000)).toBe(0);
    expect(losses()).toBe(0);
    await topo.dispose();
  });
});

test("the climbs grow from the last heights and colors of the same machines", async () => {
  await onStage(async ({ host, frames }) => {
    const topo = await createGpuTopology(host, () => { throw new Error("lost"); });
    const front = (): Mesh => defined(meshes(defined(frames.at(-1)).scene)[1]);
    const slow = fleet([4], { lamp: "running", rate: 50, flight: 0 });
    const fast = fleet([4], { lamp: "running", rate: 100, flight: 0 });
    const read = (m: Mesh, name: string) => Array.from(m.geometry.getAttribute(name).array);
    topo.render(slow.g, slow.at());
    const first = front();
    expect(read(first, "from")).toEqual(read(first, "position"));
    const was = [read(first, "position"), read(first, "color")];
    topo.render({ ...fast.g, selected: "m0-1" }, fast.at());
    expect([read(front(), "from"), read(front(), "was")]).toEqual(was);
    expect(read(front(), "color")).not.toEqual(defined(was[1]));
    // The light of a pick runs up a climb from its foot: the lower corners change color first.
    expect(new Set(read(front(), "late"))).toEqual(new Set([0, 1]));
    // Another size of map is a new picture, not a motion.
    host.w = 700;
    const { g } = fast;
    topo.render(g, layout([{ name: "s0", machines: g.machines }], 700, H));
    expect(read(front(), "from")).toEqual(read(front(), "position"));
    await topo.dispose();
  });
});

test("nothing moves on the Full map under reduced motion, and the picture is the same", async () => {
  await onStage(async ({ host, frames, loop }) => {
    // The preference is read once, when the module loads: a fresh copy of it reads the stub's.
    const { createGpuTopology: create } = await import(`${"../web/viz/gpu.ts"}?reduced`) as typeof import("../web/viz/gpu.ts");
    const topo = await create(host, () => { throw new Error("lost"); });
    const { g, at } = fleet([4, 2], { flight: 2 });
    const more = fleet([4, 2], { flight: 2, rate: 90 });
    topo.render(g, at());
    topo.render({ ...more.g, selected: "m0-1" }, more.at());
    topo.onFocus("m1-1");
    host.fire("pointerleave");
    expect(loop()).toBeNull();
    expect(frames).toHaveLength(3);
    await topo.dispose();
  });
});

test("a failed frame drops to the plain renderers once, whichever call it came from", async () => {
  const bad = () => { throw new Error("no such shader"); };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { g, at } = fleet([4], { flight: 2 });
    let broken = false;
    await onStage(async ({ host, loop, lost, losses }) => {
      const views = async () => {
        broken = false;
        const topo = await createGpuTopology(host, lost);
        topo.render(g, at());
        return topo;
      };
      for (const [i, fail] of ([
        (topo) => { topo.render(g, at()); },
        (topo) => { topo.onFocus("m0-1"); },
        (topo) => { broken = false; topo.render({ ...g, selected: "m0-1" }, at()); broken = true; loop()?.(1000); loop()?.(1100); },
      ] satisfies ((topo: TopologyView) => void)[]).entries()) {
        const topo = await views();
        broken = true;
        fail(topo);
        expect(losses(), `topology ${i}`).toBe(i + 1);
        topo.render(g, at()); // told once
        expect(losses(), `topology ${i}`).toBe(i + 1);
        await topo.dispose();
      }
      // The charts: a failed draw, and a failed build of what is drawn.
      broken = false;
      const before = losses();
      for (const [i, row] of [scopeRow(), { ...scopeRow(), getBoundingClientRect: bad } as unknown as HTMLElement].entries()) {
        broken = !i;
        const scope = await createGpuScope(host, lost);
        scope.render([busyChart([1, 2])], [row], 2);
        expect(losses()).toBe(before + i + 1);
        await scope.dispose();
      }
    }, { render: () => { if (broken) bad(); } });
  } finally {
    warn.mockRestore();
  }
});

/** A row of the telemetry panel, 202 by 86 at (20, 30), its header `head` high. */
function scopeRow(head = 20, w = 202, h = 86): HTMLElement {
  let axis: object | null = null;
  return {
    clientLeft: 1, clientTop: 1, children: [{ className: "scope-name", getBoundingClientRect: () => ({ bottom: 30 + head }) }],
    getBoundingClientRect: () => ({ left: 20, top: 30, width: w, height: h, right: 20 + w, bottom: 30 + h }),
    querySelector: () => axis, append: (e: object) => { axis = e; },
  } as unknown as HTMLElement;
}
const busyChart = (...series: (number | null)[][]): Chart => ({ key: "cpu", max: 100, series: series.map((values, i) => ({ label: "", color: i ? COLORS.trace2 : COLORS.trace, values })) });

test("a plot starts below the first letter of its heading, and its scale ends as far from the right", async () => {
  await onStage(async () => {
    for (const inset of [12, 16, 40]) {
      const row = scopeRow(20, 260);
      Object.assign(defined(row.children[0]), { getBoundingClientRect: () => ({ left: 20 + inset, bottom: 50 }) });
      const [chart] = traces([busyChart([1, 2])], [row], { left: 20, top: 30 } as DOMRect, 2);
      const xs = defined(chart).fills.flatMap(({ p }) => p.filter((_, i) => i % 2 === 0));
      expect(Math.min(...xs)).toBe(inset);
      // "100%" stands right of the plot, 8 px away.
      expect(Math.max(...xs)).toBeCloseTo(260 - inset - 8 - widthOf("100%", 12), 5);
    }
  });
});

test("both telemetry renderers paint the same charts", async () => {
  await onStage(async ({ host, paints, frames, losses, lost }) => {
    const gpu = await createGpuScope(host, lost);
    const plain = new PotatoScope(host);
    const gap = [null, null, 20, 20, 90, null, 45, null, 20, 60, 0, 100];
    for (const [name, charts, traces] of [
      ["two series with gaps", [busyChart(gap, gap.map((v) => (v === null ? 5 : 100 - v)))], 3],
      ["several charts", [busyChart([1, 2]), busyChart([0, 0, 0]), busyChart([7])], 2],
      ["a lone sample at the newest place", [busyChart([...Array<null>(29).fill(null), 40])], 0],
      ["nothing yet", [busyChart([])], 0],
      ["a full history", [busyChart(Array.from({ length: 150 }, (_, i) => 50 + 50 * Math.sin(i)))], 1],
      ["a bad maximum", [{ ...busyChart([1, 2]), max: Number.NaN }], 0], // the grid stays, in both
    ] as [string, Chart[], number][]) {
      const rows = charts.map(() => scopeRow());
      paints.length = 0;
      plain.render(charts, rows, 2);
      gpu.render(charts, rows, 2);
      expect(defined(paints[0]), name).toEqual({ op: "plate", c: COLORS.night, w: 0, p: [{ x: 0, y: 0 }, { x: W, y: H }] });
      const all = meshes(defined(frames.at(-1)).scene);
      const lines = all.filter((m) => m.renderOrder === 1);
      const strokes = paints.filter((p) => p.op === "stroke");
      expect(lines.length, name).toBe(traces);
      expect(strokes.length, name).toBe(traces);
      for (const [i, line] of lines.entries()) {
        const { p, w } = defined(strokes[i]);
        expect(w).toBe(2);
        expect(centre(line).every((at, k) => near(at.p, defined(p[k]))) && centre(line).length === p.length, `${name}, trace ${i}`).toBe(true);
      }
      // Both paint a chart's ground under its traces and its samples over them; the GPU batches them over all charts.
      const fills = paints.filter((p) => p.op === "fill");
      const plates = all.filter((m) => m.renderOrder === 2).flatMap((m) => polygons(m));
      alike([...polygons(defined(all[0])), ...plates].toSorted(byPlace), fills.map((f) => ({ ...f, area: 0 })).toSorted(byPlace), name);
      for (const m of all) expect((m.material as MeshBasicNodeMaterial).blending).toBe(NormalBlending); // no additive brightening, no halo
    }
    expect(losses()).toBe(0);
    plain.dispose();
    await gpu.dispose();
  });
});
const byPlace = <T extends { c: string; p: Point[] }>(a: T, b: T): number => {
  const key = ({ c, p }: T): (string | number)[] => [c, ...(["x", "y"] as const).flatMap((k) => [Math.min(...p.map((v) => v[k])), Math.max(...p.map((v) => v[k]))]).map((v) => Math.round(v * 100))];
  const [x, y] = [key(a), key(b)];
  const i = x.findIndex((v, k) => v !== y[k]);
  return i < 0 ? 0 : defined(x[i]) < defined(y[i]) ? -1 : 1;
};

test("the GPU trace runs straight and at full width between samples, spikes included", async () => {
  await onStage(async ({ host, frames }) => {
    const gpu = await createGpuScope(host, () => { throw new Error("lost"); });
    const values = [20, 20, 90, 20, 45, 20, 20, 60, 20];
    gpu.render([busyChart(values)], [scopeRow(20, W)], 2);
    const at = defined(meshes(defined(frames.at(-1)).scene).find((m) => m.renderOrder === 1)).geometry.getAttribute("position");
    const edge = (i: number) => ({ x: at.getX(i), y: at.getY(i) });
    for (let i = 0; i + 1 < values.length; i++) {
      const [up, down, nextUp, nextDown] = [edge(2 * i), edge(2 * i + 1), edge(2 * i + 2), edge(2 * i + 3)];
      const [from, to] = [mid(up, down), mid(nextUp, nextDown)];
      const length = Math.hypot(to.x - from.x, to.y - from.y);
      const off = (p: Point): number => ((p.x - from.x) * (to.y - from.y) - (p.y - from.y) * (to.x - from.x)) / length;
      // The two triangles share the edge down..nextUp, and the line's centre crosses it halfway.
      expect(off(mid(down, nextUp))).toBeCloseTo(0, 3);
      for (const p of [up, down, nextUp, nextDown]) expect(Math.abs(off(p))).toBeCloseTo(2, 3); // 2px of trace, 1px each side for its edge
    }
    // Samples a pixel apart, from nothing to full and back: the corner ends 4 half widths past its reading, not at a needle's point.
    gpu.render([busyChart(Array.from({ length: 150 }, (_, i) => 100 * (i % 2)))], [scopeRow()], 2);
    const reach = centre(defined(meshes(defined(frames.at(-1)).scene).find((m) => m.renderOrder === 1))).map((c) => c.half);
    expect(Math.max(...reach)).toBeCloseTo(8, 2); // the ribbon with its edge is twice as wide as the trace
    await gpu.dispose();
  });
});

test("the figures beside a chart name its scale and its span, and are no text for a screen reader", async () => {
  await onStage(async ({ host }) => {
    const plain = new PotatoScope(host);
    const row = scopeRow();
    const told: unknown[][] = [];
    const read = () => {
      const axis = row.querySelector(".scope-axis") as unknown as { className: string; children: { textContent: string; style: { left: string; top: string } }[] };
      return axis.children.map((e) => [e.textContent, parseFloat(e.style.left), parseFloat(e.style.top)]);
    };
    const create = document.createElement.bind(document);
    Object.assign(document, { createElement: (tag: string) => Object.assign(create(tag), { setAttribute: (...a: unknown[]) => told.push(a) }) });
    plain.render([busyChart(Array(60).fill(3))], [row], 2);
    expect(told).toEqual([["aria-hidden", "true"]]);
    const at = read();
    expect(at.map(([text]) => text)).toEqual(["100%", "50%", "0", "2 min ago", "now"]);
    const [full, half, none, ago, now] = at.map(([, x, y]) => [Number(x), Number(y)]) as [number, number][] as [[number, number], [number, number], [number, number], [number, number], [number, number]];
    // The maximum stands beside the top line, zero beside the bottom one, all right of the plot; the times under it.
    expect(half[1] - full[1]).toBeCloseTo(none[1] - half[1], 9);
    expect(new Set([full[0], half[0], none[0]]).size).toBe(1);
    expect(now[0]).toBeLessThan(full[0]);
    expect(ago[0]).toBeLessThan(now[0]);
    expect(ago[1]).toBeGreaterThan(none[1]);
    plain.render([{ ...busyChart(Array(150).fill(3)), key: "net", max: 2 ** 21 }], [row], 10);
    expect(read().map(([text]) => text)).toEqual(["2 MiB/s", "1 MiB/s", "0", "24.8 min ago", "now"]);
    // Where both ends of the time have no room, only the newest is named.
    const said = (at: HTMLElement) => [...defined(at.querySelector(".scope-axis")).children].slice(-2).map((e) => (e as HTMLElement).style.visibility ?? "");
    expect(said(row)).toEqual(["", ""]);
    const narrow = scopeRow(20, 130);
    plain.render([busyChart(Array(60).fill(3))], [narrow], 2);
    expect(said(narrow)).toEqual(["hidden", ""]);
    plain.dispose();
  });
});

test("every view keeps its last picture on a host without a size, and paints again at a new display scale", async () => {
  await onStage(async ({ host, paints, frames, ratio, size, lost, losses }) => {
    const scale = spyOn(WebGPURenderer.prototype, "setPixelRatio");
    const { g, at } = fleet([4]);
    const draw: [string, () => Promise<TopologyView | ScopeView> | TopologyView | ScopeView, (v: never) => void][] = [
      ["plain map", () => new PotatoTopology(host), (v: TopologyView) => { v.render(g, at()); }],
      ["plain charts", () => new PotatoScope(host), (v: ScopeView) => { v.render([busyChart([1, 2])], [scopeRow()], 2); }],
      ["GPU map", () => createGpuTopology(host, lost), (v: TopologyView) => { v.render(g, at()); }],
      ["GPU charts", () => createGpuScope(host, lost), (v: ScopeView) => { v.render([busyChart([1, 2])], [scopeRow()], 2); }],
    ];
    const presented = () => frames.length + paints.filter((p) => p.op === "plate").length;
    try {
      for (const [name, make, render] of draw) {
        const view = await make();
        render(view as never);
        const before = presented();
        for (const [w, h] of [[0, H], [W, 0], [Number.NaN, H]] as const) {
          // The plain renderers measure their canvas, the GPU ones their host.
          size(w, h);
          render(view as never);
          expect(presented(), `${name} at ${w}x${h}`).toBe(before);
        }
        size(W, H);
        // Moving the window to another display fires no resize.
        const now = presented();
        ratio(2);
        expect(presented(), name).toBe(now + 1);
        if (name.startsWith("GPU")) expect(scale.mock.lastCall, name).toEqual([2]);
        ratio(1);
        await view.dispose();
        const gone = presented();
        ratio(2);
        expect(presented(), `${name}, disposed`).toBe(gone);
        ratio(1);
      }
      expect(losses()).toBe(0);
    } finally {
      scale.mockRestore();
    }
  });
});

test("the charts are drawn again for the width of paper, and back after the print", async () => {
  await onStage(async ({ host, paints, frames, window }) => {
    const gpu = await createGpuScope(host, () => { throw new Error("lost"); });
    const plain = new PotatoScope(host);
    for (const view of [gpu, plain]) view.render([busyChart([1, 2])], [scopeRow()], 2);
    const style = host.style as unknown as Record<string, unknown>;
    const count = () => [frames.length, paints.filter((p) => p.op === "plate").length];
    const [a, b] = count() as [number, number];
    // The browser sends no resize for a print, and charts as wide as the screen would lose their right end.
    window("beforeprint");
    expect([style["width"], style["flex"]]).toEqual(["42rem", "none"]);
    expect(count()).toEqual([a + 1, b + 1]);
    window("afterprint");
    expect([style["width"], style["flex"]]).toEqual(["", ""]);
    expect(count()).toEqual([a + 2, b + 2]);
    plain.dispose();
    await gpu.dispose();
    window("beforeprint");
    expect(count()).toEqual([a + 2, b + 2]);
  });
});

test("every renderer keeps the colors around its canvas in forced colors", async () => {
  // The canvas keeps its own there. A light contrast theme would turn the plate behind it white, under near-white names.
  await onStage(async ({ host }) => {
    const set: string[] = [];
    Object.assign(host.style, { setProperty: (name: string, value: string) => set.push(`${name}: ${value}`) });
    for (const make of [() => new PotatoTopology(host), () => new PotatoScope(host), () => createGpuTopology(host, () => {}), () => createGpuScope(host, () => {})]) {
      set.length = 0;
      const view = await make();
      expect(set).toContain("forced-color-adjust: none");
      await view.dispose();
    }
  });
});

test("the GPU map and charts free what a new frame replaces, once that frame is drawn", async () => {
  await onStage(async ({ host, frames }) => {
    const log: string[] = [];
    const topo = await createGpuTopology(host, () => { throw new Error("lost"); });
    const scope = await createGpuScope(host, () => { throw new Error("lost"); });
    spyOn(WebGPURenderer.prototype, "render").mockImplementation((scene, camera) => { frames.push({ scene, camera }); log.push("drawn"); });
    const { g, at } = fleet([4, 2], { flight: 1 });
    const views: ((n: number) => void)[] = [
      (n) => { topo.render({ ...g, selected: `m0-${n}` }, at()); },
      (n) => { scope.render([busyChart([n, 5, null, n, 20])], [scopeRow()], 2); },
    ];
    for (const draw of views) {
      draw(1);
      const old = [...defined(frames.at(-1)).scene.children] as Mesh[];
      expect(old.length).toBeGreaterThan(2);
      log.length = 0;
      for (const o of old) for (const part of [o, o.geometry]) (part as Object3D).addEventListener("dispose", () => { log.push("freed"); });
      draw(2);
      // three.js keeps a render object per mesh until the mesh or its material is disposed, and the
      // materials live as long as the view. Freed before the frame, the shared shaders would go too.
      expect(log).toEqual(["drawn", ...old.flatMap(() => ["freed", "freed"])]);
    }
    await topo.dispose();
    await scope.dispose();
  });
});

test("the lines of the packed map keep 3:1 on the night plate", () => {
  const mixed = (at: number): number => Math.round(0.6 * Number.parseInt(COLORS.rule.slice(at, at + 2), 16) + 0.4 * Number.parseInt(COLORS.night.slice(at, at + 2), 16));
  expect<string>(COLORS.ruleFaint).toBe(`#${[1, 3, 5].map((at) => mixed(at).toString(16).padStart(2, "0")).join("")}`);
  expect(band([{ x: 0, y: 5 }, { x: 9, y: 5 }], 2)).toEqual([0, 4, 0, 6, 9, 4, 9, 6]);
});

test("no later rule undoes a pressed or disabled look, and the rules for paper, touch and forced colors reach their parts", () => {
  const read = (f: string) => readFileSync(`web/${f}.css`, "utf8");
  const [style, branches, insights] = [read("style"), read("branches"), read("insights")];
  // The pressed chip keeps its look under the pointer: both selectors weigh the same, so the later one counts.
  expect(branches.indexOf(".state-chips button:hover {")).toBeGreaterThan(-1);
  expect(branches.indexOf(".state-chips button:hover {")).toBeLessThan(branches.indexOf('.state-chips button[aria-pressed="true"] {'));
  // The bulk Release is disabled by aria-disabled alone, and must not light up like one that works.
  expect(style).toContain('button.danger:hover:not(:disabled, [aria-disabled="true"]) {');
  // The trend charts stand in the run card, not in a table. Text in the page's own colors needs its plate.
  expect(readFileSync("web/profile-views.ts", "utf8")).toContain('el("div", { className: "run-card" })');
  expect(insights.slice(insights.indexOf("@media (forced-colors: active)"))).toContain(".dashboard .run-card svg, ");
  // Sheets are adopted in the order in which their chunks load: a limit is lifted for paper in the sheet that sets it.
  expect(insights).toMatch(/\.board \{[^}]*max-height/);
  expect(insights.slice(insights.indexOf("@media print")).split("}")[0]).toContain('.dashboard [role="region"] { max-height: none !important;');
  expect(branches.slice(branches.indexOf("@media print"))).not.toContain('[role="region"]');
  const coarse = insights.search(/@media \(pointer: coarse\) \{[^@]*\.readings > :is\(select, button\) \{ min-height: 2\.75rem; \}/);
  expect(coarse).toBeGreaterThan(insights.indexOf(".readings > :is(select, button) {"));
  // A long name wraps inside the map, which clips what goes past its edge.
  expect(style.slice(style.indexOf(".topo-tip {")).split("}")[0]).toMatch(/max-width: 100%; overflow-wrap: anywhere;/);
  expect(readFileSync("DESIGN.md", "utf8")).toContain(`ruleFaint: "${COLORS.ruleFaint}"`);
});

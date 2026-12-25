import { defined } from "../defined.ts";
import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { LOGIN_PAGE, MARK } from "../src/loginpage.ts";
import { draw, type Lane } from "../web/history.ts";
import { type Camera, Color, type Mesh, type MeshBasicNodeMaterial, NormalBlending, type Object3D, Vector3, WebGPURenderer } from "three/webgpu";
import { createGpuScope, createGpuTopology } from "../web/viz/gpu.ts";
import { PotatoScope, PotatoTopology } from "../web/viz/potato.ts";
import { advancePhase, band, layout, picture, type Layout, type Point, type TopologyView } from "../web/viz/flow.ts";
import { traces } from "../web/viz/trace.ts";
import { canvasScale, chartScale, COLORS, GRID_ALPHA, LAMP_COLOR, type Chart, type Graph, type Lamp, type MachineNode, type ScopeView } from "../web/viz/model.ts";

test("ribbon tangents reject non-finite squared lengths, not only zero ones", () => {
  // A huge finite tangent squares to Infinity, which passes a bare > 0 check and
  // normalizes to (0, 0), collapsing the ribbon corner onto the sample point; the
  // guard must require a finite squared length so such tangents reuse the previous one.
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("const lsq = t.lengthSq();");
  expect(gpu).toContain("lsq > 0 && Number.isFinite(lsq)");
});

test("the history plots finite readings only", () => {
  const history = readFileSync("web/history.ts", "utf8");
  expect(history).toContain("point.value === null || !Number.isFinite(point.value)");
  // The dot that rides on a lane, too, needs a value: the map behind it holds finite ones only.
  expect(history).toContain("result.points.filter(({ value }) => value !== null && Number.isFinite(value))");
});

test("the history canvas caps its device-pixel scale like the viz canvases", () => {
  const history = readFileSync("web/history.ts", "utf8");
  // It plots through the same finite-sample guard as both scope renderers.
  expect(history).toContain("point.value === null || !Number.isFinite(point.value)");
  // A bare fallback let Infinity through as a bitmap size and never capped 3x displays.
  expect(history).not.toContain("devicePixelRatio || 1");
  expect(history).not.toContain("devicePixelRatio");
  expect(history).toContain("const scale = canvasScale();");
  // A fractional bitmap truncated by the canvas skewed every x; a compounding scale drifted repaints.
  expect(history).toContain("canvas.width = Math.round(width * scale);");
  expect(history).toContain("ctx.setTransform(scale, 0, 0, scale, 0, 0);");
  expect(history).not.toContain("ctx.scale(scale, scale);");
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
  // Under them an opaque plate: on paper, which drops the panel color, near-white traces were on white.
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
  expect(by("box", COLORS.idle).map((c) => [c.at[0], Number(((c.at[0] ?? 0) + (c.at[2] ?? 0)).toFixed(3))])).toEqual([[x(1), x(4)], [x(4), x(6)], [x(7), x(10)]]);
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

test("the history canvas repaints on a display-scale change, like the potato views", () => {
  const history = readFileSync("web/history.ts", "utf8");
  // Moving the window across displays fires no ResizeObserver: the bitmap kept the
  // old scale stretched until the next load, unlike the viz canvases' watcher.
  expect(history).toContain('import { COLORS, GRID_ALPHA, canvasScale, watchScale } from "./viz/model.ts";');
  expect(history).toContain("unwatch ??= watchScale(() => paint?.());");
  expect(history).toContain("unwatch?.(); unwatch = undefined;");
  const model = readFileSync("web/viz/model.ts", "utf8");
  expect(model).toContain("export function watchScale(");
  expect(model).toContain("export function canvasScale(");
});

test("the browser full-graphics leg asserts presented pixels, not only the backend name", () => {
  const run = readFileSync("tests/browser/run.py", "utf8");
  // A clear-colour-only canvas passes backend-name and label assertions; the leg must read the
  // canvas's own screenshot pixels and fail on a blank frame, before and after a resize.
  expect(run).toContain("def assert_presented_canvas(page: Page, host_name: str) -> None:");
  expect(run).toContain('assert_presented_canvas(page, "topology")');
  expect(run).toContain('assert_presented_canvas(page, "scope")');
  expect(run.match(/assert_presented_canvas\(page, "topology"\)/g)?.length).toBe(3); // Plain leg + Full initial + after resize-home
  // Turning Full on must change presented pixels against the captured Plain frame (section 7):
  // the backend label alone would pass a silent potato fallback drawing both frames.
  expect(run).toContain('page.get_by_role("radio", name="Plain").check()');
  expect(run).toContain("def presented_pixels(page: Page, host_name: str) -> tuple[int, int, list[tuple[int, int, int]]]:");
  expect(run).toContain("differing > 0.001 * len(full_pixels)");
  expect(run).toContain("Full-vs-Plain topology pixels differ in");
  expect(run).toContain("len(lit) >= min_lit and distinct >= 8");
  expect(run).toContain("paused"); // resize check is documented to also hold while paused below
  expect(run).toContain("ch_lit");
  expect(run).toContain("frac_in_cell"); // per-region grid, not whole-frame only
  expect(run).toContain("centre > 0.002");
});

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
  // Finite factors whose product overflows: the phase holds instead of becoming NaN.
  expect(advancePhase(0.5, 100, 1e308, 1e308)).toBe(0.5);
  expect(advancePhase(0.5, 1e307, 1e307, 1)).toBe(0.5);
});

test("the GPU pulse clock is a bounded CPU phase on the selected route only, not an unbounded shader time", () => {
  const src = readFileSync("web/viz/gpu.ts", "utf8");
  expect(src.match(/advancePhase\(/g)?.length).toBe(1); // only the selected route's phase is fed from it; unselected links carry no ambient pulse
  expect(src).toContain("way.selected ? routeFlow : null");
  expect(src).not.toContain("idleFlow");
  expect(src).not.toMatch(/from "three\/tsl"[^;]*\btime\b/);
  expect(src).not.toMatch(/clock\.getElapsedTime|elapsedTime/); // a growing elapsed time reintroduces the float32 drift advancePhase exists to avoid
});

test("smoothstep edges in gpu.ts are all increasing (low < high)", () => {
  const src = readFileSync("web/viz/gpu.ts", "utf8");
  const calls = [...src.matchAll(/smoothstep\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,/g)];
  expect(calls.length).toBe(2); // pulse head and tail; a third must be checked here too
  for (const m of calls) {
    expect(Number(m[1])).toBeLessThan(defined(Number(m[2])));
  }
});

test("viz COLORS and lamp colours agree with the CSS custom properties they mirror", () => {
  const css = readFileSync("web/style.css", "utf8");
  const vars = new Map<string, string>();
  // First definition wins: the prefers-contrast block redefines --hair/--grid
  // to the rule token, and the base token is what COLORS mirrors.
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
  // Each state has its own shape, not only its own color: disc, open ring, diamond, flat bar.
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
  // trace3 is the midpoint of the trace-to-trace2 ramp (cyan #70ccff to text #f2f5ff),
  // so a third categorical series stays on the ramp instead of borrowing route periwinkle.
  expect(COLORS.trace3).toBe("#b1e1ff");
  expect(vars.get("--selection")).toBe(COLORS.selection.toLowerCase());
  expect(vars.get("--grid")).toBe(COLORS.grid.toLowerCase());
  // Sign-in quotes the --hair token itself, never an orphan line hex beside the palette.
  const login = readFileSync("src/loginpage.ts", "utf8");
  expect(login).toContain(`stroke: ${vars.get("--hair")}`);
  expect(login).not.toContain("#62766a");
});

test("rounded controls and lamps frame square chart marks in both renderers", () => {
  const css = readFileSync("web/style.css", "utf8");
  expect(css).toContain("--radius: 0.5rem;");
  expect(css).toContain("border-radius: var(--radius);");
  expect(css).toMatch(/\.lamp \{[^}]*border-radius: 50%/);
  expect(css).toContain("border: 1px solid var(--hair);");
  expect(css).toContain(".mark { font-size: var(--step-1); line-height: 1.3; }");
  expect(css).toContain(".mark a { color: inherit; padding-block: 1px; text-decoration: none; text-transform: capitalize; }");
  expect(css).not.toContain("font-size: 1.375rem;");
  expect(css).not.toContain("font-size: 1rem;");
  expect(css).toContain("padding: 0.5rem 0.75rem; background: transparent; min-width: 0;");
  // Chart marks stay square (the polygons both renderers paint are compared below): no round
  // join softens a trace corner in either renderer or the starts trend.
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  const potato = readFileSync("web/viz/potato.ts", "utf8");
  const insights = readFileSync("web/insights.ts", "utf8");
  expect(potato).not.toContain("ctx.arc(");
  expect(gpu).not.toContain("CircleGeometry");
  expect(potato).not.toMatch(/lineJoin = "round"/);
  expect(insights).not.toContain('"stroke-linejoin": "round"');
  // Bars of the dashboard, too, end square: where they end is the reading.
  expect(readFileSync("web/insights.css", "utf8")).not.toMatch(/\.(?:rate-bar|track|stack|strip|scale)[^{]*\{[^}]*border-radius/);
});

test("scope series use the trace colours, never the state or selection colours", () => {
  const drawScope = readFileSync("web/telemetry.ts", "utf8");
  expect(drawScope).toContain("COLORS.trace");
  expect(drawScope).toContain("COLORS.trace2");
  expect(drawScope).not.toMatch(/COLORS\.(route|amber|red|green)/);
});

test("chartScale rejects non-finite and non-positive maxima so a bad max cannot invert a trace", () => {
  expect(chartScale(100)).toBe(100);
  expect(chartScale(0)).toBe(0);
  expect(chartScale(-5)).toBe(0);
  expect(chartScale(Number.NaN)).toBe(0);
  expect(chartScale(Number.POSITIVE_INFINITY)).toBe(0);
  const telemetry = readFileSync("web/telemetry.ts", "utf8");
  expect(telemetry).toContain("const NET_FLOOR_BPS = 64 * 1024;");
  expect(telemetry).toContain("const DISK_FLOOR_BPS = 1024 * 1024;");
});

test("the GPU canvas is opaque and clears to the night plate", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("alpha: false");
  expect(gpu).toContain(`setClearColor(\`#\${COLORS.night.slice(1)}\`, 1)`);
});

test("GPU shader and backend errors drop to the potato fallback instead of presenting a broken frame", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("r.debug.onShaderError = () => fireLost();");
  expect(gpu).toContain("r.onError = (info) => {");
  expect(gpu.match(/catch \(e\) \{\s*\n\s*console\.warn\("sortie-manager: GPU .*frame failed, using Canvas 2D", e\);\s*\n\s*fireLost\(\)/g)?.length).toBe(3); // the loop, rebuildSafe and the scope's draw guard their frames and name the cause
  expect(gpu).toContain("if (disposed || lostFired) return;"); // the fallback still fires exactly once
});

test("the GPU device-loss handlers stay bound to three's prototype methods", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  // three's onDeviceLost sets `_isDeviceLost` on `this`; captured unbound it throws in strict
  // mode, so the flag never sets (renders keep submitting to the dead device) and fireLost never
  // runs — the stale GPU picture presents forever instead of dropping to potato.
  expect(gpu).toContain("r.onDeviceLost.bind(r)");
  expect(gpu).toContain("r.onError.bind(r)");
  expect(gpu).not.toContain("const threeLost = r.onDeviceLost;\n");
  expect(gpu).not.toContain("const threeError = r.onError;\n");
});

test("a GPU factory throw after renderer creation disposes the half-built renderer instead of leaking its context", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  // `makeRenderer` hands its disposer to the caller's `partial` slot the moment
  // the renderer exists; both factories wrap construction in try/catch and
  // dispose through it before rethrowing, so a post-init throw (label layer,
  // geometry, observer) cannot strand a live context/canvas per retry — the
  // caller never receives the view, so no later `dispose()` could ever run.
  expect(gpu).toContain("if (partial) partial.dispose = dispose;");
  expect(gpu.match(/await partial\.dispose\?\.\(\)\.catch/g)?.length).toBe(1); // the shared makeGpuView wrapper for both factories, awaited so teardown finishes before rethrow; failure named beside build cause, never bare-swallowed
  expect(gpu).toContain("createGpuTopologyLive");
  expect(gpu).toContain("createGpuScopeLive");
});

test("the WebGL capability probe frees its context instead of leaking one against the quota", () => {
  const app = readFileSync("web/app.ts", "utf8");
  expect(app).toContain('getExtension("WEBGL_lose_context")');
  expect(app).toContain("loseContext()");
});

test("the shared renderer dispose removes its canvas, so a half-built mount strands no blank canvas", () => {
  // The view disposes remove their own canvas, but the `partial`-slot disposer used when a factory
  // throws after r.init() disposed only the renderer: its cleared canvas stayed in the host under
  // the fallback paint, still presenting its clear colour over potato's strokes, one per retry.
  // The removal now lives in makeRenderer's dispose (both views' own removes deleted as redundant).
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("try {\n      await r.dispose();\n    } finally {\n      r.domElement.remove();\n    }");
  expect(gpu.match(/r\.domElement\.remove\(\)/g)?.length).toBe(1);
});

test("the GPU device-loss fallback fires once and goes silent after dispose", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("let lostFired = false;");
  expect(gpu).toContain("if (disposed || lostFired) return;");
  expect(gpu).toContain("const dispose = async () => {");
  expect(gpu).toContain("disposed = true;");
  expect(gpu).toContain("await r.dispose();"); // three's dispose is async: awaited so the context is freed before a successor mounts
  expect(gpu).toContain("await disposeRenderer().catch(");
  expect(gpu.match(/await disposeRenderer\(\)\.catch\(/g)?.length).toBe(2); // both views dispose through the guarded path, failure named not masking the remaining frees
  expect(gpu.match(/\br\.dispose\(\)/g)?.length).toBe(1); // only the guarded dispose destroys the renderer
});

test("mountGraphics awaits view dispose before remounting on the same hosts", () => {
  const app = readFileSync("web/app.ts", "utf8");
  // A successor canvas/context mounts on hosts the old GPU view still owns until its
  // async teardown finishes; an unawaited dispose leaked a live context + listener per remount.
  // Guarded per view (disposeStep): both frees run even when the first rejects, still awaited.
  expect(app).toContain("await disposeStep(topo?.dispose.bind(topo));");
  expect(app).toContain("await disposeStep(scope?.dispose.bind(scope));");
  expect(app).toContain("await oldTopo?.dispose();");
  expect(app).toContain("await oldScope?.dispose();");
  expect(app).toContain("await newTopo.dispose();");
  expect(app).toContain("await newScope.dispose();");
});

test("layout reads a non-finite size as 1x1 so every placed point stays finite", () => {
  const groups = [{ name: "b", machines: [{ id: "a", label: "a", detail: "", lamp: "idle" as const, backend: "b", rate: 4 }] }];
  for (const [w, h] of [[Number.NaN, 100], [100, Number.NaN], [Number.POSITIVE_INFINITY, 100], [100, Number.NEGATIVE_INFINITY]] as const) {
    const L = layout(groups, w, h);
    expect(L.machines.size).toBe(1);
    const { under, climbs, tops, over } = picture(L, { selected: "a" }, "a");
    for (const v of [...L.stations, ...L.machines.values()].flatMap((p) => [p.x, p.y]).concat([...under, ...climbs, ...tops, ...over].flatMap((s) => s.p))) expect(Number.isFinite(v), `${w}x${h}`).toBe(true);
  }
});

test("canvasScale caps the ratio and reads a non-finite ratio as 1", () => {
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
  } finally {
    if (prev === undefined) delete (globalThis as { window?: unknown }).window;
    else Object.defineProperty(globalThis, "window", { value: { devicePixelRatio: prev }, configurable: true });
  }
});

test("GPU meshes are single-pass: no back+front double draw", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  // One factory makes the material of every mesh.
  expect(gpu.match(/forceSinglePass: true/g)?.length).toBe(1);
  expect(gpu.match(/new MeshBasicNodeMaterial\(/g)?.length).toBe(1);
  expect(gpu).toContain("GPU device/context lost, using Canvas 2D");
});

test("both scope renderers draw one opaque gridline colour, the grid token premixed over night", () => {
  const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
  const night = rgb(COLORS.night);
  const mixed = rgb(COLORS.grid).map((c, i) => Math.round(c * GRID_ALPHA + (night[i] ?? 0) * (1 - GRID_ALPHA)));
  expect(rgb(COLORS.gridline)).toEqual(mixed);
  for (const f of ["gpu", "potato", "trace", "flow"]) expect(readFileSync(`web/viz/${f}.ts`, "utf8"), f).not.toContain("GRID_ALPHA");
});

test("GPU route pulses hold their phase while paused instead of teleporting on resume", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  // Pausing set the flow uniform to 0 while routePhase kept its accumulated value: on resume the
  // first presented frame jumped every pulse to the phase-0 positions (up to full pulse brightness
  // at the wrong u) instead of continuing from the frozen picture. The phase is held, not zeroed.
  expect(gpu).not.toContain("routeFlow.value = paused ? 0 : routePhase;");
  expect(gpu).toContain("routeFlow.value = routePhase;");
});

test("a remount disposes both GPU views even when the first dispose rejects", () => {
  const app = readFileSync("web/app.ts", "utf8");
  // mountGraphics awaited topo.dispose() then scope.dispose() unguarded: a topology dispose
  // rejecting on an already-lost device skipped the scope teardown (stranding its live
  // context/canvas) and aborted the remount with the gen already bumped, so no view mounted.
  const start = app.indexOf("await disposeStep(topo?.dispose.bind(topo));");
  expect(start).toBeGreaterThan(-1);
  const end = app.indexOf("topo = null;", start);
  const leg = app.slice(start, end);
  expect(leg.indexOf("topo?.dispose.bind(topo)")).toBeLessThan(leg.indexOf("scope?.dispose.bind(scope)"));
  expect(app).not.toContain("await topo?.dispose();\n  await scope?.dispose();");
  expect(app).toContain("graphics view dispose failed during remount");
});

test("the idle GPU import is probed first, so a browser with no WebGL2/WebGPU never downloads the three.js chunk", () => {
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

test("terminal WebGL context loss is logged, not a silent freeze", () => {
  const term = readFileSync("web/term.ts", "utf8");
  expect(term).toContain("terminal WebGL context lost, using the DOM renderer");
  expect(term).toContain("webgl.dispose()");
});

test("one palette carries every view: login, dashboard and history quote the cockpit tokens, no second palette or gradient fill", () => {
  const login = readFileSync("src/loginpage.ts", "utf8");
  const insights = readFileSync("web/insights.ts", "utf8");
  const history = readFileSync("web/history.ts", "utf8");
  const instrument = readFileSync("web/instrument.ts", "utf8");
  const views = readFileSync("web/profile-views.ts", "utf8");
  const css = readFileSync("web/style.css", "utf8");
  // Login carries the app tokens verbatim (night plate, panel, hair rule, periwinkle route, selection), and no other color.
  for (const hex of [COLORS.night, COLORS.panel, COLORS.hair, COLORS.route, COLORS.selection, COLORS.text, COLORS.dim, COLORS.amber, COLORS.red]) {
    expect(login.toLowerCase()).toContain(hex.toLowerCase());
  }
  const palette = new Set([...css.matchAll(/--[\w-]+: (#[0-9a-f]{6});/g)].map((m) => defined(m[1])));
  for (const hex of Object.values(COLORS)) if (typeof hex === "string") palette.add(hex.toLowerCase());
  palette.add("#5655d9"); // the mark on light ground, which only the tab icon meets
  for (const [hex] of login.matchAll(/(?<=%23|#)[0-9a-f]{6}\b/g)) expect([...palette], hex).toContain(`#${hex}`);
  expect(login).not.toContain("#62766a");
  expect(login).not.toMatch(/#e26ad4|#12203a|#3a1f4a|#d7e2f0|#8fa4bf|#141e2c|#2c394b/i);
  expect(css).toContain("--route-hover: #bbc5ff;");
  expect(css).toContain("background: var(--route-hover)");
  // No color stands for a machine, a profile or a session: names do. The sixth series was the red of a
  // failed machine. Route periwinkle marks the selected machine and the primary key, so no reading takes it.
  expect(history).not.toMatch(/COLORS\.(route|green|dim)\b/);
  for (const source of [insights, history, instrument, views]) {
    expect(source).not.toMatch(/#[0-9a-fA-F]{6}/);
    expect(source).not.toMatch(/linearGradient|SERIES/);
  }
  expect(insights + instrument).not.toContain("--route");
  // B612 is the primary UI face; system-ui is only the pre-webfont fallback.
  expect(css).toContain('--ui: "B612", system-ui, sans-serif;');
});

test("one night plate carries every surface: dialog scrim is night at 78%, dashboard headings stay in sentence case, launch icon is decorative", () => {
  const css = readFileSync("web/style.css", "utf8");
  const html = readFileSync("web/index.html", "utf8");
  expect(readFileSync("web/panels.css", "utf8")).toContain("dialog::backdrop { background: rgba(11, 14, 22, 0.78); }");
  expect(css).not.toContain("rgba(4, 9, 18");
  for (const file of new Bun.Glob("**/*.css").scanSync("web")) expect(readFileSync(`web/${file}`, "utf8"), file).not.toMatch(/uppercase/);
  expect(html).not.toContain("\uFF0B");
  expect(html).toContain('id="open-launch"><svg class="icon" aria-hidden="true"');
});

test("the periwinkle route accent matches the mark and the renderer palette", () => {
  const css = readFileSync("web/style.css", "utf8");
  const html = readFileSync("web/index.html", "utf8");
  expect(css).toContain("--route: #9eabff;");
  expect(css).toContain("--route-hover: #bbc5ff;");
  expect(css).not.toMatch(/--magenta|#b8a6ff|#c9bcff/i);
  expect(COLORS.route).toBe("#9eabff");
  expect(html).toContain("%239eabff");
  expect(html).not.toContain("b8a6ff");
  for (const sheet of [css, readFileSync("web/branches.css", "utf8")]) expect(sheet).not.toMatch(/linear-gradient|radial-gradient|backdrop-filter|glass/i);
});

test("the cockpit identity is pinned, not emergent: type scale, rounded controls, one palette in every carrier", () => {
  const css = readFileSync("web/style.css", "utf8");
  const html = readFileSync("web/index.html", "utf8");
  const login = readFileSync("src/loginpage.ts", "utf8");
  const term = readFileSync("web/term.ts", "utf8");
  // Deliberate type scale (B612 placard labels over a mono numeric step), not framework defaults.
  expect(css).toContain("--step--2: 0.75rem;");
  expect(css).toContain("--step--1: 0.8125rem;");
  expect(css).toContain("--step-0: 0.9375rem;");
  expect(css).toContain("--step-1: 1.125rem;");
  expect(css).toContain("--step-2: 1.75rem;");
  // Readings take the text face: its digits are as wide as each other, and the mono's full-cell
  // period reads "7. 0M". The mono stays on code, ids and logs.
  expect(css).toContain("--num: var(--ui);");
  expect(css).toContain('--mono: "B612 Mono", ui-monospace, monospace;');
  // The modal dim is the night plate itself, never an off-palette navy wash.
  expect(readFileSync("web/panels.css", "utf8")).toContain("dialog::backdrop { background: rgba(11, 14, 22, 0.78); }");
  expect(css).not.toContain("rgba(4, 9, 18");
  expect(readFileSync("web/panels.css", "utf8")).toContain("border: 1px solid var(--hair); border-radius: 1rem;");
  expect(login).toContain("border-radius: 0.5rem;");
  expect(login).not.toContain("glass-cockpit");
  // Every carrier quotes the same tokens: favicon, sign-in plate, terminal theme.
  expect(html).toContain('content="#0b0e16"');
  expect(login).toContain('content="#0b0e16"');
  expect(term).toContain("background: COLORS.night");
  expect(term).toContain("cursor: COLORS.route");
  // One mark everywhere: app bar, both tab icons, share plate, sign-in drawing and the README files.
  const icon = `viewBox='0%200%2032%2032'%3E%3Cstyle%3E@media(prefers-color-scheme:light)%7Bpath%7Bfill:%235655d9%7D%7D%3C/style%3E%3Cpath%20fill='%239eabff'%20d='${MARK.replaceAll(" ", "%20")}'/%3E`;
  expect(html).toContain(`viewBox="0 0 32 32" fill="currentColor"><path d="${MARK}"/></svg>`);
  expect(html).toContain(icon);
  expect(html.split(MARK.replaceAll(" ", "%20"))).toHaveLength(3);
  expect(LOGIN_PAGE).toContain(icon);
  expect(LOGIN_PAGE).toContain(`<path class="wing" d="${MARK}"/>`);
  for (const file of ["mark", "banner", "lockup-dark", "lockup-light"]) expect(readFileSync(`docs/assets/brand/${file}.svg`, "utf8"), file).toContain(`d="${MARK}"`);
  // Every ANSI slot is a plate paint: no xterm stock colour leaks into remote output.
  for (const slot of ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"]) {
    expect(term).toContain(`${slot}: COLORS.`);
  }
  expect(term).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  // No generated-look cluster crept back in: no gradient/glass/shadow/hover shell.
  expect(css).not.toMatch(/linear-gradient|radial-gradient|backdrop-filter/i);
  expect(css).not.toMatch(/:hover[^{]*\{[^}]*scale\(/i);
  expect(css).not.toMatch(/text-shadow/i);
  // The shipped faces carry only 400/700 (web/app.ts): intermediate weights synthesize
  // from those and read as the framework default, so type stays on the pinned pair.
  expect(css).not.toMatch(/font-weight:\s*(500|600)\b/);
  // The figures of the start page, a workload view and a machine are the largest type beside their units.
  expect(readFileSync("web/insights.css", "utf8")).toContain(".hero { font: 700 min(3.5rem, 20cqi)/1 var(--num);");
  expect(readFileSync("web/insights.css", "utf8")).toContain(".kpi-value { font: 700 var(--step-2)/1.1 var(--num);");
  expect(readFileSync("web/machine.css", "utf8")).toContain(".figure-value { font: 700 1.375rem/1.5 var(--num);");
  expect(css).toContain("font: var(--step-0)/1.45 var(--ui);");
  expect(css).toContain(".fleet-list .repo { grid-area: repo; font-weight: 700; font-size: var(--step-0);");
  // A text size is a step of the scale, or one of the display sizes DESIGN.md names.
  const sizes = [...new Bun.Glob("**/*.css").scanSync("web")].filter((file) => file !== "xterm.css").flatMap((file) =>
    [...readFileSync(`web/${file}`, "utf8").matchAll(/font(?:-size)?:[^;}]*?([\d.]+(?:rem|px|em)\b)/g)].map((m) => m[1]));
  expect([...new Set(sizes)].sort()).toEqual(["1.375rem", "1.5rem", "3.5rem"]);
  // Sign-in quotes the app's wordmark and focus geometry verbatim, not a second spelling:
  // the tab reads "sortie manager" like the app bar, and the amber ring sits 1px out like
  // every app stop (the old 2px offset and hyphenated title were off-token defaults).
  expect(login).toContain("<title>sortie manager sign-in</title>");
  expect(login).toContain("a:focus-visible, button:focus-visible { outline: 2px solid #f8c46a; outline-offset: 1px; }");
  expect(login).not.toContain("outline-offset: 2px");
  // Both pages have the same thin scrollbars.
  expect(css).toContain("scrollbar-width: thin; scrollbar-color: var(--faint) transparent;");
  expect(css).toContain("--faint: #6b758b;");
  expect(login).toContain("scrollbar-width: thin; scrollbar-color: #6b758b transparent;");
  // Native disclosure and progress take the cockpit paint, not UA chrome.
  expect(css).toContain('.group-head[aria-expanded="true"]::before, details[open] > summary::after { transform: rotate(45deg); }');
  expect(css).toContain("progress, .bar-meter { border: 1px solid CanvasText; }");
  // Checkboxes and radios take the shared palette everywhere, not UA accent chrome:
  // fleet ticks, dialog toggles and the render-mode radios read as one cockpit.
  expect(css).toContain("appearance: none; -webkit-appearance: none;");
  expect(css).toContain('input[type="checkbox"]:is(:checked, :indeterminate)::before { background: var(--route); border-color: var(--route); }');
  expect(css).not.toContain("accent-color");
  expect(css).not.toContain("@media (forced-colors: none)");
  expect(html).toContain('<span class="mark-name">sortie <span>manager</span></span>');
  expect(css).toContain(".mark-name span { color: var(--dim); font-weight: 400; }");
  expect(css).not.toContain(".mark span { color: var(--dim); font-weight: 400; }");
  // Inline SVG stays square too: the k0s reference diagram nodes and the trend
  // bars in profile-views carry no rounded corner, like the renderer marks.
  expect(readFileSync("web/profile-views.ts", "utf8")).not.toMatch(/\brx:/);
  expect(css).toContain(".js-progress-skin::-webkit-progress-value { background: var(--route); }");
  expect(html).toContain('id="bulk-progress" class="js-progress-skin"');
  // One drawn select arrow, the only image in the sheet: the page policy allows data: images. Forced colors keep the native one.
  expect(css.match(/data:image\//g)).toHaveLength(1);
  expect(css).toMatch(/\nselect \{\n {2}cursor: pointer; appearance: none;[^}]*url\("data:image\/svg\+xml,/);
  expect(css).toContain("@media (forced-colors: active) { select { appearance: auto; background-image: none; } }");
  expect(readFileSync("src/server.ts", "utf8")).toContain("img-src 'self' blob: data:;");
  expect(css).toContain('input[type="search"]::-webkit-search-cancel-button {');
  // The cross is painted, not clipped: a clip-path would cut the click target down to its strokes.
  expect(css.slice(css.indexOf("::-webkit-search-cancel-button {"), css.indexOf("::-webkit-search-cancel-button:hover"))).not.toContain("clip-path:");
  // No renderer draws letters: names and figures on the map and the charts are page text on the same scale,
  // which grows with the browser's text size.
  for (const f of ["gpu", "potato"]) expect(readFileSync(`web/viz/${f}.ts`, "utf8"), f).not.toMatch(/fillText|\.font\b|CSS2DRenderer/);
  expect(readFileSync("web/branches.css", "utf8")).not.toMatch(/font-size:\s*[\d.]+(?:rem|px)/);
  // The dashboard's charts keep their words in the page, where they follow the text size of the browser.
  const insights = readFileSync("web/insights.ts", "utf8");
  expect(insights).not.toMatch(/font-size|fontSize|svg\("text"/);
  // The k0s diagram uses 13/11 for names and details.
  const pv = readFileSync("web/profile-views.ts", "utf8");
  expect(pv).toContain('"font-size": 11');
  expect(pv).toContain("size = 11");
  expect(pv).toContain("label(x, y - 3, name, color, 13)");
  // Terminal face is --step--1 (13px); xterm takes a number.
  expect(term).toContain("fontSize: drawnSize(13)");
  expect(term).toContain("--step--1 (0.8125rem)");
});

test("head and confirm copy name this cockpit, not a template: og plate quotes the tokens, OK never ships", () => {
  const html = ["web/index.html", "web/launch.ts", "web/dialog.ts"].map((f) => readFileSync(f, "utf8")).join("\n");
  const app = readFileSync("web/app.ts", "utf8");
  // Shares carry the night plate and the route glyph themselves (no auto-generated
  // og-image service, no stock preview): the data-URI plate is the favicon mark on
  // --night, so a shared link reads as this cockpit with the logo removed too.
  expect(html).toContain('property="og:image" content="data:image/svg+xml,');
  expect(html).toContain("%230b0e16");
  expect(html).toContain("%239eabff");
  expect(html).toContain('name="description" content="sortie manager: browser cockpit');
  // The og plate is a 1200x630 share plate (viewBox 0 0 1200 630 + width/height meta),
  // not the 30px favicon glyph scaled up: a 30-unit plate strobes at share size.
  expect(html).toContain("viewBox='0%200%201200%20630'");
  expect(html).toContain('property="og:image:width" content="1200"');
  expect(html).toContain('property="og:image:height" content="630"');
  // Launch placeholders name this cockpit's work, not a template prompt: the cloud-agent
  // textarea shows a concrete instruction, the args box shows a flag shape.
  expect(html).toContain('placeholder="e.g. run the review and leave the tree clean"');
  expect(html).toContain('placeholder="--flag=value"');
  expect(html).not.toContain('placeholder="What should the agent do?"');
  expect(html).not.toContain('placeholder="one argument per line"');
  // The shared confirm submit names the caller verb (Release, Update); the pre-JS
  // and empty-label default is "Confirm", never the bare library "OK".
  expect(html).toContain('id="confirm-ok" class="primary">Confirm</button>');
  expect(html).not.toContain(">OK</button>");
  expect(readFileSync("web/dialog.ts", "utf8")).toContain('ok.textContent = okLabel || "Confirm";');
  // An empty profile card reads as an instrument placard, not a shrug.
  expect(readFileSync("web/machine.ts", "utf8")).toContain('text.join("\\n") || "no output"');
  expect(app).not.toContain('|| "nothing")');
});

test("connecting copy names its target, not a template: no bare Connecting ships", () => {
  const term = readFileSync("web/term.ts", "utf8");
  const desktop = readFileSync("web/desktop.ts", "utf8");
  const wall = readFileSync("web/wall.ts", "utf8");
  // The terminal, the desktop pane and the wall toggle each waited on a named
  // machine or fleet; the bare verb read identically in every generated app.
  expect(term).toContain("term.write(`Connecting to " + "$" + "{title}…`);");
  expect(term).not.toContain('term.write("Connecting…")');
  expect(desktop).toContain("note.textContent = `Connecting to the desktop of " + "$" + "{id}…`;");
  expect(desktop).not.toContain('note.textContent = "Connecting…"');
  expect(wall).toContain('toggle.textContent = "Connecting to live desktops…";');
  expect(wall).not.toContain('toggle.textContent = "Connecting…"');
});

test("data-saver and slow connections keep the potato paint instead of eagerly downloading the GPU chunk", () => {
  const app = readFileSync("web/app.ts", "utf8");
  // The GPU chunk is a large download for an upgrade of an already-painted map; a saveData
  // or 2g/3g connection must skip the import (the Full radio remounts and fetches it on demand).
  expect(app).toContain('if (!picked && (connection?.saveData || connection?.effectiveType === "2g" || connection?.effectiveType === "3g")) return;');
  // Full picked by hand is not held back: the choice did nothing.
  expect(app).toContain("void mountGraphics(true).catch(");
  expect(app.indexOf("saveData")).toBeLessThan(app.indexOf('import("./viz/gpu.ts")'));
  expect(app.indexOf("effectiveType")).toBeLessThan(app.indexOf('import("./viz/gpu.ts")'));
});

test("the potato renderer is split from the entry chunk and names a failed load", () => {
  const app = readFileSync("web/app.ts", "utf8");
  // Statically importing potato priced its bytes into the entry every visit parses
  // before first paint; mountPotato now awaits the dynamic chunk (modulepreloaded
  // low by src/server.ts), and a failed chunk names itself on the status line.
  expect(app).not.toContain('import { PotatoScope, PotatoTopology } from "./viz/potato.ts";');
  expect(app).toContain('import("./viz/potato.ts")');
  expect(app).toContain("Plain graphics failed to load");
  expect(app).toContain("async function mountPotato(topoHost: HTMLElement, scopeHost: HTMLElement, gen: number)");
});

test("terminal chunk warms on intent, GPU chunk stays idle-gated", () => {
  const app = readFileSync("web/app.ts", "utf8");
  // Hover/focus on a terminal action starts the terminal chunk behind the click;
  // a failed warm clears the flag so the click retries. GPU stays behind idle.
  // The stylesheet warms beside the chunk, not after it parses (serial waterfall).
  expect(app).toContain("function warmDock()");
  expect(app).toContain("warmDockOnIntent();");
  expect(app).toContain('"pointerenter", warmDock');
  expect(app).toContain('"focus", warmDock');
  expect(app).toContain('link.href = "/xterm.css"');
  expect(app).toContain('link.dataset.xtermCssFailed = "true"');
  expect(app).toContain('import("./viz/gpu.ts")');
});

test("scope rows leave the shared canvas visible behind their labels", () => {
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
  ratio: (dpr: number) => void;
  window: (type: string) => void;
  /** How often the page was told that the GPU was lost. */
  lost: () => void;
  losses: () => number;
};

/** Runs `body` on a page of stubs, `W` by `H`, with three.js up to its draw call. */
async function onStage(body: (s: Stage) => void | Promise<void>, over: Partial<{ render: () => void }> = {}): Promise<void> {
  const { ctx, paints } = recorder();
  const frames: Stage["frames"] = [];
  let loop: ReturnType<Stage["loop"]> = null;
  let losses = 0;
  const listeners = new Map<string, Set<() => void>>();
  const on = (type: string, f: () => void) => { if (!listeners.has(type)) listeners.set(type, new Set()); defined(listeners.get(type)).add(f); };
  const off = (type: string, f: () => void) => { listeners.get(type)?.delete(f); };
  const fire = (type: string) => { for (const f of [...listeners.get(type) ?? []]) f(); };
  class Element {}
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
    spyOn(WebGPURenderer.prototype, "init").mockImplementation(async function (this: WebGPURenderer) { return this; }),
    spyOn(WebGPURenderer.prototype, "render").mockImplementation((scene, camera) => { over.render?.(); frames.push({ scene, camera }); }),
    spyOn(WebGPURenderer.prototype, "setAnimationLoop").mockImplementation(async (cb) => { loop = cb as ReturnType<Stage["loop"]>; }),
    spyOn(WebGPURenderer.prototype, "dispose").mockImplementation(async () => {}),
  ];
  for (const [k, value] of Object.entries(stubs)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  try {
    await body({
      host: node() as Host, paints, frames, loop: () => loop, window: fire,
      ratio(dpr) { view.devicePixelRatio = dpr; fire("ratio"); },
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

test("both maps paint the same picture: shapes, colors and order, for every size of fleet and every pick", async () => {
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

test("what the Full map adds is depth behind the picture, which stays pixel for pixel wherever the eye stands", async () => {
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
    await gpu.dispose();
  });
});

test("the GPU map presents every change at once and asks for frames only while something moves", async () => {
  await onStage(async ({ host, frames, loop, losses, lost }) => {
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
    expect(loop()).toBeNull(); // the first picture stands still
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
    expect(run(4700)).toBeGreaterThan(100);
    expect(loop()).toBeNull();
    expect(run(5000)).toBe(0);
    expect(losses()).toBe(0);
    await topo.dispose();
  });
});

test("a mesh grows out of the last one: old heights and colors where the corners are the same machines'", async () => {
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
      // "100%" stands right of the plot, 8 px away, a percent sign as wide as two letters.
      expect(Math.max(...xs)).toBeCloseTo(260 - inset - 8 - 5 * 6.6, 5);
    }
  });
});

test("both telemetry renderers paint the same charts: grid, ground, traces, gaps and samples", async () => {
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
    plain.dispose();
  });
});

test("every view keeps its last picture on a host without a size, and paints again at a new display scale", async () => {
  await onStage(async ({ host, paints, frames, ratio, lost, losses }) => {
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
          // The plain renderers measure their canvas, the GPU ones their host: the stub sizes both.
          await sized(host, w, h, () => { render(view as never); });
        }
        if (name.startsWith("GPU")) expect(presented(), name).toBe(before);
        // Moving the window to another display fires no resize: the bitmap kept the old scale, stretched or clipped.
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
async function sized(host: Host, w: number, h: number, body: () => void): Promise<void> {
  const had = [host.w, host.h] as const;
  [host.w, host.h] = [w, h];
  body();
  [host.w, host.h] = had;
}

test("paper gets its own width: charts and map are drawn for it before the page is laid out, and again after", async () => {
  await onStage(async ({ host, paints, frames, window }) => {
    const gpu = await createGpuScope(host, () => { throw new Error("lost"); });
    const plain = new PotatoScope(host);
    for (const view of [gpu, plain]) view.render([busyChart([1, 2])], [scopeRow()], 2);
    const style = host.style as unknown as Record<string, unknown>;
    const count = () => [frames.length, paints.filter((p) => p.op === "plate").length];
    const [a, b] = count() as [number, number];
    // The browser sends no resize for a print, so the charts kept the width of the screen and lost their right end.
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

test("every renderer keeps the cockpit palette around its canvas in forced colors", async () => {
  // A canvas keeps its own colors there. The plate behind it turned white under a light contrast theme, with near-white names on it.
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

test("page styles: later rules do not undo a state, and each special mode reaches its target", () => {
  const read = (f: string) => readFileSync(`web/${f}.css`, "utf8");
  const [style, branches, insights] = [read("style"), read("branches"), read("insights")];
  // The pressed chip keeps its look under the pointer: both selectors weigh the same, so the later one counts.
  expect(branches.indexOf(".state-chips button:hover {")).toBeGreaterThan(-1);
  expect(branches.indexOf(".state-chips button:hover {")).toBeLessThan(branches.indexOf('.state-chips button[aria-pressed="true"] {'));
  // The bulk Release is gated by aria-disabled, and lit up like one that works.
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

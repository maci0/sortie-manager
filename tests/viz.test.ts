import { defined } from "../defined.ts";
import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { LOGIN_PAGE, MARK } from "../src/loginpage.ts";
import { draw, type Lane } from "../web/history.ts";
import { AdditiveBlending, type Mesh, type MeshBasicNodeMaterial, NormalBlending, type Object3D, WebGPURenderer } from "three/webgpu";
import { createGpuScope, createGpuTopology } from "../web/viz/gpu.ts";
import { PotatoScope, PotatoTopology } from "../web/viz/potato.ts";
import { advancePhase } from "../web/viz/flow.ts";
import { canvasScale, chartScale, COLORS, GRID_ALPHA, LAMP_COLOR, layout, warpRow, type Chart, type Graph, type Lamp, type Point, type TopologyView } from "../web/viz/model.ts";

test("ribbon tangents reject non-finite squared lengths, not only zero ones", () => {
  // A huge finite tangent squares to Infinity, which passes a bare > 0 check and
  // normalizes to (0, 0), collapsing the ribbon corner onto the sample point; the
  // guard must require a finite squared length so such tangents reuse the previous one.
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("const lsq = t.lengthSq();");
  expect(gpu).toContain("lsq > 0 && Number.isFinite(lsq)");
});

test("GPU topology plates are sized like potato plates, not half of them", () => {
  // disc() scales the shared PlaneGeometry(2, 2), which spans -1..1, so scale = radius puts
  // the plate half-extent at `radius` — potato plate()'s half argument. A radius/2 scale
  // halved every GPU machine/hub plate (dots read half the potato size on the same fleet).
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("m.scale.set(radius, radius, 1);");
  expect(gpu).not.toContain("m.scale.set(radius / 2, radius / 2, 1);");
  // The history chart plots through the same finite-sample guard as both scope renderers.
  const history = readFileSync("web/history.ts", "utf8");
  expect(history).toContain("point.value === null || !Number.isFinite(point.value)");
  // The dot that rides on a lane, too, needs a value: the map behind it holds finite ones only.
  expect(history).toContain("result.points.filter(({ value }) => value !== null && Number.isFinite(value))");
});

test("the history canvas caps its device-pixel scale like the viz canvases", () => {
  const history = readFileSync("web/history.ts", "utf8");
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

test("both topology paths draw unselected wires in the one rule colour, selected in route", () => {
  // The model promises one picture across renderers; the GPU path painted unselected
  // wires cyan while potato used the rule grey, so the same fleet read blue-green on
  // Full and grey on Plain. One token owner (COLORS) feeds both paths.
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  const potato = readFileSync("web/viz/potato.ts", "utf8");
  expect(gpu).toContain("sel ? COLORS.route : COLORS.rule");
  expect(potato).toContain("sel ? COLORS.route : COLORS.rule");
  expect(gpu).not.toContain("sel ? COLORS.route : COLORS.cyan");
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

test("the GPU scope draw and topology rebuild drop to potato on any failure, not only render()", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  // Scope: geometry build and render share one try whose catch falls back (the old inner try left
  // a geometry throw uncaught, presenting the stale cleared scene).
  expect(gpu).toContain("const draw = (charts: Chart[], rows: HTMLElement[]) => {\n    try {");
  expect(gpu).not.toContain("try {\n      r.render(scene, camera);\n    } catch (e) {\n      console.warn(\"sortie-manager: GPU scope frame failed, using Canvas 2D\", e);\n      fireLost(); // drop the failed frame to potato instead of leaving a stale scope picture\n    }");
  // Topology: rebuild is only called outside the animation loop through rebuildSafe now.
  expect(gpu).toContain("const rebuildSafe = () => {");
  expect(gpu.match(/rebuildSafe\(\);/g)?.length).toBe(3); // render + onFocus + animation-loop ratio-change call sites
  expect(gpu).toContain("new ResizeObserver(() => rebuildSafe())");
  expect(gpu).not.toMatch(/const ro = new ResizeObserver\(\(\) => rebuild\(\)\)/);
  expect(gpu).toContain("(o as Mesh).geometry?.dispose();");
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
  // A display-scale change alone fires no ResizeObserver: the GPU loop must re-read the
  // ratio and rebuild, or the opened CSS box stretches the old drawing buffer indefinitely.
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("let appliedRatio: number | null = null;");
  expect(gpu).toContain("appliedRatio = canvasScale();");
  expect(gpu).not.toContain("function pixelRatio(");
  expect(gpu).not.toContain("MAX_PIXEL_RATIO");
  expect(gpu).toContain("if (appliedRatio !== null && ratio !== appliedRatio && graph) {");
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
  expect(src).toContain('sel ? "route" : null');
  expect(src).not.toContain("idleFlow");
  expect(src).not.toMatch(/from "three\/tsl"[^;]*\btime\b/);
  expect(src).not.toMatch(/clock\.getElapsedTime|elapsedTime/); // a growing elapsed time reintroduces the float32 drift advancePhase exists to avoid
});

test("smoothstep edges in gpu.ts are all increasing (low < high)", () => {
  const src = readFileSync("web/viz/gpu.ts", "utf8");
  const calls = [...src.matchAll(/smoothstep\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,/g)];
  expect(calls.length).toBe(3); // pulse head/tail, trace edge; a fourth must be checked here too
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
  expect(css).toContain("@media (forced-colors: active) { .lamp.lamp { color: CanvasText; } }");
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
  // Chart marks stay square: no ctx.arc dot, no CircleGeometry disc, no round
  // join softens a trace corner in either renderer or the starts trend.
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  const potato = readFileSync("web/viz/potato.ts", "utf8");
  const insights = readFileSync("web/insights.ts", "utf8");
  expect(potato).not.toContain("ctx.arc(");
  expect(potato).toContain("ctx.rect(x - half, y - half, half * 2, half * 2);");
  expect(gpu).not.toContain("CircleGeometry");
  expect(gpu).toContain("new PlaneGeometry(2, 2)");
  expect(gpu).toContain("new PlaneGeometry(TRACE_WIDTH_PX, TRACE_WIDTH_PX)");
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

test("scope traces draw flat in both renderers: no halo pass, no glow copy", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  const potato = readFileSync("web/viz/potato.ts", "utf8");
  // Only the scope ribbon keeps the hard edge; the old exp(-14 d^2) link profile was a glow.
  expect(gpu.match(/float\(1\)\.sub\(smoothstep\(0\.42, 0\.5, d\)\)/g)?.length).toBe(1);
  expect(gpu).not.toContain("exp(d.mul(d)");
  expect(gpu).not.toContain("soft halo");
  expect(potato).toContain("ctx.lineWidth = 1.5;");
  expect(potato).not.toContain("GPU glow");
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

test("both scope paths guard zero-size hosts, bad maxima and non-finite samples", () => {
  const potato = readFileSync("web/viz/potato.ts", "utf8");
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  for (const src of [potato, gpu]) {
    expect(src).toContain("chartScale");
    expect(src).toMatch(/Number\.isFinite\(v\)/);
  }
  expect(potato).toContain("if (!Number.isFinite(cw) || !Number.isFinite(ch) || cw <= 0 || ch <= 0) return;");
  expect(gpu).toContain("if (!Number.isFinite(cw) || !Number.isFinite(ch) || cw <= 0 || ch <= 0) return;");
  // Both paths keep the grid and skip only the trace on a bad max, so a broken scale never blanks the chart box in one renderer only.
  expect(potato).toContain("if (!scale) return;");
  expect(gpu).toContain("if (!scale) return;");
  // The GPU topology guards zero-size before clearing, so minimizing holds the last picture instead of blanking the scene.
  const guard = gpu.indexOf("if (!graph || !size) {");
  expect(guard).toBeGreaterThan(-1);
  expect(guard).toBeLessThan(gpu.indexOf("clear();", gpu.indexOf("function rebuild()")));
  expect(potato).toContain("if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;");
});

test("GPU canvas is opaque, discs and ribbons are double-sided, labels sweep the layer", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("alpha: false");
  expect(gpu).toContain(`setClearColor(\`#\${COLORS.night.slice(1)}\`, 1)`);
  expect(gpu).toContain("DoubleSide");
  expect(gpu).toContain("replaceChildren()");
});

test("hit testing picks in CSS pixels, the unit layout() runs in, in both topology paths", () => {
  const potato = readFileSync("web/viz/potato.ts", "utf8");
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  // Potato redraws on every render, so its layout points are CSS pixels under the dpr transform.
  expect(potato).toContain("ctx.setTransform(dpr, 0, 0, dpr, 0, 0)");
  // The GPU loop's pixel ratio is capped for fill rate, so scaling a click by the drawing-buffer
  // ratio would aim it at the wrong machine on DPR > 2 displays; the click must stay in CSS pixels.
  expect(gpu).toContain("pickMachine(L, e.clientX - b.left, e.clientY - b.top)");
  expect(gpu).not.toContain("r.domElement.width / b.width");
  // Potato must pick in CSS pixels too: scaling the click by canvas.width/rect.width (the dpr)
  // pushed the point past its machine — on a DPR-2 display a centre click picked nothing.
  expect(potato).toContain("pickMachine(this.layout, e.clientX - r.left, e.clientY - r.top)");
  expect(potato).not.toContain("canvas.width / r.width");
});

test("both scope paths dot a lone finite run, not only a lone-sample series", () => {
  const potato = readFileSync("web/viz/potato.ts", "utf8");
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  // GPU flushes a one-sample run to a plate wherever the gap falls.
  expect(gpu).toContain("if (run.length === 1) {");
  // Potato plates the same run: a fresh stream is null-padded to 30 samples, so a whole-array
  // length check lost the first real sample's plate (and placed a sole plate at the right edge
  // instead of its warped x).
  expect(potato).toContain("plate(ctx, insidePlot(x0 + cw * defined(xs[j]), x0, x0 + cw)");
  expect(potato).not.toContain("n === 1 ? s.values[0]");
});

test("GPU shader and backend errors drop to the potato fallback instead of presenting a broken frame", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("r.debug.onShaderError = () => fireLost();");
  expect(gpu).toContain("r.onError = (info) => {");
  expect(gpu.match(/catch \(e\) \{\s*\n\s*console\.warn\("sortie-manager: GPU .*frame failed, using Canvas 2D", e\);\s*\n\s*fireLost\(\)/g)?.length).toBe(3); // loop + rebuildSafe + scope draw guard their frames and name the cause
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

test("the potato views repaint on a device-pixel-ratio change, like the GPU loop polls", () => {
  const potato = readFileSync("web/viz/potato.ts", "utf8");
  // A display-scale change at the same CSS size fires no ResizeObserver: without the watcher the
  // bitmap kept the old scale until the next data redraw, while the GPU path rebuilds on the poll.
  const model = readFileSync("web/viz/model.ts", "utf8");
  expect(model).toContain("function watchScale(");
  expect(model).toContain("(resolution:");
  expect(potato).toContain('watchScale, type Chart');
  expect(potato.match(/[=] watchScale\(/g)?.length).toBe(2); // one subscription per view
  expect(potato).toContain("this.unwatchScale();"); // both views unsubscribe on dispose
  expect(potato).not.toContain("export function watchScale(");
  expect(potato).not.toContain("export function canvasScale(");
});

test("the GPU scope repaints on a device-pixel-ratio change, like its topology and potato peers", () => {
  // The GPU scope has no animation loop polling canvasScale() like topology, and draw() runs only
  // on render/resize: a display-scale change at the same CSS size left its drawing buffer at the
  // old scale (stretched soft or clipped) until the next telemetry redraw, while both potato
  // views and the history chart already watched. Every viz path now invalidates on the change.
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("watchScale, type Chart");
  expect(gpu.match(/[=] watchScale\(/g)?.length).toBe(1); // the scope subscription; topology polls instead
  expect(gpu).toContain("const unwatchScale = watchScale(() => last && draw(last.charts, last.rows));");
  expect(gpu).toContain("step(unwatchScale);"); // disposed with the view (guarded step), not leaked per remount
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

test("the GPU scope trace rises from the bottom edge, matching potato", () => {
  // Potato (canvas y-down) plots y = (y0 + ch) - ch * frac: zero on the bottom edge,
  // max on the top. GPU scope is GL y-up over the same box (y0..y0+ch), so the trace
  // must be y0 + ch * frac. A top-edge start (yBase + ...) put zero at the top and the
  // max a full chart height above the box: GPU charts read inverted and clipped.
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("y0 + ch * (Math.min(Math.max(v, 0), chartMax) / chartMax)");
  expect(gpu).not.toContain("yBase + ch *");
  const potato = readFileSync("web/viz/potato.ts", "utf8");
  expect(potato).toContain("yBase - ch * (Math.min(Math.max(v, 0), chartMax) / chartMax)");
});

test("the GPU scope lone-sample plate sits on its sample and draws at full brightness", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  // Scope points keep potato's canvas y-down; the ribbon already lands right at p.y, so the plate must too:
  // negating it would mirror the plate to the opposite edge of the chart.
  expect(gpu).toContain("m.position.set(p.x, p.y, 0)");
  expect(gpu).not.toContain("m.position.set(p.x, -p.y, 0)");
  expect(gpu).toContain("traceMaterial(s.color, true)");
  expect(gpu).toContain(`dot ? \`\${hex} dot\` : hex`);
  // Old samples are as bright as new ones, as in potato: the opacity is the ribbon's edge alone.
  expect(gpu).toMatch(/if \(dot\) m\.blending = NormalBlending;\n\s+else \{[^}]*m\.opacityNode = float\(1\)\.sub\(smoothstep\(0\.42, 0\.5, d\)\);/);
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
  const g = { machines: [{ id: "a", label: "a", detail: "", lamp: "idle" as const, backend: "b" }], selected: null, activity: null };
  for (const [w, h] of [[Number.NaN, 100], [100, Number.NaN], [Number.POSITIVE_INFINITY, 100], [100, Number.NEGATIVE_INFINITY]] as const) {
    const L = layout(g, w, h);
    for (const p of [...L.backends.values(), ...L.machines.values()]) {
      expect(Number.isFinite(p.x), `${w}x${h} x`).toBe(true);
      expect(Number.isFinite(p.y), `${w}x${h} y`).toBe(true);
    }
    expect(L.machines.size).toBe(1);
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

test("GPU additive ribbons and discs are single-pass: no back+front double draw", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu.match(/forceSinglePass: true/g)?.length).toBe(3);
});

test("GPU scope grid does not write depth the additive traces test against", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  // Grid lines and traces share z=0; a depth-writing grid punches trace gaps at crossings.
  expect(gpu).toContain("depthWrite: false });");
  expect(gpu).toContain("const gridMaterial = new LineBasicNodeMaterial({ color: new Color(COLORS.gridline), depthWrite: false });");
  expect(gpu).toContain("lines.renderOrder = -1;");
  expect(gpu).toContain("GPU device/context lost, using Canvas 2D");
});

test("both scope renderers draw one opaque gridline colour, the grid token premixed over night", () => {
  const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
  const night = rgb(COLORS.night);
  const mixed = rgb(COLORS.grid).map((c, i) => Math.round(c * GRID_ALPHA + (night[i] ?? 0) * (1 - GRID_ALPHA)));
  expect(rgb(COLORS.gridline)).toEqual(mixed);
  expect(readFileSync("web/viz/potato.ts", "utf8")).toContain("ctx.strokeStyle = COLORS.gridline;");
  for (const f of ["web/viz/gpu.ts", "web/viz/potato.ts"]) expect(readFileSync(f, "utf8")).not.toContain("GRID_ALPHA");
});

test("GPU topology loop routes every failure to the potato fallback, not only render()", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  const start = gpu.indexOf("r.setAnimationLoop");
  const loop = gpu.slice(start, gpu.indexOf("return {", start));
  expect(loop.indexOf("try {")).toBeLessThan(loop.indexOf("if (now - lastFrame < FRAME_MS) return;"));
  expect(loop).toContain("fireLost()");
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
  expect(readFileSync("web/insights.css", "utf8")).toMatch(/\.dashboard \.card h3 \{[^}]*text-transform: none/);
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
  // The only gradient is the topology dot grid.
  expect(readFileSync("web/branches.css", "utf8").match(/radial-gradient/g)).toHaveLength(1);
  expect(css).not.toMatch(/linear-gradient|radial-gradient|backdrop-filter|glass/i);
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
  // Every text size quotes the --step scale; no raw size sits between two steps.
  for (const raw of ["font-size: 0.75rem;", "font-size: 0.875rem;", "font-size: 1.625rem;"]) {
    expect(css).not.toContain(raw);
  }
  // Sign-in quotes the app's wordmark and focus geometry verbatim, not a second spelling:
  // the tab reads "sortie manager" like the app bar, and the amber ring sits 1px out like
  // every app stop (the old 2px offset and hyphenated title were off-token defaults).
  expect(login).toContain("<title>sortie manager sign-in</title>");
  expect(login).toContain("a:focus-visible, button:focus-visible { outline: 2px solid #f8c46a; outline-offset: 1px; }");
  expect(login).not.toContain("outline-offset: 2px");
  // WebKit scrollbars take the square cockpit plate (Firefox already thin via scrollbar-*):
  // the old UA rounded chrome was the one surface outside the pinned tokens.
  expect(css).toContain("::-webkit-scrollbar-thumb { background: var(--rule); }");
  expect(login).toContain("::-webkit-scrollbar-thumb { background: #929db5; }");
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
  // Canvas and inline captions quote the same scale: potato machine labels sit on
  // --step--1 (13px) and hubs on --step--2 (12px) in the text face like the GPU DOM labels, and dashboard captions name
  // the token instead of its raw rem spelling.
  const potato = readFileSync("web/viz/potato.ts", "utf8");
  // Both grow with the browser's text size, as the rem sizes of the DOM labels do.
  expect(potato).toContain("ctx.font = `${13 * L.text}px 'B612', system-ui, sans-serif`;");
  expect(potato.match(/ctx\.font = .\$\{\d+ \* L\.text\}px/g)).toHaveLength(2);
  // The dashboard's charts keep their words in the page, where they follow the text size of the browser.
  const insights = readFileSync("web/insights.ts", "utf8");
  expect(insights).not.toMatch(/font-size|fontSize|svg\("text"/);
  // The k0s diagram uses 13/11 for names and details.
  const pv = readFileSync("web/profile-views.ts", "utf8");
  expect(pv).toContain('"font-size": 11');
  expect(pv).toContain("size = 11");
  expect(pv).toContain("label(x, y - 3, name, color, 13)");
  // Terminal face is --step--1 (13px) like the potato labels; xterm takes a number.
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
  // The GPU chunk is ~259 KB gz for an upgrade of an already-painted map; a saveData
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

test("topology labels share one gap, hub size and grey hub names in both renderers", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  const potato = readFileSync("web/viz/potato.ts", "utf8");
  for (const src of [gpu, potato]) {
    expect(src).toContain("mp.x + LABEL_GAP_PX");
    expect(src).toContain("b.x - LABEL_GAP_PX");
    expect(src).not.toMatch(/\b(?:mp|b)\.x [+-] 16\b/);
  }
  const css = readFileSync("web/branches.css", "utf8");
  expect(css).toMatch(/\.topo-label \{[^}]*padding: 0\.0625rem 0;/);
  expect(css).toContain(".topo-label.hub { color: var(--dim); font-size: var(--step--2); }");
  expect(potato).toContain("ctx.font = `${12 * L.text}px 'B612', system-ui, sans-serif`;");
  expect(potato).not.toContain("fillStyle = COLORS.cyan");
});

test("topology links and hub squares read one set of widths in both renderers", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  const potato = readFileSync("web/viz/potato.ts", "utf8");
  for (const src of [gpu, potato]) {
    expect(src).toContain("sel ? LINK_PX.route : LINK_PX.link");
    expect(src).toContain("LINK_PX.dense");
    expect(src).toContain("COLORS.ruleFaint");
    expect(src).toContain("HUB_HALF_PX");
    expect(src).toContain("HUB_STROKE_PX");
  }
  // Additive links brighten where they overlap at the hub; only the scope trace adds.
  expect(gpu.match(/blending: AdditiveBlending/g)?.length).toBe(1);
  const mixed = (at: number): number => Math.round(0.6 * Number.parseInt(COLORS.rule.slice(at, at + 2), 16) + 0.4 * Number.parseInt(COLORS.night.slice(at, at + 2), 16));
  expect<string>(COLORS.ruleFaint).toBe(`#${[1, 3, 5].map((at) => mixed(at).toString(16).padStart(2, "0")).join("")}`);
  expect(readFileSync("web/branches.css", "utf8")).toContain(".branches button::before { background: CanvasText; }");
});

test("a lone sample's plate stays inside the plot and sits on its sample away from the edges, in both renderers", async () => {
  type Box = { x: number; y: number; half: number };
  const W = 300;
  const H = 200;
  const rects: Box[] = [];
  const fills: unknown[] = [];
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (t, k) => k === "rect" ? (x: number, y: number, w: number) => rects.push({ x: x + w / 2, y: y + w / 2, half: w / 2 }) : k === "fill" ? () => fills.push([t["fillStyle"], t["globalAlpha"]]) : t[String(k)] ?? (() => {}),
  });
  const node = () => ({
    style: { setProperty() {} }, setAttribute() {}, addEventListener() {}, removeEventListener() {}, remove() {}, append() {}, prepend() {},
    clientWidth: W, clientHeight: H, width: 0, height: 0, getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: W, height: H }),
  });
  const stubs: Record<string, unknown> = {
    document: { createElement: node, createElementNS: node },
    window: { devicePixelRatio: 1, matchMedia: () => ({ addEventListener() {}, removeEventListener() {} }) },
    ResizeObserver: class { observe() {} disconnect() {} },
  };
  const saved = Object.keys(stubs).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  for (const [k, value] of Object.entries(stubs)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  let scene: Object3D | null = null;
  const drawn = (): Mesh[] => defined(scene).children.filter((o): o is Mesh => (o as Mesh).isMesh);
  const spies = [
    spyOn(WebGPURenderer.prototype, "init").mockImplementation(async function (this: WebGPURenderer) { return this; }),
    spyOn(WebGPURenderer.prototype, "render").mockImplementation((s) => { scene = s; }),
    spyOn(WebGPURenderer.prototype, "dispose").mockImplementation(async () => {}),
  ];
  try {
    const host = node() as unknown as HTMLElement;
    let lost = false;
    const gpu = await createGpuScope(host, () => { lost = true; });
    const potato = new PotatoScope(host);
    const LEFT = 20;
    const TOP = 30;
    const HEAD = 24; // scopeHeaderInset with no header children
    const plates = (width: number, height: number, at: number, value: number): Box[] => {
      const row = {
        getBoundingClientRect: () => ({ left: LEFT, top: TOP, width, height, bottom: TOP + height, right: LEFT + width }),
        querySelectorAll: () => [], children: [], firstElementChild: null, lastElementChild: null,
      } as unknown as HTMLElement;
      const values: (number | null)[] = Array(30).fill(null);
      values[at] = value;
      const charts: Chart[] = [{ key: "cpu", max: 100, series: [{ label: "busy", color: COLORS.trace, values }] }];
      rects.length = 0;
      fills.length = 0;
      potato.render(charts, [row]);
      gpu.render(charts, [row]);
      expect(lost).toBe(false);
      const meshes = drawn();
      expect(rects.length).toBe(1);
      expect(meshes.length).toBe(1);
      const m = defined(meshes[0]);
      // Solid series colour over the whole square: no falloff, no fade, no additive brightening.
      expect(fills).toEqual([[COLORS.trace, 1]]);
      const paint = m.material as MeshBasicNodeMaterial;
      expect(paint.opacityNode).toBeNull();
      expect(paint.opacity).toBe(1);
      expect(paint.blending).toBe(NormalBlending);
      m.geometry.computeBoundingBox();
      const box = defined(m.geometry.boundingBox);
      expect(box.max.y).toBe(box.max.x);
      return [defined(rects[0]), { x: m.position.x, y: H - m.position.y, half: box.max.x }];
    };
    const x0 = LEFT + 1;
    const top = TOP + HEAD;
    const cw = 198;
    const ch = 58;
    for (const [value, y] of [[0, top + ch - 4.5], [50, top + ch / 2], [100, top + 4.5]] as const) {
      for (const p of plates(cw + 2, ch + HEAD + 2, 29, value)) {
        expect(p.half).toBe(2.5);
        expect(p.x).toBeCloseTo(x0 + cw - 4.5, 9);
        expect(p.y).toBeCloseTo(y, 9);
      }
    }
    for (const p of plates(cw + 2, ch + HEAD + 2, 15, 40)) {
      expect(p.x).toBeCloseTo(x0 + cw * defined(warpRow(30)[15]), 9);
      expect(p.y).toBeCloseTo(top + ch * 0.6, 9);
    }
    // Zero at the newest sample: the plate's outer corner stays inside the frame's bottom right curve,
    // an 8px radius less its 1px border.
    for (const p of plates(cw + 2, ch + HEAD + 2, 29, 0)) {
      const curveX = LEFT + cw + 2 - 8;
      const curveY = TOP + ch + HEAD + 2 - 8;
      expect(Math.hypot(p.x + p.half - curveX, p.y + p.half - curveY)).toBeLessThan(7);
    }
    // A plot smaller than the plate and its clearance centres it.
    for (const p of plates(8 + 2, 6 + HEAD + 2, 29, 0)) {
      expect(p.x).toBeCloseTo(x0 + 4, 9);
      expect(p.y).toBeCloseTo(top + 3, 9);
    }
    for (const p of plates(3 + 2, 2 + HEAD + 2, 29, 100)) {
      expect(p.x).toBeCloseTo(x0 + 1.5, 9);
      expect(p.y).toBeCloseTo(top + 1, 9);
    }
    // Ribbons keep the falloff and the additive blend.
    gpu.render([{ key: "cpu", max: 100, series: [{ label: "busy", color: COLORS.trace, values: [10, 20] }] }], [{ getBoundingClientRect: () => ({ left: LEFT, top: TOP, width: cw + 2, height: ch + HEAD + 2 }), children: [] } as unknown as HTMLElement]);
    const ribbon = defined(drawn()[0]).material as MeshBasicNodeMaterial;
    expect(ribbon.opacityNode).not.toBeNull();
    expect(ribbon.blending).toBe(AdditiveBlending);
    potato.dispose();
    await gpu.dispose();
  } finally {
    for (const s of spies) s.mockRestore();
    for (const [k, d] of saved) if (d) Object.defineProperty(globalThis, k, d); else Reflect.deleteProperty(globalThis, k);
  }
});

/** Runs `body` against a stubbed DOM whose every element is `node()`, then restores the globals. */
async function withDom(ctx: unknown, body: (host: HTMLElement) => void | Promise<void>): Promise<void> {
  class Element {}
  const node = (): object => Object.assign(new Element(), {
    style: { setProperty() {} }, setAttribute() {}, addEventListener() {}, removeEventListener() {}, remove() {}, append() {}, appendChild() {}, prepend() {}, replaceChildren() {},
    parentNode: null, ownerDocument: { defaultView: { Element } }, clientWidth: 900, clientHeight: 170, width: 0, height: 0, getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 900, height: 170 }), matches: () => false, contains: () => false,
  });
  const stubs: Record<string, unknown> = {
    document: { createElement: node, createElementNS: node, activeElement: null },
    window: { devicePixelRatio: 1 },
    ResizeObserver: class { observe() {} disconnect() {} },
  };
  const saved = Object.keys(stubs).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  for (const [k, value] of Object.entries(stubs)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  try {
    await body(node() as HTMLElement);
  } finally {
    for (const [k, d] of saved) if (d) Object.defineProperty(globalThis, k, d); else Reflect.deleteProperty(globalThis, k);
  }
}

const LAMPS: Lamp[] = ["failed", "caution", "running", "idle"];
/** 120 machines on one hub: too many for labelled rows, so `layout` packs them into rows of squares. */
const packed = (selected: string | null): Graph => ({
  machines: Array.from({ length: 120 }, (_, i) => ({ id: `m${i}`, label: `m${i}`, detail: "", lamp: defined(LAMPS[i % 4]), backend: "grok" })), selected, activity: null,
});

test("the GPU map presents a rebuild at once and redraws on ticks only while a route pulses", async () => {
  let frames = 0;
  let lost = false;
  let tick: (now: number) => void = () => {};
  const spies = [
    spyOn(WebGPURenderer.prototype, "init").mockImplementation(async function (this: WebGPURenderer) { return this; }),
    spyOn(WebGPURenderer.prototype, "render").mockImplementation(() => { frames++; }),
    spyOn(WebGPURenderer.prototype, "setAnimationLoop").mockImplementation(async (cb) => { if (cb) tick = cb as typeof tick; }),
    spyOn(WebGPURenderer.prototype, "dispose").mockImplementation(async () => {}),
  ];
  try {
    await withDom(null, async (host) => {
      const topo = await createGpuTopology(host, () => { lost = true; });
      let now = 0;
      const ticks = () => { const before = frames; for (let i = 0; i < 5; i++) tick(now += 40); return frames - before; };
      // Sizing the canvas clears it: each rebuild must present before it returns, not on a later tick.
      topo.render(packed(null));
      expect(frames).toBe(1);
      expect(ticks()).toBe(0); // no route, so no motion to draw
      topo.onFocus?.("m3");
      expect(frames).toBe(2);
      expect(ticks()).toBe(0);
      topo.render(packed("m50"));
      expect(frames).toBe(3);
      expect(ticks()).toBe(5);
      const before = frames;
      for (let i = 1; i <= 60; i++) tick(now + Math.round(i * 10_000 / 60) / 10); // a second of a 60 Hz screen, 16.6 or 16.7 ms apart
      now += 1000;
      expect(frames - before).toBe(30);
      topo.render(packed("not listed")); // selected, but filtered out of the map
      expect(ticks()).toBe(0);
      expect(lost).toBe(false);
      await topo.dispose();
    });
  } finally {
    for (const s of spies) s.mockRestore();
  }
});

type Label = { textContent?: string; className?: string; dir?: string; style: Record<string, unknown> };
/** Both maps on one stubbed host. `made` lists the elements created so far, `scene` is the GPU map's last frame. */
async function withMaps(ctx: unknown, body: (gpu: TopologyView, plain: TopologyView, made: Label[], scene: () => Object3D, host: HTMLElement) => void | Promise<void>): Promise<void> {
  const made: Label[] = [];
  let scene: Object3D | null = null;
  const spies = [
    spyOn(WebGPURenderer.prototype, "init").mockImplementation(async function (this: WebGPURenderer) { return this; }),
    spyOn(WebGPURenderer.prototype, "render").mockImplementation((s) => { scene = s; }),
    spyOn(WebGPURenderer.prototype, "setAnimationLoop").mockImplementation(async () => {}),
    spyOn(WebGPURenderer.prototype, "dispose").mockImplementation(async () => {}),
  ];
  try {
    await withDom(ctx, async (host) => {
      const create = document.createElement.bind(document);
      Object.assign(document, { createElement: (tag: string) => { const e = create(tag); made.push(e as unknown as Label); return e; } });
      let lost = false;
      const gpu = await createGpuTopology(host, () => { lost = true; });
      const plain = new PotatoTopology(host);
      await body(gpu, plain, made, () => defined(scene), host);
      expect(lost).toBe(false);
      plain.dispose();
      await gpu.dispose();
    });
  } finally {
    for (const s of spies) s.mockRestore();
  }
}
/** 120 machines on `count` SSH hosts. */
const onHosts = (count: number): Graph => ({ ...packed(null), machines: packed(null).machines.map((m, i) => ({ ...m, backend: `ssh host-${i % count}` })) });

test("every renderer keeps the cockpit palette around its canvas in forced colors", async () => {
  // A canvas keeps its own colors there. The plate behind it turned white under a light contrast theme, with near-white names on it.
  await withMaps(null, async (_, __, ___, ____, host) => {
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

test("the GPU map keeps a figure whole after a right-to-left name", async () => {
  await withMaps(null, (gpu, _, made) => {
    gpu.render({ machines: [{ id: "a", label: "\u05e9\u05dc\u05d5\u05dd", detail: "13 tok/s", lamp: "running", backend: "grok" }], selected: null, activity: null });
    // Without a direction of its own the figure read "13 <name> tok/s".
    expect(made.filter((e) => e.className === "detail").map((e) => [e.textContent, e.dir])).toEqual([["13 tok/s", "ltr"]]);
  });
});

test("the GPU map draws overlapping hub squares one over the other, like the plain map", async () => {
  await withMaps(null, (gpu, _, __, scene) => {
    gpu.render(onHosts(9)); // 9 hosts on a 170px map: closer together than a square is tall
    const plates = scene().children.filter((o) => o.scale.x > 8 && o.scale.x < 10); // an outline and a fill per hub
    const heights = plates.map((o) => o.position.z);
    expect(heights).toHaveLength(18);
    expect(new Set(heights).size).toBe(18); // one height for all of them merged the squares into one tall box
    expect(heights).toEqual(heights.toSorted((a, b) => a - b));
    expect(Math.max(...heights)).toBeLessThan(10); // in front of the camera's near plane
  });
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

test("both maps end a hub's caption inside its own stack", async () => {
  const captions: [string, number][] = [];
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (t, k) => k === "measureText" ? () => ({ width: 0 }) : k === "fillText" ? (text: string, _x: number, _y: number, room: number) => captions.push([text, room]) : t[String(k)] ?? (() => {}),
  });
  await withMaps(ctx, (gpu, plain, made) => {
    gpu.render(onHosts(45)); // three stacks on a 900px map
    plain.render(onHosts(45));
    const hubs = made.filter((e) => e.className === "topo-label hub").map((e) => [e.textContent, parseFloat(String(e.style["maxWidth"]))]);
    expect(hubs).toHaveLength(45);
    expect(hubs).toEqual(captions);
    for (const [, room] of captions) expect(room).toBeLessThan(170);
  });
});

test("the GPU trace runs straight and at full width between samples, spikes included", async () => {
  await withMaps(null, async (_, __, ___, scene, host) => {
    const gpu = await createGpuScope(host, () => { throw new Error("lost"); });
    const values = [20, 20, 90, 20, 45, 20, 20, 60, 20];
    const row = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 202, height: 86 }), children: [] } as unknown as HTMLElement;
    gpu.render([{ key: "cpu", max: 100, series: [{ label: "busy", color: COLORS.trace, values }] }], [row]);
    const at = defined(scene().children.find((o): o is Mesh => (o as Mesh).isMesh)).geometry.getAttribute("position");
    const edge = (i: number) => ({ x: at.getX(i), y: at.getY(i) });
    const mid = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    for (let i = 0; i + 1 < values.length; i++) {
      const [up, down, nextUp, nextDown] = [edge(2 * i), edge(2 * i + 1), edge(2 * i + 2), edge(2 * i + 3)];
      const [from, to] = [mid(up, down), mid(nextUp, nextDown)];
      const length = Math.hypot(to.x - from.x, to.y - from.y);
      const off = (p: Point): number => ((p.x - from.x) * (to.y - from.y) - (p.y - from.y) * (to.x - from.x)) / length;
      // The two triangles share the edge down..nextUp, and the line's centre crosses it halfway.
      expect(off(mid(down, nextUp))).toBeCloseTo(0, 3);
      for (const p of [up, down, nextUp, nextDown]) expect(Math.abs(off(p))).toBeCloseTo(2.5, 3);
    }
    await gpu.dispose();
  });
});

test("the GPU map and charts free what a new frame replaces, once that frame is drawn", async () => {
  await withMaps(null, async (gpu, _, __, ___, host) => {
    const scope = await createGpuScope(host, () => { throw new Error("lost"); });
    let scene = null as Object3D | null;
    const log: string[] = [];
    spyOn(WebGPURenderer.prototype, "render").mockImplementation((s) => { scene = s; log.push("drawn"); });
    const row = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 202, height: 86 }), children: [] } as unknown as HTMLElement;
    const views: ((n: number) => void)[] = [
      (n) => gpu.render(packed(`m${n}`)),
      (n) => scope.render([{ key: "cpu", max: 100, series: [{ label: "busy", color: COLORS.trace, values: [n, null, n, 20] }] }], [row]),
    ];
    for (const draw of views) {
      draw(1);
      const old = defined(scene).children.filter((o) => "geometry" in o);
      log.length = 0;
      for (const o of old) o.addEventListener("dispose", () => { log.push("freed"); });
      draw(2);
      // three.js keeps a render object per mesh until the mesh or its material is disposed, and the
      // materials live as long as the view. Freed before the frame, the shared shaders would go too.
      expect(log).toEqual(["drawn", ...old.map(() => "freed")]);
    }
    await scope.dispose();
  });
});

test("the plain map draws a packed fleet's connectors and outlines under its state squares", async () => {
  const drawn: string[] = [];
  let shape = "";
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (t, k) => k === "rect" ? () => { shape = "plate"; } : k === "bezierCurveTo" ? () => { shape = "wire"; }
      : k === "fill" || k === "stroke" ? () => { drawn.push(`${k} ${shape} ${t[`${k}Style`]}`); }
      : k === "measureText" ? () => ({ width: 0 }) : t[String(k)] ?? (() => {}),
  });
  await withDom(ctx, (host) => {
    const topo = new PotatoTopology(host);
    topo.render(packed("m50"));
    drawn.length = 0;
    topo.onFocus("m50");
    const squares = new Set(Object.values(LAMP_COLOR).map((c) => `fill plate ${c}`));
    const first = drawn.findIndex((d) => squares.has(d));
    expect(drawn.filter((d) => squares.has(d))).toHaveLength(120);
    const under = [`stroke wire ${COLORS.route}`, `stroke plate ${COLORS.amber}`, `stroke plate ${COLORS.route}`].map((d) => drawn.lastIndexOf(d));
    expect(under).toEqual(under.toSorted((a, b) => a - b)); // route, then keyboard outline, then selected outline
    expect(under[0]).toBeGreaterThanOrEqual(0);
    expect(under.at(-1)).toBeLessThan(first);
    expect(drawn.lastIndexOf(`stroke wire ${COLORS.ruleFaint}`)).toBeLessThan(first);
    topo.dispose();
  });
});

test("the plain map and charts start on an opaque plate in the panel color", async () => {
  // Print drops the panel color behind the canvas: near-white names and traces stood on white paper.
  const drawn: unknown[][] = [];
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (t, k) => ["fillRect", "clearRect", "fill", "stroke", "fillText"].includes(String(k)) ? (...a: unknown[]) => { drawn.push([k, t["fillStyle"], ...a]); }
      : k === "measureText" ? () => ({ width: 0 }) : t[String(k)] ?? (() => {}),
  });
  await withDom(ctx, (host) => {
    const topo = new PotatoTopology(host);
    const scope = new PotatoScope(host);
    for (const draw of [() => topo.render(packed(null)), () => scope.render([], [])]) {
      drawn.length = 0;
      draw();
      expect(drawn[0]).toEqual(["fillRect", COLORS.night, 0, 0, host.clientWidth, host.clientHeight]);
      expect(drawn.some(([op]) => op === "clearRect")).toBe(false);
    }
    topo.dispose();
    scope.dispose();
  });
});

test("the plain map keeps the selected outline whole beside a machine picked out by keyboard", async () => {
  const drawn: string[] = [];
  let shape = "";
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (t, k) => k === "rect" ? () => { shape = "plate"; } : k === "bezierCurveTo" ? () => { shape = "wire"; }
      : k === "stroke" ? () => { drawn.push(`${shape} ${t["strokeStyle"]}`); }
      : k === "measureText" ? () => ({ width: 0 }) : t[String(k)] ?? (() => {}),
  });
  await withDom(ctx, (host) => {
    const topo = new PotatoTopology(host);
    // Packed neighbours' outlines overlap, in one row and from one hub's last row to the next hub's
    // first. The keyboard outline is filled, so drawn second it would cut into the selected one.
    const g = packed("m50");
    const hubs = { ...g, machines: g.machines.map((m, i) => ({ ...m, backend: i > 50 ? "ssh" : "grok" })) };
    for (const graph of [g, hubs]) {
      topo.render(graph);
      drawn.length = 0;
      topo.onFocus("m51");
      const focus = drawn.indexOf(`plate ${COLORS.amber}`);
      expect(focus).toBeGreaterThanOrEqual(0);
      expect(drawn.indexOf(`plate ${COLORS.route}`)).toBeGreaterThan(focus);
      topo.onFocus(null);
    }
    topo.dispose();
  });
});

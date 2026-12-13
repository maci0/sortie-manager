import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SERIES } from "../web/series.ts";
import { advancePhase, canvasScale, chartScale, COLORS, LAMP_COLOR, layout } from "../web/viz/model.ts";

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
  expect(history).toContain('import { COLORS, canvasScale, watchScale } from "./viz/model.ts";');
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
  expect(calls.length).toBe(4); // link edge, pulse head/tail, trace edge; a fifth must be checked here too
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
  expect(css).toContain(`.lamp.idle { background: var(--idle); }`);
  expect(css).toContain(`.stack .idle { background: var(--idle); }`);
  expect(css).not.toContain(`background: ${COLORS.idle};`);
  expect(css).not.toMatch(/#fff\b/);
  expect(COLORS.trace).toBe(COLORS.cyan);
  expect(COLORS.trace2).toBe(COLORS.text);
  // trace3 is the midpoint of the trace-to-trace2 ramp (cyan #80cdff to text #e8ece7),
  // so a third categorical series stays on the ramp instead of borrowing route orange.
  expect(COLORS.trace3).toBe("#b4ddf3");
  expect(vars.get("--selection")).toBe(COLORS.selection.toLowerCase());
  expect(vars.get("--grid")).toBe(COLORS.grid.toLowerCase());
  // Sign-in quotes the --hair token itself, never an orphan border hex beside the palette.
  const login = readFileSync("src/loginpage.ts", "utf8");
  expect(login).toContain(`border: 1px solid ${vars.get("--hair")}`);
  expect(login).not.toContain("#62766a");
});

test("cockpit corners stay square: meters take no radius, cards stay flat on the panel", () => {
  const css = readFileSync("web/style.css", "utf8");
  expect(css).not.toContain("border-radius: 0.1875rem");
  // Instrument corners are square everywhere: no radius token, no rounded lamp,
  // and the wordmark stays on the --step scale instead of tracking-tight.
  expect(css).not.toMatch(/--radius|border-radius:\s*(?!0[; }])/);
  expect(css).not.toContain("border-radius: 50%");
  expect(css).toContain("border: 1px solid var(--hair);");
  expect(css).toContain(".mark { display: flex; align-items: center; gap: 0.3rem; font-size: var(--step-1); letter-spacing: 0.01em; }");
  expect(css).not.toMatch(/letter-spacing:\s*-/);
  expect(css).not.toContain("font-size: 1.375rem;");
  expect(css).not.toContain("font-size: 1rem;");
  expect(css).toContain("padding: 0.5rem 0.75rem; background: transparent; min-width: 0;");
  expect(css).toContain("border-left: 0.25rem solid var(--route);");
  expect(css).toContain("border-left: 2px solid var(--rule);");
  // Canvas plates are square too: no ctx.arc dot, no CircleGeometry disc, no round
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
  expect(insights).toContain('svg("rect", { x: 587, y: 3, width: 10, height: 10');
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
  // Both scope and link ribbons share the one hard edge; the old exp(-14 d^2) link profile was a glow.
  expect(gpu.match(/float\(1\)\.sub\(smoothstep\(0\.42, 0\.5, d\)\)/g)?.length).toBe(2);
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
  expect(gpu.indexOf("if (!graph || !size) return;")).toBeLessThan(gpu.indexOf("clear();", gpu.indexOf("function rebuild()")));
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
  expect(potato).toContain("plate(ctx, x0 + cw * defined(xs[j])");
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
  // A plate's centre uv.x is 0.5, which the ribbon material reads as half-age: the dot variant pins age to newest.
  expect(gpu).toContain("traceMaterial(s.color, true)");
  expect(gpu).toContain(`dot ? \`\${hex} dot\` : hex`);
  expect(gpu).toContain("const age = dot ? float(1) : uv().x;");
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
    for (const p of [L.local, ...L.backends.values(), ...L.machines.values()]) {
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
  expect(gpu).toContain("const gridMaterial = new LineBasicNodeMaterial({ color: new Color(COLORS.grid), depthWrite: false });");
  expect(gpu).toContain("GPU device/context lost, using Canvas 2D");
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
  expect(app.indexOf("mountPotato(topoHost, scopeHost)")).toBeLessThan(probe);
  expect(probe).toBeLessThan(gpuImport);
  expect(app).toContain("if (!gpuCapable) return;");
});

test("terminal WebGL context loss is logged, not a silent freeze", () => {
  const term = readFileSync("web/term.ts", "utf8");
  expect(term).toContain("terminal WebGL context lost, using the DOM renderer");
  expect(term).toContain("webgl.dispose()");
});

test("one palette carries every view: login, dashboard series and history quote the cockpit tokens, no second palette or gradient fill", () => {
  const login = readFileSync("src/loginpage.ts", "utf8");
  const insights = readFileSync("web/insights.ts", "utf8");
  const history = readFileSync("web/history.ts", "utf8");
  const series = readFileSync("web/series.ts", "utf8");
  const css = readFileSync("web/style.css", "utf8");
  // Login carries the app tokens verbatim (night plate, panel, hair rule, signal-orange route, selection).
  for (const hex of [COLORS.night, COLORS.panel, COLORS.hair, COLORS.raised, COLORS.route, COLORS.selection, COLORS.text, COLORS.dim]) {
    expect(login.toLowerCase()).toContain(hex.toLowerCase());
  }
  expect(login).toContain("border: 1px solid #7d9084");
  expect(login).not.toContain("#62766a");
  expect(login).not.toMatch(/#e26ad4|#12203a|#3a1f4a|#d7e2f0|#8fa4bf|#141e2c|#2c394b/i);
  expect(css).toContain("--route-hover: #ffa14d;");
  expect(css).toContain("background: var(--route-hover)");
  // Categorical series are derived from COLORS in one lazy-only module; no orphan hex palettes ship.
  expect(series).toContain("COLORS.trace");
  // Route orange is reserved to the selected machine and the primary key: a categorical
  // series (history session, profile-mix slice) painted with it would read as selected.
  expect(series).not.toContain("COLORS.route");
  expect(SERIES).not.toContain(COLORS.route);
  expect(SERIES.slice(0, 3)).toEqual([COLORS.trace, COLORS.trace3, COLORS.trace2]);
  expect(insights).not.toMatch(/#[0-9a-fA-F]{6}/);
  expect(history).not.toMatch(/#[0-9a-fA-F]{6}/);
  expect(insights).not.toContain("linearGradient");
  expect(insights).not.toContain("starts-fill");
  // B612 is the primary UI face; system-ui is only the pre-webfont fallback.
  expect(css).toContain('--ui: "B612", system-ui, sans-serif;');
});

test("one night plate carries every surface: dialog scrim is night at 78%, dashboard headings keep the placard style, primary carries no ornament", () => {
  const css = readFileSync("web/style.css", "utf8");
  const html = readFileSync("web/index.html", "utf8");
  expect(css).toContain("dialog::backdrop { background: rgba(12, 16, 13, 0.78); }");
  expect(css).not.toContain("rgba(4, 9, 18");
  expect(css).not.toContain(".dashboard .card h3 { font-size");
  expect(html).not.toContain("\uFF0B");
  expect(html).toContain('id="open-launch">Launch</button>');
});

test("the route accent is chosen, not the generated lavender default", () => {
  const css = readFileSync("web/style.css", "utf8");
  const html = readFileSync("web/index.html", "utf8");
  // Signal orange (cockpit annunciator) replaces the interchangeable indigo/lavender
  // primary used by generated dashboards; the token name says what it paints.
  expect(css).toContain("--route: #ff8a3d;");
  expect(css).toContain("--route-hover: #ffa14d;");
  expect(css).not.toMatch(/--magenta|#b8a6ff|#c9bcff/i);
  expect(COLORS.route).toBe("#ff8a3d");
  expect(html).toContain("%23ff8a3d");
  expect(html).not.toContain("b8a6ff");
  // Gradient, glass and stock shadow stay out with the swap.
  expect(css).not.toMatch(/linear-gradient|radial-gradient|backdrop-filter|glass/i);
});

test("the cockpit identity is pinned, not emergent: type scale, square corners, one palette in every carrier", () => {
  const css = readFileSync("web/style.css", "utf8");
  const html = readFileSync("web/index.html", "utf8");
  const login = readFileSync("src/loginpage.ts", "utf8");
  const term = readFileSync("web/term.ts", "utf8");
  // Deliberate type scale (B612 placard labels over a mono numeric step), not framework defaults.
  expect(css).toContain("--step--2: 0.6875rem;");
  expect(css).toContain("--step--1: 0.8125rem;");
  expect(css).toContain("--step-0: 0.9375rem;");
  expect(css).toContain("--step-1: 1.125rem;");
  expect(css).toContain("--step-2: 1.75rem;");
  expect(css).toContain('--num: "B612 Mono", ui-monospace, monospace;');
  // The modal dim is the night plate itself, never an off-palette navy wash.
  expect(css).toContain("dialog::backdrop { background: rgba(12, 16, 13, 0.78); }");
  expect(css).not.toContain("rgba(4, 9, 18");
  // Dialogs take the hair perimeter every plate takes; route rides the left
  // rail only (lead KPI, sign-in plate), never a full orange perimeter that
  // would read as the selected route. Sign-in names the same flat plate.
  expect(css).toContain("border: 1px solid var(--hair); border-left: 0.25rem solid var(--route);");
  expect(login).not.toContain("glass-cockpit");
  // Every carrier quotes the same tokens: favicon, sign-in plate, terminal theme.
  expect(html).toContain('content="#0c100d"');
  expect(login).toContain('content="#0c100d"');
  expect(term).toContain("background: COLORS.night");
  expect(term).toContain("cursor: COLORS.route");
  // Sign-in carries the wordmark favicon too, not the browser default: one mark everywhere.
  expect(login).toContain("%23ff8a3d");
  // The sign-in heading draws the same route glyph as the app bar, not the wordmark alone.
  expect(login).toContain('viewBox="0 0 30 30" fill="currentColor"><path d="M2 14 28 3 17 29l-3-11 8-9-10 8z"/></svg>sortie <span>manager</span>');
  expect(login).toContain("h1 svg { flex: none; color: #ff8a3d; margin-right: 0.25rem; }");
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
  expect(css).toContain("font: 700 var(--step-2)/1.2 var(--num);");
  expect(css).toContain("font: 700 0.8125rem/1 var(--ui);");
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
  expect(login).toContain("::-webkit-scrollbar-thumb { background: #8fa294; }");
  // Native disclosure and progress take the cockpit paint, not UA chrome.
  expect(css).toContain('summary::marker { content: "▸ "; color: var(--dim); }');
  expect(css).toContain("progress, .bar-meter, .core { border: 1px solid CanvasText; }");
  // Checkboxes and radios take the square plate everywhere, not UA accent chrome:
  // fleet ticks, dialog toggles and the render-mode radios read as one cockpit.
  expect(css).toContain("appearance: none; -webkit-appearance: none;");
  expect(css).toContain('input[type="checkbox"]:checked::before { content: "✓"; background: var(--route); }');
  expect(css).not.toContain("accent-color");
  expect(css).not.toContain("@media (forced-colors: none)");
  // The wordmark names its work in the placard voice, not a bare logo that
  // could front any dashboard: the bar subtitle is this cockpit's own line.
  expect(html).toContain('<span class="mark-sub">browser cockpit for a sortie fleet</span>');
  expect(css).toContain(".mark-sub { font-size: var(--step--2);");
  expect(css).toContain(".mark-name span { color: var(--dim); font-weight: 400; }");
  expect(css).not.toContain(".mark span { color: var(--dim); font-weight: 400; }");
  // Inline SVG stays square too: the k0s reference diagram nodes and the trend
  // bars in profile-views carry no rounded corner, like every CSS corner.
  expect(readFileSync("web/profile-views.ts", "utf8")).not.toMatch(/\brx:/);
  expect(css).toContain(".js-progress-skin::-webkit-progress-value { background: var(--route); }");
  expect(html).toContain('id="bulk-progress" class="js-progress-skin"');
  // Selects drop the UA rounded chevron for a square dim triangle quoting --dim (%23a8b3a6);
  // the fleet search clear is a square dim x (clip-path), not the rounded native button.
  expect(css).toContain("%23a8b3a6");
  expect(css).toContain('input[type="search"]::-webkit-search-cancel-button {');
  expect(css).toContain("clip-path: polygon(20% 0, 50% 30%, 80% 0");
  // Canvas and inline captions quote the same scale: potato labels sit on --step--1
  // (13px) in the pinned mono like the GPU DOM labels, and dashboard captions name
  // the token instead of its raw rem spelling.
  const potato = readFileSync("web/viz/potato.ts", "utf8");
  expect(potato).toContain('ctx.font = "13px \'B612 Mono\', monospace";');
  expect(potato).not.toContain('"12px');
  const insights = readFileSync("web/insights.ts", "utf8");
  expect(insights).toContain('label.style.fontSize = "var(--step--1)";');
  expect(insights).not.toContain('"0.8125rem"');
  // SVG plate text quotes the same scale in viewBox px: the profile-mix ring count sits at
  // --step-2 (1.75rem = 28px) and its unit at --step--2 (0.6875rem = 11px), the trend caption
  // at --step--2, and the k0s diagram names at --step--1 (13px) over 11px details. The old
  // 26/10px ring sizes were off-scale defaults no step names.
  expect(insights).toContain('"font-size": 28');
  expect(insights).toContain('"font-size": 11');
  expect(insights).not.toContain('"font-size": 26');
  expect(insights).not.toContain('"font-size": 10');
  const pv = readFileSync("web/profile-views.ts", "utf8");
  expect(pv).toContain('"font-size": 11');
  expect(pv).toContain("size = 11");
  expect(pv).toContain("label(x, y - 3, name, color, 13)");
  // Terminal face is --step--1 (13px) like the potato labels; xterm takes a number.
  expect(term).toContain("fontSize: 13");
  expect(term).toContain("--step--1 (0.8125rem)");
});

test("head and confirm copy name this cockpit, not a template: og plate quotes the tokens, OK never ships", () => {
  const html = readFileSync("web/index.html", "utf8");
  const app = readFileSync("web/app.ts", "utf8");
  // Shares carry the night plate and the route glyph themselves (no auto-generated
  // og-image service, no stock preview): the data-URI plate is the favicon mark on
  // --night, so a shared link reads as this cockpit with the logo removed too.
  expect(html).toContain('property="og:image" content="data:image/svg+xml,');
  expect(html).toContain("%230c100d");
  expect(html).toContain("%23ff8a3d");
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
  expect(app).toContain('ok.textContent = okLabel || "Confirm";');
  // An empty profile card reads as an instrument placard, not a shrug.
  expect(app).toContain('lines.join("\\n") || "(no output)"');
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
  expect(app).toContain('connection?.saveData || connection?.effectiveType === "2g" || connection?.effectiveType === "3g") return;');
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
  const css = readFileSync("web/style.css", "utf8");
  expect(css).toMatch(/\.scope-row\s*\{[^}]*background: transparent;/);
});

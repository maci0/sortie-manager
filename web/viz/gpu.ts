import { defined } from "../../defined.ts";
/**
 * The three.js `WebGPURenderer` falls back from WebGPU to WebGL2 automatically.
 * TSL materials compile for both. If neither initializes, the caller selects
 * the potato renderers.
 */
import {
  AdditiveBlending,
  BufferGeometry,
  Color,
  DoubleSide,
  Float32BufferAttribute,
  LineBasicNodeMaterial,
  LineSegments,
  Mesh,
  MeshBasicNodeMaterial,
  NoToneMapping,
  NormalBlending,
  OrthographicCamera,
  PlaneGeometry,
  SRGBColorSpace,
  Scene,
  Vector2,
  WebGPURenderer,
  type Material,
  type Object3D,
} from "three/webgpu";
import { abs, color, float, fract, mix, pow, smoothstep, uniform, uv } from "three/tsl";
import { CSS2DObject, CSS2DRenderer } from "three/addons/renderers/CSS2DRenderer.js";
import { advancePhase, link } from "./flow.ts";
import { COLORS, HUB_HALF_PX, HUB_STROKE_PX, LABEL_GAP_PX, LAMP_COLOR, LINK_PX, canvasScale, chartScale, dotRadius, routeCaption, layout, pickMachine, scopeHeaderInset, warpRow, watchScale, type Chart, type Graph, type Layout, type Point, type ScopeView, type TopologyView } from "./model.ts";

// The trace's hard edge falls at 46% of the ribbon, so 5 draws a line about 2px wide.
const TRACE_WIDTH_PX = 5;
/** Longest corner of a ribbon, in half widths; a sharper spike narrows instead of growing a tip. */
const MITER_LIMIT = 4;
/** Gap between a lone-sample plate and the plot edges, so the frame's rounded corner does not cut the plate. */
const SAMPLE_CLEAR_PX = 2;
/** Centre of a lone-sample plate, moved only as far as keeps it SAMPLE_CLEAR_PX inside lo..hi; a span too small for it centres it. */
function insidePlot(centre: number, lo: number, hi: number): number {
  const inset = Math.min(TRACE_WIDTH_PX / 2 + SAMPLE_CLEAR_PX, (hi - lo) / 2);
  return Math.min(Math.max(centre, lo + inset), hi - inset);
}
/** Ribbon room beyond the stroke on each side, for the antialiased edge. */
const LINK_MARGIN_PX = 1;
const LINK_STEPS = 48;
/** Traffic pulses visible on the selected link at a time. */
const PULSES_PER_LINK = 3;
/** Selected-route pulse speed baseline and full-traffic span, in link lengths per second. */
const IDLE_FLOW = 0.12;
const BUSY_FLOW = 1.2;
/** The topology animates at this rate: pulses read the same, and the page keeps frames for scrolling. */
const FRAME_MS = 1000 / 30;
/**
 * Return CSS pixels or null to retain the last picture for zero (@4) or non-finite sizes
 * (@3). Live clientWidth/clientHeight are finite, but guard projected floats before setSize,
 * camera and buffer geometry. !NaN is true while NaN <= 0 is false, so a range check alone
 * can corrupt the frame.
 */
function hostSize(host: HTMLElement): { w: number; h: number } | null {
  const w = host.clientWidth;
  const h = host.clientHeight;
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? { w, h } : null;
}

/**
 * One MediaQueryList for the animation loop's lifetime: matchMedia() allocates a fresh list
 * per call, and the loop called it every frame at 30 fps. `.matches` stays live, so a
 * preference change is seen next frame.
 */
const reducedMotionQuery: MediaQueryList | null = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
const reducedMotion = () => reducedMotionQuery?.matches ?? false;
/**
 * Pulses auto-start and loop past 5 s with no stop: WCAG 2.2.2 requires a way to pause
 * motion that is not essential, started alongside other content. Pausing on hover or
 * host focus (the topology host is the keyboard stop) gives that way without a control.
 */
function pulsesPaused(host: HTMLElement): boolean {
  return host.matches(":hover") || host.contains(document.activeElement);
}
const flowUniform = (v: number) => uniform(v);
type Flow = ReturnType<typeof flowUniform>;

async function makeRenderer(canvasHost: HTMLElement, onLost: () => void, partial: { dispose: (() => Promise<void>) | null } | null = null): Promise<{ r: WebGPURenderer; name: string; dispose: () => Promise<void>; fireLost: () => void }> {
  // Alpha stays off: the hosts are opaque panels, and an alpha:true canvas composites premultiplied by
  // default, which would double-blend an AdditiveBlending frame whose alpha channel is never written.
  const r = new WebGPURenderer({ antialias: true, alpha: false });
  await r.init();
  // Stored bytes end to end: sRGB hex decodes to linear working space in Color, the canvas encodes back.
  r.outputColorSpace = SRGBColorSpace;
  r.toneMapping = NoToneMapping;
  r.setPixelRatio(canvasScale());
  // The canvas is opaque (alpha:false): a transparent clear would composite unpredictably over the panel.
  // Clear to the panel token, not pure black: the potato canvas leaves the panel showing through, so
  // either renderer must read as the same night plate inside the map panel.
  r.setClearColor(`#${COLORS.night.slice(1)}`, 1);
  // Keep three's handler: it sets the lost flag that makes later renders no-ops. Replacing it left renders submitting to a dead device.
  // Fire the caller's fallback once: a dispose destroys the device, which reports 'destroyed' as a loss on WebGPU, and
  // both views share one callback, so a disposed or successor renderer must not switch the page to potato again.
  let lostFired = false;
  let disposed = false;
  const fireLost = () => {
    if (disposed || lostFired) return;
    lostFired = true;
    console.warn("sortie-manager: GPU device/context lost, using Canvas 2D");
    onLost();
  };
  // Three's defaults are prototype methods that set flags on `this` (lost: `_isDeviceLost`), so they
  // must stay bound: called unbound in strict-mode modules they throw, `_isDeviceLost` never sets (later
  // renders keep submitting to the dead device), and the fireLost below never runs.
  const threeLost = r.onDeviceLost.bind(r);
  r.onDeviceLost = (info) => {
    threeLost(info);
    fireLost();
  };
  // A link/compile failure on one material variant leaves that variant drawing nothing (WebGL2) or a
  // validation error per frame (WebGPU): never present it — drop to the potato path, which draws correctly.
  r.debug.onShaderError = () => fireLost();
  const threeError = r.onError.bind(r);
  r.onError = (info) => {
    threeError(info);
    fireLost();
  };
  for (const [k, v] of Object.entries({ position: "absolute", inset: "0", width: "100%", height: "100%" })) r.domElement.style.setProperty(k, v);
  // Visual-only bitmap (WCAG 1.1.1/4.1.2): the focusable host carries the name
  // and the live text, so hide the canvas from AT at mount, not only after
  // publishViews sweeps — a lost/successor mount must never expose it.
  r.domElement.setAttribute("aria-hidden", "true");
  r.domElement.setAttribute("focusable", "false");
  r.domElement.tabIndex = -1;
  // Forced colors do not reach a canvas: the names over it keep the same palette.
  canvasHost.style.setProperty("forced-color-adjust", "none");
  canvasHost.prepend(r.domElement);
  const backend = r.backend as { isWebGPUBackend?: boolean; isWebGLBackend?: boolean };
  const name = backend.isWebGPUBackend === true ? "WebGPU" : backend.isWebGLBackend === true ? "WebGL2" : "GPU";
  // Views dispose through this so a later loss report from the destroyed device stays silent.
  // Awaited: three's dispose is async (WebGL backend frees the context and drops its
  // webglcontextlost listener only at the end; WebGPU destroys the device) — the old
  // fire-and-forget left a live context + canvas listener per remount against the quota.
  // The canvas leaves the host here too, not only in each view's dispose: a half-built
  // renderer disposed through `partial` (a factory throw after init) previously stranded
  // its blank canvas in the host under the fallback paint on every retry — two stacked
  // canvases, the dead one still presenting its clear colour over potato's strokes.
  const dispose = async () => {
    disposed = true;
    // Remove the canvas even if renderer teardown rejects: the view-level
    // disposers do `domElement.remove()` after this await, but the partial
    // (half-built) path reaches only this fn, so a reject here stranded the
    // canvas in the host on every failed mount retry.
    try {
      await r.dispose();
    } finally {
      r.domElement.remove();
    }
  };
  // Hand the live half-built renderer to the caller the moment it exists: a
  // throw anywhere after `r.init()` (label layer, geometry, observer) used to
  // propagate with the renderer unreachable, leaking its WebGL/WebGPU context
  // against the browser quota and its canvas in the host on every retry.
  if (partial) partial.dispose = dispose;
  return { r, name, dispose, fireLost };
}

/**
 * A link as one flat line `widthPx` wide like the potato stroke; only the selected route
 * carries `flow`, whose bright pulses travel source (uv.x 0) to target (uv.x 1) so the
 * route shows its traffic. No exponential profile: a gaussian falloff is a glow.
 * `scale` is the drawing-buffer ratio: the edge ramps over one device pixel.
 */
function linkMaterial(hex: string, widthPx: number, scale: Flow, flow: Flow | null): MeshBasicNodeMaterial {
  // DoubleSide: the y-flip camera mirrors these ribbons, and one-sided culling would eat them on a backend that flips winding.
  // forceSinglePass: three.js splits transparent DoubleSide materials into back+front passes; for a flat
  // ribbon that draws the same fragment twice (bolder edges, double-bright traces), so keep one pass.
  const m = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: DoubleSide, forceSinglePass: true });
  const fromCentre = abs(uv().y.sub(0.5)).mul(widthPx + 2 * LINK_MARGIN_PX);
  const coverage = float(widthPx / 2).sub(fromCentre).mul(scale).add(0.5).clamp(0, 1);
  // Blending runs in linear light, the canvas blends sRGB bytes: the power keeps the edge pixels as dark as there.
  m.opacityNode = pow(coverage, float(2.2));
  m.colorNode = color(hex);
  if (!flow) return m;
  // `flow` carries the CPU-accumulated pulse phase (cycles), wrapped in JS so its float32 step stays bounded for long sessions.
  const phase = fract(uv().x.mul(PULSES_PER_LINK).sub(flow));
  // smoothstep needs low < high (WGSL and GLSL leave low >= high undefined): 1 minus the ramp reads the same way round.
  const pulse = smoothstep(0.62, 0.92, phase).mul(float(1).sub(smoothstep(0.94, 1, phase))); // short head, sharp tail
  m.colorNode = color(hex).mul(float(1).add(pulse.mul(1.4)));
  return m;
}

/**
 * Build one GPU view, disposing a half-built renderer on failure: a throw after
 * the renderer exists strands it (the caller never receives the view), and a
 * dispose failure is secondary, named beside the build cause.
 */
async function makeGpuView<V>(kind: "topology" | "scope", make: (partial: { dispose: (() => Promise<void>) | null }) => Promise<V>): Promise<V> {
  const partial: { dispose: (() => Promise<void>) | null } = { dispose: null };
  try {
    return await make(partial);
  } catch (e) {
    await partial.dispose?.().catch((disposeErr: unknown) => {
      console.warn(`sortie-manager: GPU ${kind} partial dispose failed`, disposeErr, "after build failure", e);
    });
    throw e;
  }
}

export function createGpuTopology(host: HTMLElement, onLost: () => void): Promise<TopologyView> {
  return makeGpuView("topology", (partial) => createGpuTopologyLive(host, onLost, partial));
}

export function createGpuScope(host: HTMLElement, onLost: () => void): Promise<ScopeView> {
  return makeGpuView("scope", (partial) => createGpuScopeLive(host, onLost, partial));
}

async function createGpuTopologyLive(host: HTMLElement, onLost: () => void, partial: { dispose: (() => Promise<void>) | null }): Promise<TopologyView> {
  const { r, name, dispose: disposeRenderer, fireLost } = await makeRenderer(host, onLost, partial);
  const labels = new CSS2DRenderer();
  for (const [k, v] of Object.entries({ position: "absolute", inset: "0", "pointer-events": "none" })) labels.domElement.style.setProperty(k, v);
  // Visual-only text layer (WCAG 1.1.1/4.1.2): the focusable host already names the
  // map and announces the focused machine via #topo-live, so these labels must not
  // join the reading order in DOM order or repeat the live text.
  labels.domElement.setAttribute("aria-hidden", "true");
  host.append(labels.domElement);

  // Pixel space, y up: world (x, -y) is pixel (x, y).
  const scene = new Scene();
  const camera = new OrthographicCamera(0, 1, 0, -1, -10, 10);
  const routeFlow = flowUniform(0);
  const linkScale = flowUniform(1);
  let graph: Graph | null = null;
  // Layout handed in by the caller for `graph` at the host size its draw measured; consumed by
  // the next rebuild (a resize rebuild computes its own). Null between draws.
  let pendingLayout: Layout | null = null;
  let L: Layout | null = null;
  let pick: ((id: string) => void) | null = null;
  let focused: string | null = null;
  // Set by rebuild(): the scene holds the selected route, whose pulses are the only motion in the map.
  let routeDrawn = false;
  // The drawing-buffer ratio setPixelRatio last applied (rebuild sets it; null before the first
  // rebuild). A display-scale change alone (window moved across displays, browser zoom at the
  // same CSS size) fires no ResizeObserver, so the loop re-reads the ratio each tick and rebuilds
  // when it moved — otherwise the opened CSS box keeps stretching the old bitmap indefinitely,
  // and the render() dedup above would skip even the poll-driven rebuild that could repair it.
  let appliedRatio: number | null = null;

  // Share materials by color to reuse compiled shaders across nodes and rebuilds.
  const shared = new Map<string, Material>();
  const once = <M extends Material>(key: string, make: () => M): M => {
    let m = shared.get(key) as M | undefined;
    if (!m) {
      m = make();
      shared.set(key, m);
    }
    return m;
  };
  // Square plates, not discs: every CSS corner in the cockpit is square (tests/viz.test.ts),
  // so a machine dot is a plate too. PlaneGeometry(2, 2) spans uv 0..1 with (0.5, 0.5) at
  // the centre.
  const discGeometry = new PlaneGeometry(2, 2);
  const at = (p: Point, z = 0): [number, number, number] => [p.x, -p.y, z];
  const label = (text: string, cls: string, p: Point, cx: number, cy: number, detail = "", maxWidthPx?: number) => {
    const el = document.createElement("div");
    el.className = `topo-label ${cls}`;
    el.textContent = text;
    if (maxWidthPx !== undefined) {
      el.style.maxWidth = `${Math.max(1, maxWidthPx)}px`;
      el.style.overflow = "hidden";
      el.style.textOverflow = "ellipsis";
    }
    // `dir` isolates it: after a right-to-left name, "13 tok/s" had its number moved in front of the name.
    if (detail) el.append(" ", Object.assign(document.createElement("span"), { className: "detail", textContent: detail, dir: "ltr" }));
    const o = new CSS2DObject(el);
    o.center.set(cx, cy);
    o.position.set(p.x, -p.y, 1);
    scene.add(o);
  };
  const disc = (p: Point, radius: number, hex: string, z: number) => {
    // DoubleSide: the y-flip camera mirrors these plates, and one-sided culling would eat them on a backend that flips winding.
    const m = new Mesh(discGeometry, once(`disc ${hex}`, () => new MeshBasicNodeMaterial({ color: new Color(hex), side: DoubleSide, forceSinglePass: true })));
    // PlaneGeometry spans -1..1, so scale by `radius` makes this call's `radius` the plate
    // half-extent — the same meaning potato's plate() gives its half argument, so both
    // renderers draw the same picture (a /2 here halved every GPU plate).
    m.scale.set(radius, radius, 1);
    m.position.set(...at(p, z));
    scene.add(m);
  };
  const wire = (a: Point, b: Point, hex: string, widthPx: number, flow: "route" | null) => {
    const mat = once(`link ${hex} ${widthPx} ${flow}`, () => linkMaterial(hex, widthPx, linkScale, flow === "route" ? routeFlow : null));
    // Plain index loop, not map+closure: `u` is the same quotient i / LINK_STEPS and
    // `-p.y` negates the same value, so ribbon() receives bit-identical points.
    const sampled = link(a, b, LINK_STEPS);
    const pts: TracePoint[] = new Array(sampled.length);
    for (let i = 0; i < sampled.length; i++) {
      const p = defined(sampled[i]);
      pts[i] = { x: p.x, y: -p.y, u: i / LINK_STEPS };
    }
    scene.add(new Mesh(ribbon(pts, widthPx + 2 * LINK_MARGIN_PX), mat));
  };

  function clear() {
    // Backward walk over the live children array: `scene.remove(o)` splices at o's index, so
    // visiting high-to-low never skips an unvisited child and needs no snapshot copy.
    for (let i = scene.children.length - 1; i >= 0; i--) {
      const o = defined(scene.children[i]);
      if (o instanceof CSS2DObject) o.element.remove();
      const m = o as Object3D & { geometry?: BufferGeometry };
      if (m.geometry !== discGeometry) m.geometry?.dispose();
      scene.remove(o);
    }
    // CSS2DObject removal may not have detached stray label elements; sweep the label layer.
    labels.domElement.replaceChildren();
  }

  function rebuild() {
    const size = hostSize(host);
    // Guard before clear(): a zero-size resize holds the last picture (scene, labels and targets)
    // instead of blanking it; the ResizeObserver rebuilds at the next non-zero size. A handed-in
    // layout was measured at a size this guard just refused, so it is dropped with the rebuild:
    // the next non-zero rebuild computes its own instead of drawing the stale size's points.
    if (!graph || !size) {
      pendingLayout = null;
      return;
    }
    const { w, h } = size;
    clear();
    appliedRatio = canvasScale();
    r.setPixelRatio(appliedRatio);
    linkScale.value = appliedRatio;
    r.setSize(w, h, false);
    labels.setSize(w, h);
    camera.right = w;
    camera.bottom = -h;
    camera.updateProjectionMatrix();
    const g = graph;
    // A caller-passed layout is `layout(g, w, h)` at this size, so it draws identically and
    // carries the groups it placed; without one, computing it here does the same single pass.
    L = pendingLayout ?? layout(g, w, h);
    pendingLayout = null;
    const dense = L.cell !== null;
    const dot = dotRadius(L);
    routeDrawn = false;
    let hubZ = 1;
    const hubStep = 0.5 / L.backends.size;
    for (const [bname, b] of L.backends) {
      const ms = L.groups.get(bname) ?? [];
      // In packed grids only the first dot in each row needs a connector.
      const firstX = ms.length ? L.machines.get(defined(ms[0]).id)?.x : undefined;
      for (const m of ms) {
        const mp = L.machines.get(m.id) ?? b;
        const sel = m.id === g.selected;
        const hex = LAMP_COLOR[m.lamp];
        if (sel) routeDrawn = true;
        if (!dense || sel) wire(b, mp, sel ? COLORS.route : COLORS.rule, sel ? LINK_PX.route : LINK_PX.link, sel ? "route" : null);
        else if (mp.x === firstX) wire(b, mp, COLORS.ruleFaint, LINK_PX.dense, null);
        if (m.id === focused) {
          disc(mp, dot * 2.2 + 4, COLORS.amber, 0.7);
          disc(mp, dot * 2.2 + 1.5, COLORS.night, 0.75);
        }
        if (sel) {
          disc(mp, dot * 2.2, COLORS.route, 0.8);
          disc(mp, Math.max(dot * 1.4, dot * 2.2 - 1.5), COLORS.night, 0.9);
        }
        disc(mp, sel ? dot * 1.3 : dot, hex, 1);
        if (!dense) label(m.label, sel ? "selected" : "", { x: mp.x + LABEL_GAP_PX, y: mp.y }, 0, 0.5, m.detail, w - (mp.x + LABEL_GAP_PX) - 8);
      }
      // Packed hubs overlap: each one goes on top of the one before it, as in the plain map.
      disc(b, HUB_HALF_PX + HUB_STROKE_PX / 2, COLORS.cyan, hubZ += hubStep);
      disc(b, HUB_HALF_PX - HUB_STROKE_PX / 2, COLORS.night, hubZ += hubStep);
      const room = b.x % L.stack;
      label(routeCaption(bname, ms, room - 40), "hub", { x: b.x - LABEL_GAP_PX, y: b.y }, 1, 0.5, "", room - LABEL_GAP_PX - 12);
    }
    labels.render(scene, camera); // Lay out labels only on rebuild, when they move.
    // Present here, not on the loop's next tick: setSize cleared the canvas, and the throttled tick can be
    // one or two painted frames away, which showed the map blank on every rebuild.
    r.render(scene, camera);
  }

  // A rebuild failure (geometry or label layout) must drop to potato like a frame failure: the
  // ResizeObserver, render and onFocus paths call rebuild outside the animation loop's try, so an
  // uncaught throw there left the stale picture presented forever with no fallback.
  const rebuildSafe = () => {
    try {
      rebuild();
    } catch (e) {
      console.warn("sortie-manager: GPU topology frame failed, using Canvas 2D", e);
      fireLost();
    }
  };
  const ro = new ResizeObserver(() => rebuildSafe());
  ro.observe(host);
  r.domElement.addEventListener("click", (e) => {
    // Layout points are CSS pixels (layout() runs on clientWidth/Height): pick in the same unit the
    // hover/keyboard paths use. Scaling by the capped drawing-buffer ratio would miss on DPR > 2 displays.
    const b = r.domElement.getBoundingClientRect();
    const id = L && pickMachine(L, e.clientX - b.left, e.clientY - b.top);
    if (id) pick?.(id);
  });
  // Snapshot copies of the last drawn machines, compared field-wise in render(): a
  // JSON.stringify over the whole fleet per poll paid a full serialisation (and a
  // large throwaway string) to answer "did anything change". Copies, not the
  // caller's array: an in-place mutation between draws must read as a change,
  // exactly as re-serialising current values did. Machine node fields are all
  // strings (MachineNode), so field equality is exact.
  let drawnMachines: Graph["machines"] | null = null;
  let drawnSelected: string | null = null;
  let lastFrame = 0;
  let routePhase = 0;
  r.setAnimationLoop((now: number) => {
    try {
      const ratio = canvasScale();
      if (appliedRatio !== null && ratio !== appliedRatio && graph) {
        appliedRatio = ratio;
        rebuildSafe();
      }
      if (now - lastFrame < FRAME_MS) return;
      const dt = lastFrame === 0 ? 0 : now - lastFrame;
      lastFrame = now;
      const still = reducedMotion();
      const paused = still || pulsesPaused(host);
      const routeSpeed = paused ? 0 : IDLE_FLOW + (Number.isFinite(graph?.activity) ? (graph?.activity ?? 0) : 0) * BUSY_FLOW;
      routePhase = advancePhase(routePhase, dt, routeSpeed, PULSES_PER_LINK);
      // Hold the accumulated phase while paused (routeSpeed is 0 there, so routePhase has not moved):
      // forcing 0 teleported every pulse on resume — the phase jump read as a frame of double-bright
      // pulses scattered along the route instead of the frozen picture starting to flow again.
      routeFlow.value = routePhase;
      // rebuild() presents its own frame, so a tick has something new to show only while pulses move:
      // re-rendering a paused or routeless picture submits the same frame at up to 30 fps.
      if (paused || !routeDrawn) return;
      if (!hostSize(host)) return; // minimized or detached: hold the last frame instead of sizing targets to zero
      r.render(scene, camera);
    } catch (e) {
      console.warn("sortie-manager: GPU topology frame failed, using Canvas 2D", e);
      fireLost(); // a failed frame must not present as a stale picture or kill the loop silently
    }
  });

  return {
    renderer: name,
    render(g, passed) {
      graph = g; // the loop reads activity from it
      const prev = drawnMachines;
      const unchanged = prev !== null && prev.length === g.machines.length && g.selected === drawnSelected
        && g.machines.every((m, i) => {
          const p = defined(prev[i]);
          return p.id === m.id && p.label === m.label && p.detail === m.detail && p.lamp === m.lamp && p.backend === m.backend;
        });
      if (unchanged) return; // a telemetry tick changes only activity: nothing to rebuild
      drawnMachines = g.machines.map((m) => ({ ...m }));
      drawnSelected = g.selected;
      // Hand the caller's layout to the rebuild below: it was computed for this graph at the
      // size the caller measured, and rebuild re-measures the same host, so it is the layout
      // rebuild would compute. A resize rebuild (no render call) finds null and computes its own.
      pendingLayout = passed ?? null;
      rebuildSafe();
    },
    onPick(cb) {
      pick = cb;
    },
    onFocus(id) {
      if (focused === id) return;
      focused = id;
      rebuildSafe();
    },
    // Awaited: the renderer dispose is async three teardown — free the context (WebGL)
    // and drop its contextlost listener before a successor mounts on the same host.
    async dispose() {
      r.setAnimationLoop(null);
      ro.disconnect();
      // Each step guarded: one throwing dispose (e.g. a WebGPU device already
      // lost) must not skip the remaining frees, the renderer teardown, or the
      // label-layer removal — and the first failure still surfaces after all
      // of them ran, named beside the caller's operation. mountGraphics awaits
      // this before a successor mounts and nulls the view refs after; an
      // unguarded throw here stranded the successor mount (and the labels).
      let failure: unknown;
      const step = (run: () => void) => { try { run(); } catch (e) { failure ??= e; console.warn("sortie-manager: GPU topology dispose step failed", e); } };
      step(clear);
      for (const m of shared.values()) step(() => m.dispose());
      step(() => discGeometry.dispose());
      await disposeRenderer().catch((e: unknown) => { failure ??= e; console.warn("sortie-manager: GPU topology renderer dispose failed", e); });
      step(() => labels.domElement.remove());
      if (failure !== undefined) throw failure;
    },
  };
}

/** `u` runs 0..1 along the ribbon; shaders read it as `uv.x`. */
type TracePoint = { x: number; y: number; u: number };

function ribbon(points: TracePoint[], widthPx: number): BufferGeometry {
  const pos: number[] = [];
  const uvs: number[] = [];
  const idx: number[] = [];
  const half = widthPx / 2;
  const last = points.length - 1;
  // Plain index loop, not forEach: no per-point closure call in this per-sample loop.
  // Tangent state and scratch are invariant-sized locals reused across points: one allocation
  // per ribbon, not one Vector2 per point. Vector2.normalize leaves a zero vector finite
  // (divideScalar(1 / length || 1)), and the length check below still guards every use.
  const prevT = new Vector2(1, 0);
  const into = new Vector2();
  const t = new Vector2();
  for (let i = 0; i < points.length; i++) {
    const a = defined(points[i]);
    const b = defined(points[Math.min(i + 1, last)]);
    into.copy(prevT);
    t.set(b.x - a.x, b.y - a.y); // zero at the last point, which keeps its segment's direction
    // Finite check must cover the squared length too: a huge finite tangent squares to
    // Infinity (which passes > 0) and normalizes to (0, 0), flipping the ribbon corner
    // to the sample point; a subnormal tangent squares to 0 and must reuse prevT as well.
    const lsq = t.lengthSq();
    if (lsq > 0 && Number.isFinite(lsq) && Number.isFinite(t.x) && Number.isFinite(t.y)) prevT.copy(t.normalize());
    else t.copy(prevT);
    // Miter corner: both segments keep their width up to it. Without the lengthening a spike's segments
    // pinched at the corner, and the line bent between its samples.
    t.add(i > 0 ? into : prevT);
    const c = Math.max(t.dot(prevT), 1e-6); // 1 + cosine of the turn
    const reach = half * Math.min(1 / c, MITER_LIMIT / Math.sqrt(2 * c));
    const nx = -t.y * reach;
    const ny = t.x * reach;
    pos.push(a.x + nx, a.y + ny, 0, a.x - nx, a.y - ny, 0);
    uvs.push(a.u, 1, a.u, 0);
    if (i > 0) {
      const k = i * 2;
      idx.push(k - 2, k - 1, k, k - 1, k + 1, k);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute(pos, 3));
  g.setAttribute("uv", new Float32BufferAttribute(uvs, 2));
  g.setIndex(idx);
  return g;
}

async function createGpuScopeLive(host: HTMLElement, onLost: () => void, partial: { dispose: (() => Promise<void>) | null }): Promise<ScopeView> {
  const { r, name, dispose: disposeRenderer, fireLost } = await makeRenderer(host, onLost, partial);
  r.domElement.style.position = "absolute";
  r.domElement.style.inset = "0";
  r.domElement.style.width = "100%";
  r.domElement.style.height = "100%";
  r.domElement.style.pointerEvents = "none";
  const scene = new Scene();
  const camera = new OrthographicCamera(0, 1, 1, 0, -1, 1);
  const materials = new Map<string, MeshBasicNodeMaterial>();
  // A lone-sample plate needs its own variant, a solid square like potato's: the ribbon's edge falloff would cut
  // it to a dash, its age fade would dim it, and additive blending would brighten it over a grid line.
  const traceMaterial = (hex: string, dot = false) => {
    const key = dot ? `${hex} dot` : hex;
    let m = materials.get(key);
    if (!m) {
      // DoubleSide: the y-flip camera mirrors these ribbons, and one-sided culling would eat them on a backend that flips winding.
      // forceSinglePass: see linkMaterial — one additive pass, never back+front twice.
      m = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: AdditiveBlending, side: DoubleSide, forceSinglePass: true });
      m.colorNode = color(hex);
      if (dot) m.blending = NormalBlending;
      else {
        const d = abs(uv().y.sub(0.5)).mul(2); // 0 on the line, 1 at the ribbon edge
        const age = uv().x; // 0 oldest sample, 1 newest
        // Flat trace: one hard-edged line, older samples fading like a scope's afterglow; no halo.
        m.opacityNode = float(1).sub(smoothstep(0.42, 0.5, d)).mul(mix(float(0.25), float(1), pow(age, float(1.5))));
      }
      materials.set(key, m);
    }
    return m;
  };
  // depthWrite off: the additive traces test at the same z=0 plane; a grid depth write would punch gaps in traces where they cross a grid line.
  const gridMaterial = new LineBasicNodeMaterial({ color: new Color(COLORS.gridline), depthWrite: false });
  let last: { charts: Chart[]; rows: HTMLElement[] } | null = null;

  const draw = (charts: Chart[], rows: HTMLElement[]) => {
    try {
    const size = hostSize(host);
    if (!size) return; // keep the old targets on a zero-size host
    const { w, h } = size;
    r.setPixelRatio(canvasScale());
    r.setSize(w, h, false);
    camera.right = w;
    camera.top = h;
    camera.updateProjectionMatrix();
    // Backward walk over the live children array: `scene.remove(o)` splices at o's index, so
    // visiting high-to-low never skips an unvisited child and needs no snapshot copy.
    for (let i = scene.children.length - 1; i >= 0; i--) {
      const o = defined(scene.children[i]);
      (o as Mesh).geometry?.dispose();
      scene.remove(o);
    }
    const base = host.getBoundingClientRect();
    const grid: number[] = [];
    charts.forEach((chart, i) => {
      const row = rows[i];
      if (!row) return;
      const rr = row.getBoundingClientRect();
      const head = scopeHeaderInset(row, rr.top);
      const x0 = rr.left - base.left + 1;
      const cw = rr.width - 2;
      const ch = rr.height - head - 2;
      const scale = chartScale(chart.max);
      if (!Number.isFinite(cw) || !Number.isFinite(ch) || cw <= 0 || ch <= 0) return; // a collapsed row has no drawable range; the grid still belongs to its box only when it does
      const yTop = h - (rr.top - base.top + head); // GL y grows upward
      if (!Number.isFinite(x0) || !Number.isFinite(yTop)) return; // non-finite row geometry names no drawable box (NaN <= 0 is false, so the range check alone cannot catch it)
      const y0 = yTop - ch;
      for (const f of [0.25, 0.5, 0.75]) grid.push(x0, y0 + ch * f, 0, x0 + cw, y0 + ch * f, 0);
      if (!scale) return; // the grid stays, the trace is skipped: a bad max would invert it
      for (const s of chart.series) {
        const n = s.values.length;
        const chartMax = chart.max;
        const ageDenom = Math.max(n - 1, 1);
        const xs = warpRow(n);
        let run: TracePoint[] = [];
        const flush = () => {
          if (run.length === 1) {
            // One finite sample is a plate, not a vanished point: a zero-length ribbon has no area.
            // Scope points keep canvas y-down like potato's; only this plate is placed in GL y-up space, so it takes p.y
            // unnegated.
            const sample = defined(run[0]);
            const p = { x: insidePlot(sample.x, x0, x0 + cw), y: insidePlot(sample.y, y0, yTop) };
            // TRACE_WIDTH_PX wide: the ribbon's cross-width, so the lone sample reads at trace width.
            const g = new PlaneGeometry(TRACE_WIDTH_PX, TRACE_WIDTH_PX);
            const m = new Mesh(g, traceMaterial(s.color, true));
            m.position.set(p.x, p.y, 0);
            scene.add(m);
          } else if (run.length > 1) scene.add(new Mesh(ribbon(run, TRACE_WIDTH_PX), traceMaterial(s.color)));
          run = [];
        };
        // Plain index loop, not forEach: no per-sample closure call in the scope's per-sample loop.
        // Divisor expressions stay verbatim; only the per-series constants are hoisted.
        for (let j = 0; j < n; j++) {
          const v = s.values[j];
          if (v === null || v === undefined || !Number.isFinite(v)) {
            flush(); // a gap stays a gap; a non-finite sample would poison the ribbon vertices
            continue;
          }
          const u = j / ageDenom; // true age for the shader's old-to-new fade
          // Share first: ch * clamped overflows to Infinity for a chartMax past ~1e307.
          // GL y grows upward from y0, so a value rises from the bottom edge, not the top (yBase): the
          // mirrored form put zero at the top and max above the chart, the inverse of potato's trace.
          run.push({ x: x0 + cw * defined(xs[j]), y: y0 + ch * (Math.min(Math.max(v, 0), chartMax) / chartMax), u });
        }
        flush();
      }
    });
    const g = new BufferGeometry();
    g.setAttribute("position", new Float32BufferAttribute(grid, 3));
    const lines = new LineSegments(g, gridMaterial);
    lines.renderOrder = -1; // same z=0 plane: draw the grid before the traces
    scene.add(lines);
    r.render(scene, camera);
    } catch (e) {
      console.warn("sortie-manager: GPU scope frame failed, using Canvas 2D", e);
      fireLost(); // drop the failed frame (render or geometry build) to potato instead of leaving a stale scope picture
    }
  };
  const ro = new ResizeObserver(() => last && draw(last.charts, last.rows));
  ro.observe(host);
  // A display-scale change alone fires no ResizeObserver, and this view has no animation loop
  // polling the ratio like topology's: without the watcher the drawing buffer stays at the old
  // scale (stretched soft or clipped) until the next telemetry redraw, unlike both potato
  // views and topology. draw() re-reads canvasScale() on every call, so the repaint re-sizes it.
  const unwatchScale = watchScale(() => last && draw(last.charts, last.rows));

  return {
    renderer: name,
    render(charts, rows) {
      last = { charts, rows };
      draw(charts, rows);
    },
    // Awaited teardown: see topology dispose — free the context before a successor mounts.
    async dispose() {
      ro.disconnect();
      // Same each-step-guarded teardown as the topology view: one throwing
      // dispose must not skip the remaining frees or the renderer teardown,
      // and the first failure still surfaces after all steps ran.
      let failure: unknown;
      const step = (run: () => void) => { try { run(); } catch (e) { failure ??= e; console.warn("sortie-manager: GPU scope dispose step failed", e); } };
      step(unwatchScale);
      for (let i = scene.children.length - 1; i >= 0; i--) {
        const o = defined(scene.children[i]);
        step(() => (o as Mesh).geometry?.dispose());
        step(() => scene.remove(o));
      }
      for (const m of materials.values()) step(() => m.dispose());
      step(() => gridMaterial.dispose());
      await disposeRenderer().catch((e: unknown) => { failure ??= e; console.warn("sortie-manager: GPU scope renderer dispose failed", e); });
      if (failure !== undefined) throw failure;
    },
  };
}

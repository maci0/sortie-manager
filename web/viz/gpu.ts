import { defined } from "../../defined.ts";
/**
 * The three.js `WebGPURenderer` falls back from WebGPU to WebGL2 automatically.
 * TSL materials compile for both. If neither initializes, the caller selects
 * the potato renderers.
 */
import {
  BufferGeometry,
  Color,
  DoubleSide,
  Float32BufferAttribute,
  Mesh,
  MeshBasicNodeMaterial,
  NoToneMapping,
  OrthographicCamera,
  PerspectiveCamera,
  SRGBColorSpace,
  Scene,
  Vector2,
  WebGPURenderer,
  type Object3D,
} from "three/webgpu";
import { abs, attribute, color, float, fract, min, mix as blend, positionLocal, pow, smoothstep, uniform, uv, vec3 } from "three/tsl";
import { advancePhase, mix, onPaper, packet, picture, rateOf, type Layout, type Point, type Shape, type TopologyView } from "./flow.ts";
import { COLORS, canvasScale, watchScale, type Graph, type ScopeView } from "./model.ts";
import { MITER_LIMIT, TRACE_PX, traces } from "./trace.ts";

/** Ribbon room beyond the stroke on each side, for the antialiased edge. */
const LINK_MARGIN_PX = 1;
/** Traffic pulses visible on the selected link at a time. */
const PULSES_PER_LINK = 3;
/** Selected-route pulse speed baseline and full-traffic span, in link lengths per second. */
const IDLE_FLOW = 0.12;
const BUSY_FLOW = 1.2;
/**
 * The topology animates at 30 frames a second: pulses read the same, and the page keeps frames for scrolling.
 * One millisecond short of that: two frames of a 60 Hz screen are stamped 33.3 ms apart, and a longer wait skips to the third.
 */
const FRAME_MS = 1000 / 30 - 1;
/** What a change moves: a rate climbs to its new height, a picked machine's route lights up and the eye glides to it. */
const GROW_MS = 240;
const PICK_MS = 380;
const ROUTE_SHARE = 0.6;
/** Reviews climb for this long after new figures, then rest: motion says what changed, and WCAG 2.2.2 needs no stop button below 5 s. */
const FLOW_MS = 4500;
/** After a hidden tab or a long task the picture goes on from where it was. */
const MAX_STEP_MS = 100;
/** `cubic-bezier(0.2, 0.8, 0.2, 1)` closely enough, for `t` in 0..1. */
const ease = (t: number): number => 1 - (1 - Math.min(1, Math.max(0, t))) ** 3;
/**
 * The host's size in CSS pixels, or null when it is zero or not finite: the caller then keeps the last
 * picture. Such a size would corrupt the drawing buffer, the camera and the geometry.
 */
function hostSize(host: HTMLElement): { w: number; h: number } | null {
  const w = host.clientWidth;
  const h = host.clientHeight;
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? { w, h } : null;
}

/**
 * One MediaQueryList for the page's life: `matchMedia()` allocates a list per call, and the loop asks
 * every frame. `.matches` stays live, so a changed preference is seen at the next frame.
 */
const reducedMotionQuery: MediaQueryList | null = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
const reducedMotion = () => reducedMotionQuery?.matches ?? false;
/**
 * The pulses start by themselves and loop for longer than 5 s, so WCAG 2.2.2 asks for a way to pause them.
 * They rest while the pointer or the focus is on the map, whose machine buttons are the keyboard stops: no
 * control is needed.
 */
function pulsesPaused(host: HTMLElement): boolean {
  return host.matches(":hover") || host.contains(document.activeElement);
}
const flowUniform = (v: number) => uniform(v);
type Flow = ReturnType<typeof flowUniform>;

async function makeRenderer(canvasHost: HTMLElement, onLost: () => void, partial: { dispose: (() => Promise<void>) | null } | null = null): Promise<{ r: WebGPURenderer; name: string; most: number; rest: () => void; dispose: () => Promise<void>; fireLost: () => void }> {
  // Alpha stays off: the hosts are opaque panels, and an alpha:true canvas composites premultiplied by
  // default, which would blend the soft edges of the lines a second time.
  const r = new WebGPURenderer({ antialias: true, alpha: false });
  await r.init();
  // Stored bytes end to end: sRGB hex decodes to linear working space in Color, the canvas encodes back.
  r.outputColorSpace = SRGBColorSpace;
  r.toneMapping = NoToneMapping;
  r.setPixelRatio(canvasScale());
  // Clear to opaque: a transparent clear on a canvas without alpha would composite unpredictably over the panel.
  // The color is `--night`, which the plain canvas fills itself with, so the map stands on the same plate in both.
  r.setClearColor(`#${COLORS.night.slice(1)}`, 1);
  // Three's own handler stays: it sets the lost flag that makes later renders no-ops. Without it they go on to a dead device.
  // The caller's fallback fires once, and never for a disposed renderer: a dispose destroys the device, which WebGPU
  // reports as a loss ('destroyed'), and both views share one callback, so the page would go to potato again.
  let lostFired = false;
  let disposed = false;
  const fireLost = () => {
    if (disposed || lostFired) return;
    lostFired = true;
    console.warn("sortie-manager: GPU device/context lost, using Canvas 2D");
    onLost();
  };
  // Three's handlers are prototype methods that set flags on `this` (lost: `_isDeviceLost`). Called unbound in a
  // module they throw: the flag is never set, and the fireLost below never runs.
  const threeLost = r.onDeviceLost.bind(r);
  r.onDeviceLost = (info) => {
    threeLost(info);
    fireLost();
  };
  // A material variant that fails to compile or link draws nothing (WebGL2) or raises a validation error every
  // frame (WebGPU): go to potato, which draws it correctly.
  r.debug.onShaderError = () => fireLost();
  const threeError = r.onError.bind(r);
  r.onError = (info) => {
    threeError(info);
    fireLost();
  };
  for (const [k, v] of Object.entries({ position: "absolute", inset: "0", width: "100%", height: "100%" })) r.domElement.style.setProperty(k, v);
  // The canvas is only a picture (WCAG 1.1.1, 4.1.2): the text and buttons over it carry the names. It is hidden
  // from AT here already, since `publishViews` in `app.ts` hides the canvases only once both views exist.
  r.domElement.setAttribute("aria-hidden", "true");
  r.domElement.setAttribute("focusable", "false");
  r.domElement.tabIndex = -1;
  // Forced colors do not reach a canvas: the names over it keep the same palette.
  canvasHost.style.setProperty("forced-color-adjust", "none");
  canvasHost.prepend(r.domElement);
  const backend = r.backend as { isWebGPUBackend?: boolean; isWebGLBackend?: boolean; device?: GPUDevice; gl?: WebGL2RenderingContext };
  /** The longest side of a canvas that this device draws. */
  const most = backend.device?.limits.maxTextureDimension2D ?? (backend.gl ? Math.min(backend.gl.getParameter(backend.gl.MAX_TEXTURE_SIZE) as number, backend.gl.getParameter(backend.gl.MAX_RENDERBUFFER_SIZE) as number) : 8192);
  /** Each `render()` starts three's own frame loop, which `setAnimationLoop(null)` leaves running: a still picture would wake the page at every frame. */
  const rest = () => (r as unknown as { _animation?: { stop: () => void } | null })._animation?.stop();
  const name = backend.isWebGPUBackend === true ? "WebGPU" : backend.isWebGLBackend === true ? "WebGL2" : "GPU";
  // Views dispose through this, so a later loss report from the destroyed device stays silent.
  // Three's dispose is async and must be awaited: WebGPU destroys the device, and WebGL frees the context and drops
  // its `webglcontextlost` listener only at the end. Each dispose nobody waits for can leave a context counted
  // against the browser's quota.
  // The canvas goes even when the teardown rejects. Nothing else removes it, and a blank one left in the host
  // would stack on the picture of the fallback.
  const dispose = async () => {
    disposed = true;
    try {
      await r.dispose();
    } finally {
      r.domElement.remove();
    }
  };
  // The caller can dispose the half-built view from here on: a later throw (geometry, observer) would otherwise
  // leave the renderer unreachable, its context counted against the browser's quota and its canvas in the host.
  if (partial) partial.dispose = dispose;
  return { r, name, most, rest, dispose, fireLost };
}

/**
 * The lit route as one flat line `widthPx` wide. `lit` 0..1 is how far it has come from its station; on the
 * selected one, `flow` carries bright pulses from source (uv.x 0) to target (uv.x 1), so the route shows its
 * traffic. No exponential profile: a gaussian falloff is a glow. `scale` is the drawing-buffer ratio: the edge ramps over one device pixel.
 */
function linkMaterial(hex: string, widthPx: number, scale: Flow, lit: Flow | null, flow: Flow | null): MeshBasicNodeMaterial {
  const m = flat(false);
  const fromCentre = abs(uv().y.sub(0.5)).mul(widthPx + 2 * LINK_MARGIN_PX);
  const coverage = float(widthPx / 2).sub(fromCentre).mul(scale).add(0.5).clamp(0, 1);
  // Blending runs in linear light, the canvas blends sRGB bytes: the power keeps the edge pixels as dark as there.
  m.opacityNode = pow(lit ? coverage.mul(lit.mul(1.02 / ROUTE_SHARE).sub(uv().x).mul(80).clamp(0, 1)) : coverage, float(2.2));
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
 * Material of the map's meshes. DoubleSide: the y-flip mirrors the shapes, and one-sided culling would eat them on a
 * backend that flips winding. forceSinglePass: three.js splits transparent DoubleSide materials into back+front
 * passes, which draws each fragment twice. Without `deep`, meshes go over one another in `renderOrder` alone.
 */
function flat(deep: boolean): MeshBasicNodeMaterial {
  return new MeshBasicNodeMaterial({ transparent: !deep, depthTest: deep, depthWrite: deep, side: DoubleSide, forceSinglePass: true });
}

/** Triangles in one mesh, each corner with its color: a fleet of any size is a handful of draw calls. */
class Sheet {
  private readonly pos: number[] = [];
  private readonly col: number[] = [];
  private readonly late: number[] = [];
  private readonly idx: number[] = [];
  private static readonly paint = new Map<string, Color>();

  /** A convex polygon of (x, y down, z) corners, or a band of left and right corners in turn. `late` 0..1 is each corner's place in line when colors change. */
  add(hex: string, corners: [number, number, number][], strip = false, late: number[] = []): void {
    let c = Sheet.paint.get(hex);
    if (!c) Sheet.paint.set(hex, c = new Color(hex));
    const at = this.pos.length / 3;
    corners.forEach(([x, y, z], i) => {
      this.pos.push(x, -y, z);
      this.col.push(c.r, c.g, c.b);
      this.late.push(late[i] ?? 0);
    });
    for (let i = 2; i < corners.length; i++) this.idx.push(strip ? at + i - 2 : at, at + i - 1, at + i);
  }

  shape(s: Shape, late: number[] = []): void {
    let c = Sheet.paint.get(s.c);
    if (!c) Sheet.paint.set(s.c, c = new Color(s.c));
    const at = this.pos.length / 3;
    const count = s.p.length / 2;
    for (let i = 0; i < count; i++) {
      this.pos.push(defined(s.p[i * 2]), -defined(s.p[i * 2 + 1]), 0);
      this.col.push(c.r, c.g, c.b);
      this.late.push(late[i] ?? 0);
    }
    for (let i = 2; i < count; i++) this.idx.push(s.strip ? at + i - 2 : at, at + i - 1, at + i);
  }

  /** `from` holds the corners and colors as last drawn, when they are the same corners: the mesh grows out of them. */
  mesh(from: Mesh | null, material: MeshBasicNodeMaterial, order: number): Mesh {
    const g = new BufferGeometry();
    g.setAttribute("position", new Float32BufferAttribute(this.pos, 3));
    const last = (name: string, now: number[]) => {
      const old = from?.geometry.getAttribute(name);
      return old && old.count === now.length / 3 ? old.clone() : new Float32BufferAttribute(now, 3);
    };
    g.setAttribute("from", last("position", this.pos));
    g.setAttribute("color", new Float32BufferAttribute(this.col, 3));
    g.setAttribute("was", last("color", this.col));
    g.setAttribute("late", new Float32BufferAttribute(this.late, 1));
    g.setIndex(this.idx);
    const m = new Mesh(g, material);
    m.renderOrder = order;
    m.frustumCulled = false; // its corners move in the shader
    return m;
  }
}

const points = (s: Shape): Point[] => Array.from({ length: s.p.length / 2 }, (_, i) => ({ x: defined(s.p[i * 2]), y: defined(s.p[i * 2 + 1]) }));

/** Light from the upper left: how bright the side of a solid is that faces (`nx`, `ny`), y down. */
const lightOn = (nx: number, ny: number): number => 0.22 + 0.5 * Math.max(0, -0.45 * nx - 0.89 * ny);

/** The sides of `s`, from the front plane back to its depth, but for side `skip`. */
function sides(sheet: Sheet, s: Shape, skip = -1): void {
  if (!s.d) return;
  const p = points(s);
  const turn = p.reduce((sum, a, i) => { const b = defined(p[(i + 1) % p.length]); return sum + a.x * b.y - b.x * a.y; }, 0) < 0 ? -1 : 1;
  p.forEach((a, i) => {
    if (i === skip) return;
    const b = defined(p[(i + 1) % p.length]);
    const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    sheet.add(mix(s.c, lightOn((turn * (b.y - a.y)) / l, (-turn * (b.x - a.x)) / l)), [[a.x, a.y, 0], [b.x, b.y, 0], [b.x, b.y, -defined(s.d)], [a.x, a.y, -defined(s.d)]]);
  });
}

const GROUND = mix(COLORS.raised, 0.55);

/** The chart every airway runs along, lying down behind it, with the climbs' shadows. */
function ground(sheet: Sheet, L: Layout, climbs: Shape[]): void {
  const deep = groundDepth(L);
  for (const s of L.stations) for (const row of s.rows) {
    if (row.machines.every((m) => rateOf(m) === null)) continue; // nothing stands on it
    const from = defined(L.machines.get(defined(row.machines[0]).id)).left - L.mark;
    const to = row.end + L.pitch - L.mark * 2;
    const y = Math.round(row.y); // where the climbs stand
    sheet.add(GROUND, [[from, y, 0], [to, y, 0], [to, y, -deep], [from, y, -deep]]);
    const rule = (x0: number, z0: number, x1: number, z1: number) => sheet.add(COLORS.gridline, [[x0, y - 0.4, z0], [x1, y - 0.4, z0], [x1, y - 0.4, z1], [x0, y - 0.4, z1]]);
    for (const at of [0.5, 1]) rule(from, -deep * at, to, -deep * at - 1.5);
    if (L.lines) for (const m of row.machines) {
      const x = defined(L.machines.get(m.id)).left;
      rule(x, 0, x + 1, -deep);
    }
  }
  for (const c of climbs) {
    const [a, b, , up] = points(c);
    if (!a || !b || !up || !c.d) continue;
    const far = Math.min(deep, c.d + (a.y - up.y) * 0.5);
    const lean = (far - c.d) * 0.6;
    sheet.add(COLORS.night, [[a.x, a.y - 0.8, -c.d], [b.x, b.y - 0.8, -c.d], [b.x + lean, b.y - 0.8, -far], [a.x + lean, a.y - 0.8, -far]]);
  }
}
const groundDepth = (L: Layout): number => Math.min(L.climb, 130);

/**
 * Build one GPU view. When the build throws after the renderer exists, the caller has no view to dispose, so
 * the renderer is disposed here. A failure of that dispose is only logged, beside the error of the build.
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

/**
 * Free objects taken out of a scene. three.js keeps what it made to draw a mesh until the mesh or its
 * material is disposed, and the materials live as long as the view. Call it after the next frame: freed
 * before it, the last user of a shader takes the shader along.
 */
function free(old: Object3D[]): void {
  for (const o of old) {
    o.dispose();
    (o as Mesh).geometry?.dispose();
  }
}

function materialCache(): {
  once: (key: string, make: () => MeshBasicNodeMaterial) => MeshBasicNodeMaterial;
  dispose: (step: (run: () => void) => void) => void;
} {
  const map = new Map<string, MeshBasicNodeMaterial>();
  return {
    once(key, make) {
      let m = map.get(key);
      if (!m) map.set(key, m = make());
      return m;
    },
    dispose(step) {
      for (const m of map.values()) step(() => m.dispose());
    },
  };
}

/** A step that throws (e.g. a lost WebGPU device) must not skip the remaining teardown; the first failure is rethrown. */
async function disposeGpuView(kind: "topology" | "scope", unwatchScale: () => void, scene: Scene, materials: ReturnType<typeof materialCache>, disposeRenderer: () => Promise<void>): Promise<void> {
  let failure: unknown;
  const step = (run: () => void) => { try { run(); } catch (e) { failure ??= e; console.warn(`sortie-manager: GPU ${kind} dispose step failed`, e); } };
  step(unwatchScale);
  step(() => free(scene.children));
  materials.dispose(step);
  await disposeRenderer().catch((e: unknown) => { failure ??= e; console.warn(`sortie-manager: GPU ${kind} renderer dispose failed`, e); });
  if (failure !== undefined) throw failure;
}

export function createGpuTopology(host: HTMLElement, onLost: () => void): Promise<TopologyView> {
  return makeGpuView("topology", (partial) => createGpuTopologyLive(host, onLost, partial));
}

export function createGpuScope(host: HTMLElement, onLost: () => void): Promise<ScopeView> {
  return makeGpuView("scope", (partial) => createGpuScopeLive(host, onLost, partial));
}

async function createGpuTopologyLive(host: HTMLElement, onLost: () => void, partial: { dispose: (() => Promise<void>) | null }): Promise<TopologyView> {
  const { r, name, most, rest, dispose: disposeRenderer, fireLost } = await makeRenderer(host, onLost, partial);
  const scene = new Scene();
  // Looks through the host as through a window: the plane z = 0 fills it pixel for pixel, (x, -y) at pixel (x, y),
  // wherever the eye is. What lies behind that plane has real depth and turns with the eye; the readings do not move.
  const camera = new PerspectiveCamera();
  let eyeX = 0;
  let size = { w: 1, h: 1 };
  camera.updateProjectionMatrix = () => {
    const { w, h } = size;
    const far = Math.max(w, h * 2.4);
    const eyeY = -0.62 * h; // above the map, so each airway's ground is seen from above
    camera.near = far / 8;
    camera.far = far + 400;
    camera.position.set(eyeX, -eyeY, far);
    const k = camera.near / far;
    camera.projectionMatrix.makePerspective(-eyeX * k, (w - eyeX) * k, eyeY * k, (eyeY - h) * k, camera.near, camera.far, camera.coordinateSystem, camera.reversedDepth);
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
  };
  const grown = flowUniform(1);
  const lit = flowUniform(1);
  const routeFlow = flowUniform(0);
  const climbFlow = flowUniform(0);
  const linkScale = flowUniform(1);
  const materials = materialCache();
  const { once } = materials;
  const painted = (deep: boolean) => once(deep ? "solid" : "front", () => {
    const m = flat(deep);
    m.positionNode = blend(attribute<"vec3">("from", "vec3"), positionLocal, grown);
    // The light of a pick reaches the machine's mark at ROUTE_SHARE of its time and runs up the climb in the rest.
    const reached = lit.sub(attribute<"float">("late", "float").mul(1 - ROUTE_SHARE - 0.15).add(ROUTE_SHARE)).div(0.15).clamp(0, 1);
    m.colorNode = blend(attribute<"vec3">("was", "vec3"), attribute<"vec3">("color", "vec3"), reached);
    return m;
  });
  const moving = () => once("traffic", () => {
    const m = flat(false);
    // `way` is a review's run up its climb, `turn` where it starts and the whole number of runs it makes per cycle: whole, so the wrap of the phase shows no jump.
    const way = attribute<"vec2">("way", "vec2");
    const turn = attribute<"vec2">("turn", "vec2");
    const at = fract(turn.x.add(climbFlow.mul(turn.y)));
    const size = min(at, float(1).sub(at)).mul(8).clamp(0, 1); // grows out of the airway and into the top edge
    const start = attribute<"vec2">("start", "vec2");
    m.positionNode = vec3(start.add(way.mul(at)), 0).add(positionLocal.mul(size));
    m.colorNode = color(COLORS.trace3);
    return m;
  });

  let graph: Graph | null = null;
  let L: Layout | null = null;
  let traced: string | null = null;
  // As last drawn; undefined before the first picture, which stands still.
  let picked: string | null | undefined;
  let places = "";
  let figures = "";
  let solid: Mesh | null = null;
  let front: Mesh | null = null;
  // What is in the scene that can move: the selected route's pulses, and reviews on their climbs.
  let routeDrawn = false;
  let trafficDrawn = false;
  let eyeFrom = 0;
  let eyeTo = 0;
  let sinceData = Infinity;
  let sincePick = Infinity;
  let lastFrame = 0;
  let awake = false;
  let routePhase = 0;
  // Reviews run from where they stand to a whole number of rounds, which is where the plain map draws them.
  let climbFrom = 0;
  let projW = 0;
  let projH = 0;
  let projEyeX = Number.NaN;
  let lastW = 0;
  let lastH = 0;
  let lastRatio = 0;
  const settle = () => {
    grown.value = ease(sinceData / GROW_MS);
    lit.value = ease(sincePick / PICK_MS);
    eyeX = eyeFrom + (eyeTo - eyeFrom) * ease(sincePick / PICK_MS);
    const t = Math.min(1, sinceData / FLOW_MS);
    climbFlow.value = climbFrom + (Math.ceil(climbFrom) + 1 - climbFrom) * t * t * (3 - 2 * t);
    if (eyeX !== projEyeX || size.w !== projW || size.h !== projH) {
      projEyeX = eyeX;
      projW = size.w;
      projH = size.h;
      camera.updateProjectionMatrix();
    }
  };

  function rebuild() {
    const now = hostSize(host);
    // A zero-size host keeps the last picture: `lanes.ts` places the map again at the next real size.
    if (!graph || !L || !now) return;
    const g = graph;
    size = now;
    const ratio = canvasScale(Math.max(now.w, now.h), most);
    if (now.w !== lastW || now.h !== lastH || ratio !== lastRatio) {
      lastW = now.w;
      lastH = now.h;
      lastRatio = ratio;
      r.setPixelRatio(ratio);
      linkScale.value = ratio;
      r.setSize(now.w, now.h, false);
    }
    const old = [...scene.children];
    scene.clear();
    const { under, climbs, tops, traffic, routes, over } = picture(L, g, traced);
    const place = `${now.w} ${now.h} ${L.lines} ${[...L.machines].map(([id, at]) => `${id} ${at.x} ${at.y}`).join()}`;
    const same = place === places;
    places = place;

    const depths = new Sheet();
    ground(depths, L, climbs);
    for (const s of climbs) sides(depths, s, 2); // its top edge lies there, in a color of its own
    for (const s of tops) sides(depths, s);
    for (const s of over) sides(depths, s);
    const faces = new Sheet();
    for (const s of under) faces.shape(s);
    for (const s of climbs) faces.shape(s, [0, 0, 1, 1]);
    for (const s of tops) faces.shape(s, [1, 1, 1, 1]);
    const marks = new Sheet();
    for (const s of over) marks.shape(s);
    solid = depths.mesh(same ? solid : null, painted(true), 0);
    front = faces.mesh(same ? front : null, painted(false), 1);
    scene.add(solid, front);
    trafficDrawn = traffic.length > 0;
    if (trafficDrawn) scene.add(reviews(traffic, moving()));
    routeDrawn = false;
    for (const way of routes) {
      if (way.selected) routeDrawn = true;
      let u = 0;
      const length = way.points.reduce((sum, p, i) => sum + (i ? Math.hypot(p.x - defined(way.points[i - 1]).x, p.y - defined(way.points[i - 1]).y) : 0), 0) || 1;
      const pts = way.points.map((p, i): TracePoint => {
        if (i) u += Math.hypot(p.x - defined(way.points[i - 1]).x, p.y - defined(way.points[i - 1]).y) / length;
        return { x: p.x, y: -p.y, u };
      });
      const line = new Mesh(ribbon(pts, way.w + 2 * LINK_MARGIN_PX), once(`route ${way.w} ${way.selected}`, () => linkMaterial(COLORS.route, way.w, linkScale, way.selected ? lit : null, way.selected ? routeFlow : null)));
      line.renderOrder = 3;
      scene.add(line);
    }
    scene.add(marks.mesh(null, painted(false), 4));

    // New figures and a new pick each start their motion; a new size, a new fleet or a pointer start none.
    const at = g.selected === null ? undefined : L.machines.get(g.selected);
    const eye = now.w / 2 + ((at?.x ?? now.w / 2) - now.w / 2) * 0.8;
    const still = reducedMotion();
    const read = g.machines.map((m) => `${m.rate} ${m.flight}`).join();
    if (still) sinceData = Infinity;
    else if (read !== figures) {
      climbFrom = climbFlow.value % 1;
      sinceData = same ? 0 : GROW_MS;
    }
    figures = read;
    if (still || picked === undefined) sincePick = Infinity;
    else if (g.selected !== picked) {
      eyeFrom = eyeX;
      sincePick = 0;
    }
    if (sincePick >= PICK_MS) eyeFrom = eye;
    eyeTo = eye;
    picked = g.selected;
    settle();
    // Drawn here, not on the loop's next tick: setSize cleared the canvas, and the browser can paint before
    // that tick, which would show a blank map at every rebuild.
    r.render(scene, camera);
    free(old);
    wake();
    if (!awake) rest();
  }

  // A failed rebuild goes to potato like a failed frame. render() and onFocus() call it outside the loop's try:
  // a throw there would leave the old picture up for good.
  const rebuildSafe = () => {
    try {
      rebuild();
    } catch (e) {
      console.warn("sortie-manager: GPU topology frame failed, using Canvas 2D", e);
      fireLost();
    }
  };

  const tick = (now: number) => {
    try {
      if (document.hidden === true || !hostSize(host)) { sleep(); return; }
      const busy = sinceData < GROW_MS || sincePick < PICK_MS;
      if (!busy && lastFrame && now - lastFrame < FRAME_MS) return;
      const dt = lastFrame === 0 ? 0 : Math.min(MAX_STEP_MS, now - lastFrame);
      lastFrame = now;
      const still = reducedMotion();
      const paused = still || pulsesPaused(host);
      sinceData = still ? Infinity : sinceData + dt;
      sincePick = still ? Infinity : sincePick + dt;
      const climbing = trafficDrawn && sinceData - dt < FLOW_MS;
      const flowing = flows() && !paused;
      // The phases are held while paused, not zeroed: the frozen picture starts to flow again from where it stood.
      if (flowing) routePhase = advancePhase(routePhase, dt, IDLE_FLOW + (graph?.activity ?? 0) * BUSY_FLOW, PULSES_PER_LINK);
      routeFlow.value = routePhase;
      settle();
      // The last frame of a motion is drawn too, or its end would be missing from the picture.
      if (hostSize(host) && (busy || climbing || flowing || still)) r.render(scene, camera);
      if (!(climbing || flowing || sinceData < GROW_MS || sincePick < PICK_MS) || (paused && !busy && !climbing)) sleep();
    } catch (e) {
      console.warn("sortie-manager: GPU topology frame failed, using Canvas 2D", e);
      fireLost(); // or the loop would die in silence and leave a stale picture
    }
  };
  /** Pulses run at a measured rate: none on the way to a machine that reports nothing. */
  const flows = () => routeDrawn && Number.isFinite(graph?.activity);
  // The loop runs only while something moves: a settled map asks for no frames.
  const sleep = () => {
    awake = false;
    lastFrame = 0;
    void r.setAnimationLoop(null);
    rest();
  };
  const wake = () => {
    if (awake || reducedMotion() || document.hidden === true || !hostSize(host) || !(flows() || (trafficDrawn && sinceData < FLOW_MS) || sinceData < GROW_MS || sincePick < PICK_MS)) return;
    awake = true;
    void r.setAnimationLoop(tick);
  };
  // Pulses rest while the pointer or the keyboard is on the map, or the tab is hidden, and go on after.
  const resume = () => { browserFrame(wake); };
  const onVisible = () => { if (document.hidden === true) sleep(); else resume(); };
  const hasDocEvents = typeof document.addEventListener === "function";
  for (const type of ["pointerleave", "focusout"]) host.addEventListener(type, resume);
  if (hasDocEvents) document.addEventListener("visibilitychange", onVisible);
  const unwatchScale = watchScale(rebuildSafe);

  return {
    renderer: name,
    render(g, placed) {
      graph = g; // the loop reads activity from it
      if (L === placed && picked === g.selected) return wake(); // a telemetry tick changes only activity: nothing to rebuild
      L = placed;
      rebuildSafe();
    },
    onFocus(id) {
      if (traced === id) return;
      traced = id;
      rebuildSafe();
    },
    // `mountGraphics` in `app.ts` awaits this before it mounts the next views.
    async dispose() {
      sleep();
      for (const type of ["pointerleave", "focusout"]) host.removeEventListener(type, resume);
      if (hasDocEvents) document.removeEventListener("visibilitychange", onVisible);
      await disposeGpuView("topology", unwatchScale, scene, materials, disposeRenderer);
    },
  };
}

const browserFrame = (run: () => void): void => { requestAnimationFrame(run); };

/** One slice per review in flight, which the shader runs up its climb. At rest they stand as the plain map draws them. */
function reviews(traffic: ReturnType<typeof picture>["traffic"], material: MeshBasicNodeMaterial): Mesh {
  const pos: number[] = [];
  const start: number[] = [];
  const way: number[] = [];
  const turn: number[] = [];
  const idx: number[] = [];
  for (const t of traffic) {
    const slice = packet({ ...t, a: { x: 0, y: 0 }, b: { x: 0, y: 0 } }, 0);
    for (let i = 0; i < t.n; i++) {
      const at = pos.length / 3;
      for (let k = 0; k < 4; k++) {
        pos.push(defined(slice[k * 2]), -defined(slice[k * 2 + 1]), 0);
        start.push(t.a.x, -t.a.y);
        way.push(t.b.x - t.a.x, t.a.y - t.b.y);
        turn.push((i + 0.5) / t.n, 1 + Math.round(2 * t.share));
      }
      idx.push(at, at + 1, at + 2, at, at + 2, at + 3);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute(pos, 3));
  g.setAttribute("start", new Float32BufferAttribute(start, 2));
  g.setAttribute("way", new Float32BufferAttribute(way, 2));
  g.setAttribute("turn", new Float32BufferAttribute(turn, 2));
  g.setIndex(idx);
  const m = new Mesh(g, material);
  m.renderOrder = 2;
  m.frustumCulled = false; // its corners move in the shader
  return m;
}

/** `u` runs 0..1 along a link, where the pulse shader reads it as `uv.x`; a trace has no use for it. */
type TracePoint = { x: number; y: number; u?: number };

function ribbon(points: readonly TracePoint[], widthPx: number, ySign = 1): BufferGeometry {
  const pos: number[] = [];
  const uvs: number[] = [];
  const idx: number[] = [];
  const half = widthPx / 2;
  const last = points.length - 1;
  // Runs for every sample of a trace: the vectors are allocated once per ribbon, and no closure is called per point.
  const prevT = new Vector2(1, 0);
  const into = new Vector2();
  const t = new Vector2();
  for (let i = 0; i < points.length; i++) {
    const a = defined(points[i]);
    const b = defined(points[Math.min(i + 1, last)]);
    const ay = a.y * ySign;
    const by = b.y * ySign;
    into.copy(prevT);
    t.set(b.x - a.x, by - ay); // zero at the last point, which keeps its segment's direction
    // The squared length is checked too: that of a huge finite tangent is Infinity, which passes `> 0` and
    // normalizes to (0, 0), so the corner would fall onto the sample point. A subnormal tangent squares to 0 and
    // reuses prevT.
    const lsq = t.lengthSq();
    if (lsq > 0 && Number.isFinite(lsq) && Number.isFinite(t.x) && Number.isFinite(t.y)) prevT.copy(t.normalize());
    else t.copy(prevT);
    // Miter corner: lengthened, so both segments keep their width up to it. Otherwise a spike would thin at its
    // corner and bend between its samples.
    t.add(i > 0 ? into : prevT);
    const c = Math.max(t.dot(prevT), 1e-6); // 1 + cosine of the turn
    const reach = half * Math.min(1 / c, MITER_LIMIT / Math.sqrt(2 * c)); // past the limit a spike narrows instead of growing a tip
    const nx = -t.y * reach;
    const ny = t.x * reach;
    pos.push(a.x + nx, ay + ny, 0, a.x - nx, ay - ny, 0);
    const u = a.u ?? 0;
    uvs.push(u, 1, u, 0);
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
  const { r, name, most, rest, dispose: disposeRenderer, fireLost } = await makeRenderer(host, onLost, partial);
  r.domElement.style.pointerEvents = "none";
  const scene = new Scene();
  // Pixels, y down: the renderers share the geometry.
  const camera = new OrthographicCamera(0, 1, 0, -1, -1, 1);
  const scale = flowUniform(1);
  const materials = materialCache();
  const { once } = materials;
  const painted = () => once("flat", () => {
    const m = flat(false);
    m.colorNode = attribute<"vec3">("color", "vec3");
    return m;
  });
  let last: Parameters<ScopeView["render"]> | null = null;
  let lastW = 0;
  let lastH = 0;
  let lastRatio = 0;

  const draw = (...[charts, rows, stepS]: Parameters<ScopeView["render"]>) => {
    try {
      if (document.hidden === true) return;
      const size = hostSize(host);
      if (!size) return; // keep the old picture on a zero-size host
      const ratio = canvasScale(Math.max(size.w, size.h), most);
      if (size.w !== lastW || size.h !== lastH || ratio !== lastRatio) {
        lastW = size.w;
        lastH = size.h;
        lastRatio = ratio;
        scale.value = ratio;
        r.setPixelRatio(ratio);
        r.setSize(size.w, size.h, false);
        camera.right = size.w;
        camera.bottom = -size.h;
        camera.updateProjectionMatrix();
      }
      const old = [...scene.children];
      scene.clear();
      const ground = new Sheet();
      const marks = new Sheet();
      const drawn = traces(charts, rows, host.getBoundingClientRect(), stepS);
      for (const t of drawn) for (const s of t.fills) ground.shape(s);
      for (const t of drawn) for (const s of t.marks) marks.shape(s);
      if (drawn.length) scene.add(ground.mesh(null, painted(), 0));
      for (const t of drawn) for (const { c, points } of t.lines) {
        const line = new Mesh(ribbon(points, TRACE_PX + 2 * LINK_MARGIN_PX, -1), once(c, () => linkMaterial(c, TRACE_PX, scale, null, null)));
        line.renderOrder = 1;
        scene.add(line);
      }
      const plates = marks.mesh(null, painted(), 2);
      if (plates.geometry.index?.count) scene.add(plates);
      else plates.geometry.dispose();
      r.render(scene, camera);
      rest();
      free(old);
    } catch (e) {
      console.warn("sortie-manager: GPU scope frame failed, using Canvas 2D", e);
      fireLost(); // or the old picture would stay
    }
  };
  const ro = new ResizeObserver(() => last && draw(...last));
  ro.observe(host);
  // draw() reads canvasScale() again: see `watchScale` for why the ResizeObserver is not enough.
  const again = () => { if (last) draw(...last); };
  const onVisible = () => { if (document.hidden !== true) again(); };
  const hasDocEvents = typeof document.addEventListener === "function";
  if (hasDocEvents) document.addEventListener("visibilitychange", onVisible);
  const unwatchScale = watchScale(again);
  const offPaper = onPaper(host, again);

  return {
    renderer: name,
    render(...args) {
      last = args;
      draw(...args);
    },
    // As in the topology view: awaited, and no step skips the ones after it.
    async dispose() {
      ro.disconnect();
      if (hasDocEvents) document.removeEventListener("visibilitychange", onVisible);
      offPaper();
      await disposeGpuView("scope", unwatchScale, scene, materials, disposeRenderer);
    },
  };
}

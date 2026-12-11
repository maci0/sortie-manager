/**
 * three.js WebGPURenderer automatically falls back from WebGPU to WebGL2. TSL materials
 * compile for both. If neither initialises, the caller selects potato renderers.
 */
import {
  AdditiveBlending,
  BufferGeometry,
  CircleGeometry,
  Color,
  Float32BufferAttribute,
  LineBasicNodeMaterial,
  LineSegments,
  Mesh,
  MeshBasicNodeMaterial,
  OrthographicCamera,
  Scene,
  Sprite,
  SpriteNodeMaterial,
  Vector2,
  WebGPURenderer,
  type Material,
  type Object3D,
} from "three/webgpu";
import { abs, color, exp, float, fract, length, mix, pow, smoothstep, time, uniform, uv } from "three/tsl";
import { CSS2DObject, CSS2DRenderer } from "three/addons/renderers/CSS2DRenderer.js";
import { COLORS, LAMP_COLOR, dotRadius, hubCaption, layout, link, pickMachine, warpX, type Chart, type Graph, type Layout, type Point, type ScopeView, type TopologyView } from "./model.ts";

const TRACE_WIDTH_PX = 10;
const LINK_WIDTH_PX = 9;
const LINK_STEPS = 48;
/** Traffic pulses visible on one link at a time. */
const PULSES_PER_LINK = 3;
/** Pulse speed in link lengths per second: idle links, and the selected route at full traffic. */
const IDLE_FLOW = 0.12;
const BUSY_FLOW = 1.2;
/** The topology animates at this rate: pulses read the same, and the page keeps frames for scrolling. */
const FRAME_MS = 1000 / 30;
/** Above this, extra device pixels cost fill rate and show no detail in glows and lines. */
const MAX_PIXEL_RATIO = 2;

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const flowUniform = (v: number) => uniform(v);
type Flow = ReturnType<typeof flowUniform>;

async function makeRenderer(canvasHost: HTMLElement, onLost: () => void): Promise<{ r: WebGPURenderer; name: string }> {
  const r = new WebGPURenderer({ antialias: true, alpha: true });
  await r.init();
  r.setPixelRatio(Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO));
  r.setClearColor(0x000000, 0);
  r.onDeviceLost = () => onLost();
  for (const [k, v] of Object.entries({ position: "absolute", inset: "0", width: "100%", height: "100%" })) r.domElement.style.setProperty(k, v);
  canvasHost.prepend(r.domElement);
  const backend = r.backend as { isWebGPUBackend?: boolean };
  return { r, name: backend.isWebGPUBackend ? "WebGPU" : "WebGL2" };
}

/** Radial glow for sprites: bright core, soft falloff. */
function glowMaterial(hex: string, strength: number): SpriteNodeMaterial {
  const m = new SpriteNodeMaterial({ transparent: true, depthWrite: false, blending: AdditiveBlending });
  const d = length(uv().sub(0.5)).mul(2);
  m.colorNode = color(hex);
  m.opacityNode = exp(d.mul(d).mul(-5)).mul(smoothstep(1, 0.7, d)).mul(strength);
  return m;
}

/**
 * A link as a glowing line; with `flow`, bright pulses travel from source (uv.x 0) to target
 * (uv.x 1) at `flow` link lengths per second, so the selected route shows its traffic.
 */
function linkMaterial(hex: string, base: number, flow: Flow | null): MeshBasicNodeMaterial {
  const m = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: AdditiveBlending });
  const d = abs(uv().y.sub(0.5)).mul(2);
  const line = exp(d.mul(d).mul(-14));
  m.colorNode = color(hex);
  if (!flow) {
    m.opacityNode = line.mul(base);
    return m;
  }
  const phase = fract(uv().x.mul(PULSES_PER_LINK).sub(time.mul(flow).mul(PULSES_PER_LINK)));
  const pulse = smoothstep(0.62, 0.92, phase).mul(smoothstep(1.0, 0.94, phase)); // short head, sharp tail
  m.opacityNode = line.mul(float(base).add(pulse.mul(1.4)));
  return m;
}

export async function createGpuTopology(host: HTMLElement, onLost: () => void): Promise<TopologyView> {
  const { r, name } = await makeRenderer(host, onLost);
  const labels = new CSS2DRenderer();
  for (const [k, v] of Object.entries({ position: "absolute", inset: "0", "pointer-events": "none" })) labels.domElement.style.setProperty(k, v);
  host.append(labels.domElement);

  // Pixel space, y up: world (x, -y) is pixel (x, y).
  const scene = new Scene();
  const camera = new OrthographicCamera(0, 1, 0, -1, -10, 10);
  const routeFlow = flowUniform(IDLE_FLOW);
  const idleFlow = flowUniform(IDLE_FLOW);
  let graph: Graph | null = null;
  let L: Layout | null = null;
  let pick: ((id: string) => void) | null = null;

  // Share materials by colour to reuse compiled shaders across nodes and rebuilds.
  const shared = new Map<string, Material>();
  const once = <M extends Material>(key: string, make: () => M): M => {
    let m = shared.get(key) as M | undefined;
    if (!m) shared.set(key, (m = make()));
    return m;
  };
  const discGeometry = new CircleGeometry(1, 24);
  const at = (p: Point, z = 0): [number, number, number] => [p.x, -p.y, z];
  const label = (text: string, cls: string, p: Point, cx: number, cy: number, detail = "") => {
    const el = document.createElement("div");
    el.className = `topo-label ${cls}`;
    el.textContent = text;
    if (detail) el.append(" ", Object.assign(document.createElement("span"), { className: "detail", textContent: detail }));
    const o = new CSS2DObject(el);
    o.center.set(cx, cy);
    o.position.set(...at(p, 1));
    scene.add(o);
  };
  const disc = (p: Point, radius: number, hex: string, z: number) => {
    const m = new Mesh(discGeometry, once(`disc ${hex}`, () => new MeshBasicNodeMaterial({ color: new Color(hex) })));
    m.scale.set(radius, radius, 1);
    m.position.set(...at(p, z));
    scene.add(m);
  };
  const glow = (p: Point, sizePx: number, hex: string, strength: number) => {
    const s = new Sprite(once(`glow ${hex} ${strength}`, () => glowMaterial(hex, strength)));
    s.scale.set(sizePx, sizePx, 1);
    s.position.set(...at(p, 0.5));
    scene.add(s);
  };
  const wire = (a: Point, b: Point, hex: string, base: number, flow: "route" | "idle" | null) => {
    const mat = once(`link ${hex} ${base} ${flow}`, () => linkMaterial(hex, base, flow === "route" ? routeFlow : flow === "idle" ? idleFlow : null));
    const pts = link(a, b, LINK_STEPS).map((p, i) => ({ x: p.x, y: -p.y, u: i / LINK_STEPS }));
    scene.add(new Mesh(ribbon(pts, LINK_WIDTH_PX), mat));
  };

  function clear() {
    for (const o of [...scene.children]) {
      if (o instanceof CSS2DObject) o.element.remove();
      const m = o as Object3D & { geometry?: BufferGeometry };
      if (m.geometry !== discGeometry) m.geometry?.dispose();
      scene.remove(o);
    }
  }

  function rebuild() {
    clear();
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (!graph || !w || !h) return;
    r.setSize(w, h, false);
    labels.setSize(w, h);
    camera.right = w;
    camera.bottom = -h;
    camera.updateProjectionMatrix();
    const g = graph;
    L = layout(g, w, h);
    const dense = L.cell !== null;
    const dot = dotRadius(L);
    // Group once: filtering per hub is O(hubs x machines) each rebuild.
    const byBackend = new Map<string, typeof g.machines>();
    for (const m of g.machines) {
      const ms = byBackend.get(m.backend);
      if (ms) ms.push(m);
      else byBackend.set(m.backend, [m]);
    }
    for (const [bname, b] of L.backends) {
      const ms = byBackend.get(bname) ?? [];
      const onRoute = ms.some((m) => m.id === g.selected);
      const live = ms.some((m) => m.lamp === "running");
      wire(L.local, b, onRoute ? COLORS.magenta : COLORS.cyan, onRoute ? 0.9 : 0.45, live ? (onRoute ? "route" : "idle") : null);
      for (const m of ms) {
        const mp = L.machines.get(m.id) ?? b;
        const sel = m.id === g.selected;
        const hex = LAMP_COLOR[m.lamp];
        if (!dense || sel) wire(b, mp, sel ? COLORS.magenta : COLORS.cyan, sel ? 0.9 : 0.3, m.lamp === "running" ? (sel ? "route" : "idle") : null);
        // In the grid only the selected machine and failures glow: 200 halos would hide the states.
        if (!dense || sel || m.lamp === "failed") glow(mp, dot * (sel ? 9 : 6), sel ? COLORS.magenta : hex, sel ? 0.9 : 0.6);
        disc(mp, sel ? dot * 1.3 : dot, hex, 1);
        if (!dense) label(m.label, sel ? "selected" : "", { x: mp.x + 16, y: mp.y }, 0, 0.5, m.detail);
      }
      glow(b, 40, COLORS.cyan, 0.5);
      disc(b, 9, COLORS.cyan, 1);
      disc(b, 7.5, COLORS.night, 2);
      if (dense) label(`${bname} · ${ms.length}`, "hub", { x: b.x - 16, y: b.y }, 1, 0.5);
      else {
        label(bname, "", { x: b.x, y: b.y - 16 }, 0.5, 1);
        label(hubCaption(bname, ms.length), "dim", { x: b.x, y: b.y + 16 }, 0.5, 0);
      }
    }
    glow(L.local, 48, COLORS.magenta, 0.9);
    disc(L.local, 7, COLORS.magenta, 1);
    label("this computer", "", { x: L.local.x, y: L.local.y + 16 }, 0.5, 0);
    labels.render(scene, camera); // Lay out labels only on rebuild, when they move.
  }

  const ro = new ResizeObserver(() => rebuild());
  ro.observe(host);
  r.domElement.addEventListener("click", (e) => {
    const b = r.domElement.getBoundingClientRect();
    const id = L && pickMachine(L, e.clientX - b.left, e.clientY - b.top);
    if (id) pick?.(id);
  });
  let drawn = "";
  let lastFrame = 0;
  r.setAnimationLoop((now: number) => {
    if (now - lastFrame < FRAME_MS) return;
    lastFrame = now;
    const still = reducedMotion();
    idleFlow.value = still ? 0 : IDLE_FLOW;
    routeFlow.value = still ? 0 : IDLE_FLOW + (graph?.activity ?? 0) * BUSY_FLOW;
    r.render(scene, camera);
  });

  return {
    renderer: name,
    render(g) {
      graph = g; // the loop reads activity from it
      const now = JSON.stringify([g.machines, g.selected]);
      if (now === drawn) return; // a telemetry tick changes only activity: nothing to rebuild
      drawn = now;
      rebuild();
    },
    onPick(cb) {
      pick = cb;
    },
    dispose() {
      r.setAnimationLoop(null);
      ro.disconnect();
      clear();
      for (const m of shared.values()) m.dispose();
      discGeometry.dispose();
      r.dispose();
      r.domElement.remove();
      labels.domElement.remove();
    },
  };
}

/** u runs 0..1 along the ribbon; shaders read it as uv.x. */
type TracePoint = { x: number; y: number; u: number };

function ribbon(points: TracePoint[], widthPx: number): BufferGeometry {
  const pos: number[] = [];
  const uvs: number[] = [];
  const idx: number[] = [];
  const half = widthPx / 2;
  points.forEach((p, i) => {
    const a = points[Math.max(i - 1, 0)] ?? p;
    const b = points[Math.min(i + 1, points.length - 1)] ?? p;
    const t = new Vector2(b.x - a.x, b.y - a.y).normalize();
    const nx = -t.y * half;
    const ny = t.x * half;
    pos.push(p.x + nx, p.y + ny, 0, p.x - nx, p.y - ny, 0);
    uvs.push(p.u, 1, p.u, 0);
    if (i > 0) {
      const k = i * 2;
      idx.push(k - 2, k - 1, k, k - 1, k + 1, k);
    }
  });
  const g = new BufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute(pos, 3));
  g.setAttribute("uv", new Float32BufferAttribute(uvs, 2));
  g.setIndex(idx);
  return g;
}

export async function createGpuScope(host: HTMLElement, onLost: () => void): Promise<ScopeView> {
  const { r, name } = await makeRenderer(host, onLost);
  r.domElement.style.position = "absolute";
  r.domElement.style.inset = "0";
  r.domElement.style.width = "100%";
  r.domElement.style.height = "100%";
  r.domElement.style.pointerEvents = "none";
  const scene = new Scene();
  const camera = new OrthographicCamera(0, 1, 1, 0, -1, 1);
  const materials = new Map<string, MeshBasicNodeMaterial>();
  const traceMaterial = (hex: string) => {
    let m = materials.get(hex);
    if (!m) {
      m = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: AdditiveBlending });
      const d = abs(uv().y.sub(0.5)).mul(2); // 0 on the line, 1 at the ribbon edge
      const age = uv().x; // 0 oldest sample, 1 newest
      m.colorNode = mix(color(hex), color("#ffffff"), smoothstep(0.25, 0, d).mul(0.5));
      // Phosphor: a hot core, a soft halo, and older samples fading like a scope's afterglow.
      m.opacityNode = exp(d.mul(d).mul(-9)).add(smoothstep(0.18, 0, d)).mul(mix(float(0.25), float(1), pow(age, float(1.5))));
      materials.set(hex, m);
    }
    return m;
  };
  const gridMaterial = new LineBasicNodeMaterial({ color: new Color("#1d3350") });
  let last: { charts: Chart[]; rows: HTMLElement[] } | null = null;

  const draw = (charts: Chart[], rows: HTMLElement[]) => {
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (!w || !h) return;
    r.setSize(w, h, false);
    camera.right = w;
    camera.top = h;
    camera.updateProjectionMatrix();
    for (const o of [...scene.children]) {
      (o as Mesh).geometry.dispose();
      scene.remove(o);
    }
    const base = host.getBoundingClientRect();
    const grid: number[] = [];
    charts.forEach((chart, i) => {
      const row = rows[i];
      if (!row) return;
      const rr = row.getBoundingClientRect();
      const x0 = rr.left - base.left + 1;
      const cw = rr.width - 2;
      const ch = rr.height - 22;
      const yTop = h - (rr.top - base.top + 20); // GL y grows upward
      const y0 = yTop - ch;
      for (const f of [0.25, 0.5, 0.75]) grid.push(x0, y0 + ch * f, 0, x0 + cw, y0 + ch * f, 0);
      for (const s of chart.series) {
        const n = s.values.length;
        let run: TracePoint[] = [];
        const flush = () => {
          if (run.length > 1) scene.add(new Mesh(ribbon(run, TRACE_WIDTH_PX), traceMaterial(s.color)));
          run = [];
        };
        s.values.forEach((v, j) => {
          if (v === null) return flush(); // a gap stays a gap
          const u = j / Math.max(n - 1, 1); // true age for the shader's old-to-new fade
          run.push({ x: x0 + cw * warpX(j, n), y: y0 + (ch * Math.min(v, chart.max)) / chart.max, u });
        });
        flush();
      }
    });
    const g = new BufferGeometry();
    g.setAttribute("position", new Float32BufferAttribute(grid, 3));
    scene.add(new LineSegments(g, gridMaterial));
    r.render(scene, camera);
  };
  const ro = new ResizeObserver(() => last && draw(last.charts, last.rows));
  ro.observe(host);

  return {
    renderer: name,
    render(charts, rows) {
      last = { charts, rows };
      draw(charts, rows);
    },
    dispose() {
      ro.disconnect();
      r.dispose();
      r.domElement.remove();
    },
  };
}

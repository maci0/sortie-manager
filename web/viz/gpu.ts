/**
 * three.js renderers. WebGPURenderer runs on WebGPU and falls back to its WebGL2 backend by
 * itself; TSL node materials compile for both. When neither initialises, the caller switches
 * to the potato renderers.
 */
import {
  BufferGeometry,
  CircleGeometry,
  Color,
  Float32BufferAttribute,
  Group,
  Line,
  LineBasicNodeMaterial,
  LineSegments,
  Mesh,
  MeshBasicNodeMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Raycaster,
  Scene,
  SphereGeometry,
  Sprite,
  SpriteNodeMaterial,
  Vector2,
  Vector3,
  WebGPURenderer,
  AdditiveBlending,
} from "three/webgpu";
import { abs, atan, color, exp, float, fract, length, mix, pow, smoothstep, time, TWO_PI, uniform, uv } from "three/tsl";
import { CSS2DObject, CSS2DRenderer } from "three/addons/renderers/CSS2DRenderer.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { COLORS, LAMP_COLOR, LINK_OF, layout, type Chart, type Graph, type ScopeView, type TopologyView } from "./model.ts";

const WORLD = 10; // unit layout -> world units
const SWEEP_TURNS_PER_S = 0.06;
const PACKETS_PER_LINK = 3;
const IDLE_PACKET_SPEED = 0.06;
const BUSY_PACKET_SPEED = 0.6;
const TRACE_WIDTH_PX = 10;
const CAMERA_ELEVATION = (74 * Math.PI) / 180; // near top-down: far-side labels stay apart

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

async function makeRenderer(canvasHost: HTMLElement, onLost: () => void): Promise<{ r: WebGPURenderer; name: string }> {
  const r = new WebGPURenderer({ antialias: true, alpha: true });
  await r.init();
  r.setPixelRatio(window.devicePixelRatio);
  r.setClearColor(0x000000, 0);
  r.onDeviceLost = () => onLost();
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

export async function createGpuTopology(host: HTMLElement, onLost: () => void): Promise<TopologyView> {
  const { r, name } = await makeRenderer(host, onLost);
  const labels = new CSS2DRenderer();
  labels.domElement.style.position = "absolute";
  labels.domElement.style.inset = "0";
  labels.domElement.style.pointerEvents = "none";
  host.append(labels.domElement);

  const scene = new Scene();
  const camera = new PerspectiveCamera(40, 1, 0.1, 200);

  const controls = new OrbitControls(camera, r.domElement);
  controls.enableDamping = true;
  controls.maxPolarAngle = Math.PI * 0.45;
  controls.minDistance = 8;
  controls.maxDistance = 80;

  // Radar floor: range rings at the two layout radii and a slow sweep.
  const sweepSpeed = uniform(reducedMotion() ? 0 : SWEEP_TURNS_PER_S);
  const floor = new Mesh(new CircleGeometry(WORLD * 1.05, 128), new MeshBasicNodeMaterial({ transparent: true, depthWrite: false }));
  floor.rotation.x = -Math.PI / 2;
  {
    const p = uv().sub(0.5).mul(2);
    const rr = length(p).mul(1.05);
    const ring = (k: number) => smoothstep(0.012, 0, abs(rr.sub(k)));
    const angle = fract(atan(p.y, p.x).div(TWO_PI).sub(time.mul(sweepSpeed)));
    const trail = pow(angle, float(10)).mul(smoothstep(1.02, 0.9, rr));
    const m = floor.material as MeshBasicNodeMaterial;
    m.colorNode = mix(color(COLORS.rule), color(COLORS.cyan), trail);
    m.opacityNode = ring(0.42).add(ring(0.88)).mul(0.8).add(trail.mul(0.22)).add(smoothstep(1.02, 0.0, rr).mul(0.05));
  }
  scene.add(floor);

  const dyn = new Group();
  scene.add(dyn);
  const picks: Mesh[] = [];
  const packets: { sprite: Sprite; from: Vector3; mid: Vector3; to: Vector3; phase: number; selected: boolean }[] = [];
  let graph: Graph | null = null;
  let pick: ((id: string) => void) | null = null;

  const label = (text: string, cls: string) => {
    const el = document.createElement("div");
    el.className = `topo-label ${cls}`;
    el.textContent = text;
    return new CSS2DObject(el);
  };
  const line = (a: Vector3, b: Vector3, hex: string, opacity: number) => {
    const g = new BufferGeometry().setFromPoints([a, b]);
    const m = new LineBasicNodeMaterial({ color: new Color(hex), transparent: true, opacity });
    return new Line(g, m);
  };

  function rebuild(g: Graph) {
    for (const o of [...dyn.children]) {
      o.traverse((c) => {
        if (c instanceof CSS2DObject) c.element.remove();
        const mesh = c as Mesh;
        mesh.geometry?.dispose?.();
      });
      dyn.remove(o);
    }
    picks.length = 0;
    packets.length = 0;
    const L = layout(g);
    const w = (p: { x: number; y: number }, y = 0) => new Vector3(p.x * WORLD, y, p.y * WORLD);
    const local = w(L.local, 0.3);
    const core = new Mesh(new SphereGeometry(0.35, 24, 16), new MeshBasicNodeMaterial({ color: new Color(COLORS.magenta) }));
    core.position.copy(local);
    const coreGlow = new Sprite(glowMaterial(COLORS.magenta, 0.9));
    coreGlow.scale.setScalar(2.4);
    coreGlow.position.copy(local);
    const coreLabel = label("this computer", "");
    coreLabel.position.set(local.x, local.y - 0.9, local.z);
    dyn.add(core, coreGlow, coreLabel);
    for (const [bname, bp] of L.backends) {
      const b = w(bp, 0.3);
      dyn.add(line(local, b, COLORS.cyan, 0.45));
      const node = new Mesh(new SphereGeometry(0.28, 20, 12), new MeshBasicNodeMaterial({ color: new Color(COLORS.cyan) }));
      node.position.copy(b);
      const bl = label(`${bname} (${LINK_OF[bname.split(" ")[0] ?? bname] ?? "link"})`, "");
      bl.position.lerpVectors(local, b, 0.5); // on its spoke, clear of the machine ring
      dyn.add(node, bl);
      for (const m of g.machines.filter((x) => x.backend === bname)) {
        const mp = w(L.machines.get(m.id) ?? bp, 0.3);
        const sel = m.id === g.selected;
        dyn.add(line(b, mp, sel ? COLORS.magenta : COLORS.rule, sel ? 1 : 0.7));
        const hex = LAMP_COLOR[m.lamp];
        const ball = new Mesh(new SphereGeometry(sel ? 0.34 : 0.24, 20, 12), new MeshBasicNodeMaterial({ color: new Color(hex) }));
        ball.position.copy(mp);
        ball.userData.id = m.id;
        picks.push(ball);
        const halo = new Sprite(glowMaterial(sel ? COLORS.magenta : hex, sel ? 1 : 0.55));
        halo.scale.setScalar(sel ? 2.6 : 1.6);
        halo.position.copy(mp);
        const ml = label(m.label, sel ? "selected" : "");
        ml.position.set(mp.x, mp.y + 0.75, mp.z);
        dyn.add(ball, halo, ml);
        if (m.lamp !== "running") continue;
        // Packets ride this computer -> backend -> machine; the selected machine's speed follows its traffic.
        for (let k = 0; k < PACKETS_PER_LINK; k++) {
          const sprite = new Sprite(glowMaterial(sel ? COLORS.magenta : COLORS.cyan, 0.9));
          sprite.scale.setScalar(sel ? 0.55 : 0.4);
          dyn.add(sprite);
          packets.push({ sprite, from: local, mid: b, to: mp, phase: k / PACKETS_PER_LINK, selected: sel });
        }
      }
    }
  }

  const ro = new ResizeObserver(() => {
    const { clientWidth: cw, clientHeight: ch } = host;
    if (!cw || !ch) return;
    r.setSize(cw, ch, false);
    r.domElement.style.width = "100%";
    r.domElement.style.height = "100%";
    labels.setSize(cw, ch);
    camera.aspect = cw / ch;
    camera.updateProjectionMatrix();
    // Frame the whole radar disc: the tighter of the vertical (foreshortened) and horizontal fits.
    const half = (camera.fov * Math.PI) / 360;
    const radius = WORLD * 1.1;
    const fitV = (radius * Math.sin(CAMERA_ELEVATION)) / Math.tan(half);
    const fitH = radius / Math.tan(Math.atan(Math.tan(half) * camera.aspect));
    const d = Math.max(fitV, fitH) * 1.12;
    camera.position.set(0, d * Math.sin(CAMERA_ELEVATION), d * Math.cos(CAMERA_ELEVATION));
    camera.lookAt(0, 0, 0);
    controls.update();
  });
  ro.observe(host);

  const ray = new Raycaster();
  r.domElement.addEventListener("click", (e) => {
    const b = r.domElement.getBoundingClientRect();
    ray.setFromCamera(new Vector2(((e.clientX - b.left) / b.width) * 2 - 1, -((e.clientY - b.top) / b.height) * 2 + 1), camera);
    const hit = ray.intersectObjects(picks)[0];
    if (hit) pick?.(hit.object.userData.id as string);
  });

  let last = performance.now();
  const travel = new Vector3();
  r.setAnimationLoop((now: number) => {
    const dt = Math.min((now - last) / 1000, 0.1);
    last = now;
    controls.update();
    const still = reducedMotion();
    sweepSpeed.value = still ? 0 : SWEEP_TURNS_PER_S;
    const busy = graph?.activity ?? 0;
    for (const p of packets) {
      if (!still) p.phase = (p.phase + dt * (p.selected ? IDLE_PACKET_SPEED + busy * BUSY_PACKET_SPEED : IDLE_PACKET_SPEED)) % 1;
      const t = p.phase * 2;
      if (t < 1) travel.lerpVectors(p.from, p.mid, t);
      else travel.lerpVectors(p.mid, p.to, t - 1);
      p.sprite.position.copy(travel);
    }
    r.render(scene, camera);
    labels.render(scene, camera);
  });

  return {
    renderer: name,
    render(g) {
      graph = g;
      rebuild(g);
    },
    onPick(cb) {
      pick = cb;
    },
    dispose() {
      r.setAnimationLoop(null);
      ro.disconnect();
      controls.dispose();
      r.dispose();
      r.domElement.remove();
      labels.domElement.remove();
    },
  };
}

/** Trace ribbon: a quad strip TRACE_WIDTH_PX wide; the shader turns it into a glowing line. */
type TracePoint = { x: number; y: number; u: number };

function ribbon(points: TracePoint[]): BufferGeometry {
  const pos: number[] = [];
  const uvs: number[] = [];
  const idx: number[] = [];
  const half = TRACE_WIDTH_PX / 2;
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
          if (run.length > 1) scene.add(new Mesh(ribbon(run), traceMaterial(s.color)));
          run = [];
        };
        s.values.forEach((v, j) => {
          if (v === null) return flush(); // a gap stays a gap
          const u = j / Math.max(n - 1, 1);
          run.push({ x: x0 + cw * u, y: y0 + (ch * Math.min(v, chart.max)) / chart.max, u });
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

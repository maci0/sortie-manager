/** Canvas 2D renderers: no GPU, no animation loop; each draws once per change. */
import { COLORS, LAMP_COLOR, LINK_OF, layout, type Chart, type Graph, type Point, type ScopeView, type TopologyView } from "./model.ts";

const PICK_RADIUS_PX = 14;

function fit(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no 2D canvas context");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

export class PotatoTopology implements TopologyView {
  readonly renderer = "Canvas 2D";
  private readonly canvas = document.createElement("canvas");
  private readonly ro: ResizeObserver;
  private graph: Graph | null = null;
  private screen = new Map<string, Point>();
  private pick: ((id: string) => void) | null = null;

  constructor(host: HTMLElement) {
    host.append(this.canvas);
    this.ro = new ResizeObserver(() => this.graph && this.render(this.graph));
    this.ro.observe(host);
    this.canvas.addEventListener("click", (e) => {
      const r = this.canvas.getBoundingClientRect();
      for (const [id, p] of this.screen) {
        if (Math.hypot(p.x - (e.clientX - r.left), p.y - (e.clientY - r.top)) < PICK_RADIUS_PX) this.pick?.(id);
      }
    });
  }

  onPick(cb: (id: string) => void) {
    this.pick = cb;
  }

  render(g: Graph) {
    this.graph = g;
    const { ctx, w, h } = fit(this.canvas);
    const cx = w / 2;
    const cy = h / 2;
    const s = Math.min(w, h) / 2 - 28;
    const at = (p: Point): Point => ({ x: cx + p.x * s * Math.min(1.6, w / h), y: cy + p.y * s });
    const L = layout(g);
    ctx.clearRect(0, 0, w, h);
    // Range rings, the scope's only ornament.
    ctx.strokeStyle = COLORS.rule;
    ctx.lineWidth = 1;
    for (const r of [0.42, 0.88]) {
      ctx.beginPath();
      ctx.ellipse(cx, cy, r * s * Math.min(1.6, w / h), r * s, 0, 0, 2 * Math.PI);
      ctx.stroke();
    }
    const local = at(L.local);
    this.screen.clear();
    ctx.font = "12px 'B612 Mono', monospace";
    ctx.textBaseline = "middle";
    for (const [name, bp] of L.backends) {
      const b = at(bp);
      ctx.strokeStyle = COLORS.dim;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(local.x, local.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.setLineDash([]);
      for (const m of g.machines.filter((x) => x.backend === name)) {
        const mp = at(L.machines.get(m.id) ?? bp);
        const sel = m.id === g.selected;
        ctx.strokeStyle = sel ? COLORS.magenta : COLORS.rule;
        ctx.lineWidth = sel ? 2 : 1;
        ctx.beginPath();
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(mp.x, mp.y);
        ctx.stroke();
        ctx.lineWidth = 1;
        ctx.fillStyle = LAMP_COLOR[m.lamp];
        ctx.beginPath();
        ctx.arc(mp.x, mp.y, sel ? 7 : 5, 0, 2 * Math.PI);
        ctx.fill();
        if (sel) {
          ctx.strokeStyle = COLORS.magenta;
          ctx.beginPath();
          ctx.arc(mp.x, mp.y, 11, 0, 2 * Math.PI);
          ctx.stroke();
        }
        ctx.fillStyle = sel ? COLORS.magenta : COLORS.text;
        ctx.textAlign = mp.x >= cx ? "left" : "right";
        ctx.fillText(m.label, mp.x + (mp.x >= cx ? 12 : -12), mp.y);
        this.screen.set(m.id, mp);
      }
      ctx.fillStyle = COLORS.night;
      ctx.strokeStyle = COLORS.cyan;
      ctx.beginPath();
      ctx.arc(b.x, b.y, 9, 0, 2 * Math.PI);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = COLORS.cyan;
      ctx.textAlign = "center";
      ctx.fillText(`${name} (${LINK_OF[name.split(" ")[0] ?? name] ?? "link"})`, (local.x + b.x) / 2, (local.y + b.y) / 2 - 10); // on its spoke
    }
    ctx.fillStyle = COLORS.magenta;
    ctx.beginPath();
    ctx.arc(local.x, local.y, 6, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = COLORS.text;
    ctx.textAlign = "center";
    ctx.fillText("this computer", local.x, local.y + 18);
  }

  dispose() {
    this.ro.disconnect();
    this.canvas.remove();
  }
}

export class PotatoScope implements ScopeView {
  readonly renderer = "Canvas 2D";
  private readonly canvas = document.createElement("canvas");

  constructor(host: HTMLElement) {
    host.prepend(this.canvas);
  }

  render(charts: Chart[], rows: HTMLElement[]) {
    const { ctx, w, h } = fit(this.canvas);
    ctx.clearRect(0, 0, w, h);
    const base = this.canvas.getBoundingClientRect();
    charts.forEach((chart, i) => {
      const row = rows[i];
      if (!row) return;
      const r = row.getBoundingClientRect();
      const x0 = r.left - base.left + 1;
      const y0 = r.top - base.top + 20;
      const cw = r.width - 2;
      const ch = r.height - 22;
      ctx.strokeStyle = "#1d3350";
      ctx.lineWidth = 1;
      for (const f of [0.25, 0.5, 0.75]) {
        ctx.beginPath();
        ctx.moveTo(x0, y0 + ch * f);
        ctx.lineTo(x0 + cw, y0 + ch * f);
        ctx.stroke();
      }
      for (const s of chart.series) {
        const n = s.values.length;
        // Two strokes, wide and faint under thin and bright, stand in for the GPU glow.
        for (const [width, alpha] of [[5, 0.18], [1.5, 1]] as const) {
          ctx.strokeStyle = s.color;
          ctx.globalAlpha = alpha;
          ctx.lineWidth = width;
          ctx.lineJoin = "round";
          ctx.beginPath();
          let pen = false;
          s.values.forEach((v, j) => {
            if (v === null) {
              pen = false; // a gap stays a gap
              return;
            }
            const x = x0 + (cw * j) / Math.max(n - 1, 1);
            const y = y0 + ch - (ch * Math.min(v, chart.max)) / chart.max;
            if (pen) ctx.lineTo(x, y);
            else ctx.moveTo(x, y);
            pen = true;
          });
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }
    });
  }

  dispose() {
    this.canvas.remove();
  }
}

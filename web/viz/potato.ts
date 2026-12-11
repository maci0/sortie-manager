/** Canvas 2D renderers: no GPU, no animation loop; each draws once per change. */
import { COLORS, LAMP_COLOR, dotRadius, groupByBackend, hubCaption, layout, pickMachine, warpX, type Chart, type Graph, type Layout, type Point, type ScopeView, type TopologyView } from "./model.ts";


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
  private layout: Layout | null = null;
  private pick: ((id: string) => void) | null = null;
  private focused: string | null = null;

  constructor(host: HTMLElement) {
    host.append(this.canvas);
    this.ro = new ResizeObserver(() => this.graph && this.render(this.graph));
    this.ro.observe(host);
    this.canvas.addEventListener("click", (e) => {
      const r = this.canvas.getBoundingClientRect();
      const id = this.layout && pickMachine(this.layout, e.clientX - r.left, e.clientY - r.top);
      if (id) this.pick?.(id);
    });
  }

  onPick(cb: (id: string) => void) {
    this.pick = cb;
  }

  onFocus(id: string | null) {
    if (this.focused === id) return;
    this.focused = id;
    if (this.graph) this.render(this.graph);
  }

  render(g: Graph) {
    this.graph = g;
    const { ctx, w, h } = fit(this.canvas);
    const L = layout(g, w, h);
    this.layout = L;
    ctx.clearRect(0, 0, w, h);
    ctx.font = "12px 'B612 Mono', monospace";
    ctx.textBaseline = "middle";
    const curve = (a: Point, b: Point) => {
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      const mx = (a.x + b.x) / 2;
      ctx.bezierCurveTo(mx, a.y, mx, b.y, b.x, b.y);
      ctx.stroke();
    };
    const dense = L.cell !== null;
    const dot = dotRadius(L);
    const byBackend = groupByBackend(g.machines);
    for (const [name, b] of L.backends) {
      const ms = byBackend.get(name) ?? [];
      const onRoute = ms.some((m) => m.id === g.selected);
      ctx.strokeStyle = onRoute ? COLORS.magenta : COLORS.cyan;
      ctx.globalAlpha = onRoute ? 1 : 0.5;
      ctx.lineWidth = onRoute ? 2 : 1.25;
      curve(L.local, b);
      ctx.globalAlpha = 1;
      for (const m of ms) {
        const mp = L.machines.get(m.id) ?? b;
        const sel = m.id === g.selected;
        if (!dense || sel) {
          ctx.strokeStyle = sel ? COLORS.magenta : COLORS.rule;
          ctx.lineWidth = sel ? 2 : 1.25;
          curve(b, mp);
        }
        ctx.fillStyle = LAMP_COLOR[m.lamp];
        ctx.beginPath();
        ctx.arc(mp.x, mp.y, sel ? dot * 1.3 : dot, 0, 2 * Math.PI);
        ctx.fill();
        if (m.id === this.focused) {
          ctx.strokeStyle = COLORS.amber;
          ctx.lineWidth = 2;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.arc(mp.x, mp.y, dot * 2.2 + 4, 0, 2 * Math.PI);
          ctx.stroke();
          ctx.setLineDash([]);
        }
        if (sel) {
          ctx.strokeStyle = COLORS.magenta;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(mp.x, mp.y, dot * 2.2, 0, 2 * Math.PI);
          ctx.stroke();
        }
        if (dense) continue; // Show names on hover to save grid space.
        ctx.fillStyle = sel ? COLORS.magenta : COLORS.text;
        ctx.textAlign = "left";
        ctx.fillText(m.label, mp.x + 16, mp.y);
        ctx.fillStyle = COLORS.dim;
        ctx.fillText(m.detail, mp.x + 16 + ctx.measureText(`${m.label} `).width, mp.y);
      }
      ctx.lineWidth = 1.5;
      ctx.fillStyle = COLORS.night;
      ctx.strokeStyle = COLORS.cyan;
      ctx.beginPath();
      ctx.arc(b.x, b.y, 9, 0, 2 * Math.PI);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = COLORS.cyan;
      if (dense) {
        ctx.textAlign = "right";
        ctx.fillText(`${name} · ${ms.length}`, b.x - 16, b.y);
        continue;
      }
      ctx.textAlign = "center";
      ctx.fillText(name, b.x, b.y - 20);
      ctx.fillStyle = COLORS.dim;
      ctx.fillText(hubCaption(name, ms.length), b.x, b.y + 21);
    }
    ctx.fillStyle = COLORS.magenta;
    ctx.beginPath();
    ctx.arc(L.local.x, L.local.y, 7, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillStyle = COLORS.text;
    ctx.textAlign = "center";
    ctx.fillText("this computer", L.local.x, L.local.y + 22);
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
      ctx.strokeStyle = COLORS.grid;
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
            const x = x0 + cw * warpX(j, n);
            const y = y0 + ch - (ch * Math.min(Math.max(v, 0), chart.max)) / chart.max;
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

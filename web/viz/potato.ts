/** Canvas 2D renderers: no GPU, no animation loop; each draws once per change. */
import { COLORS, LAMP_COLOR, chartScale, dotRadius, hubCaption, layout, pickMachine, warpRow, type Chart, type Graph, type Layout, type Point, type ScopeView, type TopologyView } from "./model.ts";

/** Full-circle end angle for ctx.arc, hoisted out of the per-dot calls. */
const TAU = 2 * Math.PI;

/** Capped, finite canvas scale: a non-finite or non-positive `devicePixelRatio` reads as 1, never as a bitmap size. */
export function canvasScale(): number {
  const dpr = window.devicePixelRatio;
  return Number.isFinite(dpr) && dpr > 0 ? Math.min(dpr, MAX_CANVAS_SCALE) : 1;
}

/** Above this, extra device pixels cost fill rate and show no detail in lines (the GPU path caps at 2 too). */
const MAX_CANVAS_SCALE = 2;

function fit(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } | null {
  const dpr = canvasScale();
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  // A zero-size drawable: keep the last bitmap and picture; the ResizeObserver redraws at the next real size.
  // Non-finite sizes hold the picture too (`!NaN` is true, but `NaN <= 0` checks and `Math.round(NaN)` would poison the bitmap).
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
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
      // Layout points are CSS pixels (layout() runs on clientWidth/Height, drawn under the dpr
      // transform): pick in the same unit. Scaling by the bitmap ratio aims at the wrong machine
      // on scaled displays; GPU topology picks in CSS pixels for the same reason.
      const r = this.canvas.getBoundingClientRect();
      const id = this.layout && pickMachine(this.layout, e.clientX - r.left, e.clientY - r.top);
      if (id) this.pick?.(id);
    });
  }

  onPick(cb: (id: string) => void): void {
    this.pick = cb;
  }

  onFocus(id: string | null): void {
    if (this.focused === id) return;
    this.focused = id;
    if (this.graph) this.render(this.graph);
  }

  render(g: Graph, passed?: Layout): void {
    this.graph = g;
    const fitted = fit(this.canvas);
    if (!fitted) return;
    const { ctx, w, h } = fitted;
    // A caller-passed layout is `layout(g, w, h)` at this size, so it draws identically and
    // carries the groups it placed; without one, computing it here does the same single pass.
    const L = passed ?? layout(g, w, h);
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
    for (const [name, b] of L.backends) {
      const ms = L.groups.get(name) ?? [];
      const onRoute = ms.some((m) => m.id === g.selected);
      ctx.strokeStyle = onRoute ? COLORS.magenta : COLORS.cyan;
      ctx.globalAlpha = onRoute ? 1 : 0.5;
      ctx.lineWidth = onRoute ? 2 : 1.25;
      curve(L.local, b);
      ctx.globalAlpha = 1;
      // In packed grids only the first dot in each row needs a connector.
      const firstX = ms.length ? L.machines.get(ms[0]!.id)?.x : undefined;
      for (const m of ms) {
        const mp = L.machines.get(m.id) ?? b;
        const sel = m.id === g.selected;
        if (!dense || sel) {
          ctx.strokeStyle = sel ? COLORS.magenta : COLORS.rule;
          ctx.lineWidth = sel ? 2 : 1.25;
          curve(b, mp);
        } else if (mp.x === firstX) {
          ctx.strokeStyle = COLORS.rule;
          ctx.globalAlpha = 0.5;
          ctx.lineWidth = 1;
          curve(b, mp);
          ctx.globalAlpha = 1;
        }
        ctx.fillStyle = LAMP_COLOR[m.lamp];
        ctx.beginPath();
        ctx.arc(mp.x, mp.y, sel ? dot * 1.3 : dot, 0, TAU);
        ctx.fill();
        if (m.id === this.focused) {
          ctx.strokeStyle = COLORS.amber;
          ctx.lineWidth = 2;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.arc(mp.x, mp.y, dot * 2.2 + 4, 0, TAU);
          ctx.stroke();
          ctx.setLineDash([]);
        }
        if (sel) {
          ctx.strokeStyle = COLORS.magenta;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(mp.x, mp.y, dot * 2.2, 0, TAU);
          ctx.stroke();
        }
        if (dense) continue; // Show names on hover to save grid space.
        ctx.fillStyle = sel ? COLORS.magenta : COLORS.text;
        ctx.textAlign = "left";
        // `mp.x + 16` is this machine's label start, written for the label and reused for its detail.
        const labelX = mp.x + 16;
        ctx.fillText(m.label, labelX, mp.y);
        ctx.fillStyle = COLORS.dim;
        ctx.fillText(m.detail, labelX + ctx.measureText(`${m.label} `).width, mp.y);
      }
      ctx.lineWidth = 1.5;
      ctx.fillStyle = COLORS.night;
      ctx.strokeStyle = COLORS.cyan;
      ctx.beginPath();
      ctx.arc(b.x, b.y, 9, 0, TAU);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = COLORS.cyan;
      if (dense) {
        ctx.textAlign = "right";
        const caption = `${name} · ${ms.length}`;
        const width = Math.min(ctx.measureText(caption).width, Math.max(1, b.x - 16 - L.local.x * 2));
        ctx.clearRect(b.x - width - 20, b.y - 8, width + 8, 16);
        ctx.fillText(caption, b.x - 16, b.y, width);
        continue;
      }
      ctx.textAlign = "center";
      ctx.fillText(name, b.x, b.y - 20);
      ctx.fillStyle = COLORS.dim;
      ctx.fillText(hubCaption(name, ms.length), b.x, b.y + 21);
    }
    ctx.fillStyle = COLORS.magenta;
    ctx.beginPath();
    ctx.arc(L.local.x, L.local.y, 7, 0, TAU);
    ctx.fill();
    ctx.fillStyle = COLORS.text;
    ctx.textAlign = "center";
    ctx.fillText(L.local.x < 70 ? "local" : "this computer", L.local.x, L.local.y + 22);
  }

  dispose(): void {
    this.ro.disconnect();
    this.canvas.remove();
  }
}

export class PotatoScope implements ScopeView {
  readonly renderer = "Canvas 2D";
  private readonly canvas = document.createElement("canvas");
  private readonly ro: ResizeObserver;
  private last: { charts: Chart[]; rows: HTMLElement[] } | null = null;

  constructor(host: HTMLElement) {
    host.prepend(this.canvas);
    this.ro = new ResizeObserver(() => {
      if (this.last) this.render(this.last.charts, this.last.rows);
      else fit(this.canvas); // a display-scale change alone re-sizes the bitmap
    });
    this.ro.observe(host);
  }

  render(charts: Chart[], rows: HTMLElement[]): void {
    this.last = { charts, rows };
    const fitted = fit(this.canvas);
    if (!fitted) return;
    const { ctx, w, h } = fitted;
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
      const scale = chartScale(chart.max);
      if (!Number.isFinite(cw) || !Number.isFinite(ch) || cw <= 0 || ch <= 0) return; // a collapsed row has no drawable range; the grid still belongs to its box only when it does
      if (!Number.isFinite(x0) || !Number.isFinite(y0)) return; // non-finite row geometry names no drawable box (as the GPU scope guards)
      ctx.strokeStyle = COLORS.grid;
      ctx.lineWidth = 1;
      for (const f of [0.25, 0.5, 0.75]) {
        ctx.beginPath();
        ctx.moveTo(x0, y0 + ch * f);
        ctx.lineTo(x0 + cw, y0 + ch * f);
        ctx.stroke();
      }
      if (!scale) return; // the grid stays, the trace is skipped: a bad max would invert it (as the GPU scope does)
      for (const s of chart.series) {
        const n = s.values.length;
        const chartMax = chart.max;
        // y0 + ch hoisted per series: the per-sample form already evaluated left-to-right
        // as (y0 + ch) - term, so the precomputed base is the same add, done once.
        const yBase = y0 + ch;
        const xs = warpRow(n); // one warp per sample per draw; dots and the stroke below share it
        // A run of one finite sample draws nothing as a stroke; it still gets its dot, as the
        // GPU scope flushes a lone run to a disc. Per run, not per array: pad() front-pads a
        // fresh stream with nulls, so judging by the whole array length lost the first dot.
        for (let j = 0; j < n; j++) {
          const v = s.values[j]!;
          if (v === null || !Number.isFinite(v)) continue;
          const prev = j > 0 ? s.values[j - 1] : null;
          const next = j + 1 < n ? s.values[j + 1] : null;
          if ((prev === null || prev === undefined || !Number.isFinite(prev)) && (next === null || next === undefined || !Number.isFinite(next))) {
            ctx.fillStyle = s.color;
            ctx.globalAlpha = 1;
            ctx.beginPath();
            ctx.arc(x0 + cw * xs[j]!, yBase - ch * (Math.min(Math.max(v, 0), scale) / scale), 2.5, 0, TAU);
            ctx.fill();
          }
        }
        // One flat stroke, as the GPU trace: no second wide faint pass.
        ctx.strokeStyle = s.color;
        ctx.globalAlpha = 1;
        ctx.lineWidth = 1.5;
        ctx.lineJoin = "round";
        ctx.beginPath();
        let pen = false;
        // Plain index loop, not forEach: no per-sample closure call in the scope's per-sample loop.
        // x/y expressions stay verbatim; only the frame-constant chart.max load is hoisted.
        for (let j = 0; j < n; j++) {
          const v = s.values[j]!;
          if (v === null || !Number.isFinite(v)) {
            pen = false; // a gap stays a gap; a non-finite sample would put the pen at NaN and vanish the rest of the stroke
            continue;
          }
          const x = x0 + cw * xs[j]!;
          const y = yBase - ch * (Math.min(Math.max(v, 0), chartMax) / chartMax);
          if (pen) ctx.lineTo(x, y);
          else ctx.moveTo(x, y);
          pen = true;
        }
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    });
  }

  dispose(): void {
    this.ro.disconnect();
    this.canvas.remove();
  }
}

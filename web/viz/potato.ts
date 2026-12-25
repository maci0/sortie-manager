import { defined } from "../../defined.ts";
/** Canvas 2D renderers: no GPU, no animation loop; each draws once per change. */
import { COLORS, HUB_HALF_PX, HUB_STROKE_PX, LABEL_GAP_PX, LAMP_COLOR, LINK_PX, canvasScale, chartScale, dotRadius, routeCaption, layout, pickMachine, scopeHeaderInset, warpRow, watchScale, type Chart, type Graph, type Layout, type Point, type ScopeView, type TopologyView } from "./model.ts";

/** Square plate path centred on (x, y) with the given half-extent: every cockpit
 *  corner is square, so canvas marks are plates, not circles. Callers fill or stroke. */
function plate(ctx: CanvasRenderingContext2D, x: number, y: number, half: number): void {
  ctx.beginPath();
  ctx.rect(x - half, y - half, half * 2, half * 2);
}

/** Forced colors do not reach a canvas: the plate behind it and the names over it keep the same palette. */
const keepPalette = (host: HTMLElement) => host.style.setProperty("forced-color-adjust", "none");

/** Half-extent of a lone-sample plate. */
const SAMPLE_HALF_PX = 2.5;
/** Gap between a lone-sample plate and the plot edges, so the frame's rounded corner does not cut the plate. */
const SAMPLE_CLEAR_PX = 2;
/** Centre of a lone-sample plate, moved only as far as keeps it SAMPLE_CLEAR_PX inside lo..hi; a span too small for it centres it. */
function insidePlot(centre: number, lo: number, hi: number): number {
  const inset = Math.min(SAMPLE_HALF_PX + SAMPLE_CLEAR_PX, (hi - lo) / 2);
  return Math.min(Math.max(centre, lo + inset), hi - inset);
}

/** Sizes the bitmap and starts an empty picture on it. */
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
  // Opaque, as the GPU views clear: print drops the panel color behind the canvas, and names and traces are near-white.
  ctx.fillStyle = COLORS.night;
  ctx.fillRect(0, 0, w, h);
  return { ctx, w, h };
}

export class PotatoTopology implements TopologyView {
  readonly renderer = "Canvas 2D";
  private readonly canvas = (() => { const c = document.createElement("canvas"); c.setAttribute("aria-hidden", "true"); c.setAttribute("focusable", "false"); c.tabIndex = -1; return c; })();
  private readonly ro: ResizeObserver;
  private readonly unwatchScale: () => void;
  private graph: Graph | null = null;
  private layout: Layout | null = null;
  private pick: ((id: string) => void) | null = null;
  private focused: string | null = null;

  constructor(host: HTMLElement) {
    keepPalette(host);
    host.append(this.canvas);
    this.ro = new ResizeObserver(() => this.graph && this.render(this.graph));
    this.ro.observe(host);
    this.unwatchScale = watchScale(() => this.graph && this.render(this.graph));
    this.canvas.addEventListener("click", (e) => {
      // Pick in CSS pixels like GPU topology. layout() uses clientWidth/Height under the dpr
      // transform. Scaling by bitmap ratio selects the wrong machine on scaled displays.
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
    ctx.textBaseline = "middle";
    const curve = (a: Point, b: Point) => {
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      const mx = a.x / 2 + b.x / 2;
      ctx.bezierCurveTo(mx, a.y, mx, b.y, b.x, b.y);
      ctx.stroke();
    };
    // Label sizes on the cockpit scale, like the GPU renderer's DOM labels: machines --step--1
    // (`.topo-label`, 0.8125rem = 13px), hubs --step--2 (`.topo-label.hub`, 0.75rem = 12px).
    const dense = L.cell !== null;
    const dot = dotRadius(L);
    // Connectors, then outlines, then squares, the GPU scene's depth order: a route crossing a
    // packed row must not strike through the state colors of the machines in front of it.
    for (const [name, b] of L.backends) {
      const ms = L.groups.get(name) ?? [];
      // In packed grids only the first dot in each row needs a connector.
      const firstX = ms.length ? L.machines.get(defined(ms[0]).id)?.x : undefined;
      for (const m of ms) {
        const mp = L.machines.get(m.id) ?? b;
        const sel = m.id === g.selected;
        if (!dense || sel) {
          ctx.strokeStyle = sel ? COLORS.route : COLORS.rule;
          ctx.lineWidth = sel ? LINK_PX.route : LINK_PX.link;
          curve(b, mp);
        } else if (mp.x === firstX) {
          ctx.strokeStyle = COLORS.ruleFaint;
          ctx.lineWidth = LINK_PX.dense;
          curve(b, mp);
        }
      }
    }
    // Packed neighbours' outlines overlap, across hubs too: the selected one goes on top.
    ctx.fillStyle = COLORS.night;
    const focus = this.focused === null ? undefined : L.machines.get(this.focused);
    if (focus) {
      ctx.strokeStyle = COLORS.amber;
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 3]);
      plate(ctx, focus.x, focus.y, dot * 2.2 + 4);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);
    }
    const selected = g.selected === null ? undefined : L.machines.get(g.selected);
    if (selected) {
      ctx.strokeStyle = COLORS.route;
      ctx.lineWidth = 1.5;
      plate(ctx, selected.x, selected.y, dot * 2.2);
      ctx.fill();
      ctx.stroke();
    }
    for (const [name, b] of L.backends) {
      const ms = L.groups.get(name) ?? [];
      ctx.font = `${13 * L.text}px 'B612', system-ui, sans-serif`;
      for (const m of ms) {
        const mp = L.machines.get(m.id) ?? b;
        const sel = m.id === g.selected;
        ctx.fillStyle = LAMP_COLOR[m.lamp];
        plate(ctx, mp.x, mp.y, sel ? dot * 1.3 : dot);
        ctx.fill();
        if (dense) continue; // Show names on hover to save grid space.
        ctx.fillStyle = sel ? COLORS.route : COLORS.text;
        ctx.textAlign = "left";
        const labelX = mp.x + LABEL_GAP_PX;
        const avail = Math.max(1, w - labelX - 8);
        ctx.fillText(m.label, labelX, mp.y, avail);
        const detailX = labelX + Math.min(avail, ctx.measureText(`${m.label} `).width);
        if (w - detailX - 8 > 12) {
          ctx.fillStyle = COLORS.dim;
          ctx.fillText(m.detail, detailX, mp.y, Math.max(1, w - detailX - 8));
        }
      }
      ctx.lineWidth = HUB_STROKE_PX;
      ctx.fillStyle = COLORS.night;
      ctx.strokeStyle = COLORS.cyan;
      plate(ctx, b.x, b.y, HUB_HALF_PX);
      ctx.fill();
      ctx.stroke();
      ctx.font = `${12 * L.text}px 'B612', system-ui, sans-serif`;
      ctx.fillStyle = COLORS.dim;
      ctx.textAlign = "right";
      const room = b.x % L.stack;
      ctx.fillText(routeCaption(name, ms, (room - 40) / L.text), b.x - LABEL_GAP_PX, b.y, Math.max(1, room - LABEL_GAP_PX - 12));
    }
  }

  dispose(): void {
    this.ro.disconnect();
    this.unwatchScale();
    this.canvas.remove();
  }
}

export class PotatoScope implements ScopeView {
  readonly renderer = "Canvas 2D";
  private readonly canvas = (() => { const c = document.createElement("canvas"); c.setAttribute("aria-hidden", "true"); c.setAttribute("focusable", "false"); c.tabIndex = -1; return c; })();
  private readonly ro: ResizeObserver;
  private readonly unwatchScale: () => void;
  private last: { charts: Chart[]; rows: HTMLElement[] } | null = null;

  constructor(host: HTMLElement) {
    keepPalette(host);
    host.prepend(this.canvas);
    this.ro = new ResizeObserver(() => {
      if (this.last) this.render(this.last.charts, this.last.rows);
      else fit(this.canvas); // a display-scale change alone re-sizes the bitmap
    });
    this.ro.observe(host);
    this.unwatchScale = watchScale(() => {
      if (this.last) this.render(this.last.charts, this.last.rows);
      else fit(this.canvas);
    });
  }

  render(charts: Chart[], rows: HTMLElement[]): void {
    this.last = { charts, rows };
    const fitted = fit(this.canvas);
    if (!fitted) return;
    const { ctx } = fitted;
    const base = this.canvas.getBoundingClientRect();
    charts.forEach((chart, i) => {
      const row = rows[i];
      if (!row) return;
      const r = row.getBoundingClientRect();
      const head = scopeHeaderInset(row, r.top);
      const x0 = r.left - base.left + 1;
      const y0 = r.top - base.top + head;
      const cw = r.width - 2;
      const ch = r.height - head - 2;
      const scale = chartScale(chart.max);
      if (!Number.isFinite(cw) || !Number.isFinite(ch) || cw <= 0 || ch <= 0) return; // a collapsed row has no drawable range; the grid still belongs to its box only when it does
      if (!Number.isFinite(x0) || !Number.isFinite(y0)) return; // non-finite row geometry names no drawable box (as the GPU scope guards)
      ctx.strokeStyle = COLORS.gridline;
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
        const xs = warpRow(n); // one warp per sample per draw; plates and the stroke below share it
        // A run of one finite sample draws nothing as a stroke; it still gets its plate, as the
        // GPU scope flushes a lone run to a plate. Per run, not per array: pad() front-pads a
        // fresh stream with nulls, so judging by the whole array length lost the first plate.
        for (let j = 0; j < n; j++) {
          const v = s.values[j];
          if (v === null || v === undefined || !Number.isFinite(v)) continue;
          const prev = j > 0 ? s.values[j - 1] : null;
          const next = j + 1 < n ? s.values[j + 1] : null;
          if ((prev === null || prev === undefined || !Number.isFinite(prev)) && (next === null || next === undefined || !Number.isFinite(next))) {
            ctx.fillStyle = s.color;
            ctx.globalAlpha = 1;
            plate(ctx, insidePlot(x0 + cw * defined(xs[j]), x0, x0 + cw), insidePlot(yBase - ch * (Math.min(Math.max(v, 0), scale) / scale), y0, yBase), SAMPLE_HALF_PX);
            ctx.fill();
          }
        }
        // One flat stroke, as the GPU trace: no second wide faint pass.
        ctx.strokeStyle = s.color;
        ctx.globalAlpha = 1;
        ctx.lineWidth = 1.5;
        ctx.lineJoin = "miter";
        ctx.beginPath();
        let pen = false;
        // Plain index loop, not forEach: no per-sample closure call in the scope's per-sample loop.
        // x/y expressions stay verbatim; only the frame-constant chart.max load is hoisted.
        for (let j = 0; j < n; j++) {
          const v = s.values[j];
          if (v === null || v === undefined || !Number.isFinite(v)) {
            pen = false; // a gap stays a gap; a non-finite sample would put the pen at NaN and vanish the rest of the stroke
            continue;
          }
          const x = x0 + cw * defined(xs[j]);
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
    this.unwatchScale();
    this.canvas.remove();
  }
}

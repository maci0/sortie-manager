import { defined } from "../../defined.ts";
/** Canvas 2D renderers: no GPU, no animation loop; each draws once per change. */
import { COLORS, LAMP_COLOR, chartScale, dotRadius, routeCaption, layout, pickMachine, warpRow, type Chart, type Graph, type Layout, type Point, type ScopeView, type TopologyView } from "./model.ts";

/** Square plate path centred on (x, y) with the given half-extent: every cockpit
 *  corner is square, so canvas marks are plates, not circles. Callers fill or stroke. */
function plate(ctx: CanvasRenderingContext2D, x: number, y: number, half: number): void {
  ctx.beginPath();
  ctx.rect(x - half, y - half, half * 2, half * 2);
}

/** Capped, finite canvas scale: a non-finite or non-positive `devicePixelRatio` reads as 1, never as a bitmap size. */
export function canvasScale(): number {
  const dpr = window.devicePixelRatio;
  return Number.isFinite(dpr) && dpr > 0 ? Math.min(dpr, MAX_CANVAS_SCALE) : 1;
}

/** Above this, extra device pixels cost fill rate and show no detail in lines (the GPU path caps at 2 too). */
const MAX_CANVAS_SCALE = 2;

/**
 * Redraw `draw` when the device-pixel ratio changes: moving the window across displays or zooming
 * at the same CSS size fires no ResizeObserver, so the bitmap keeps the old scale (stretched soft
 * or clipped) until the next data redraw. The watcher subscribes to a resolution media query at the
 * current capped scale; on change it re-subscribes at the new scale and redraws. The GPU path polls
 * its ratio per frame the same way (`appliedRatio` in gpu.ts); this is the potato counterpart, so
 * the two paths cannot disagree on when a scale change repaints. Returns the unsubscribe.
 */
export function watchScale(draw: () => void): () => void {
  if (typeof matchMedia !== "function") return () => {};
  let disposed = false;
  let query: MediaQueryList | null = null;
  const onChange = () => {
    if (disposed) return;
    query?.removeEventListener("change", onChange);
    subscribe();
    draw();
  };
  const subscribe = () => {
    // The raw ratio names the query (the capped scale only sizes the bitmap), so a move between
    // two displays both above the cap still fires instead of matching neither.
    const dpr = window.devicePixelRatio;
    query = matchMedia(`(resolution: ${Number.isFinite(dpr) && dpr > 0 ? dpr : 1}dppx)`);
    query.addEventListener("change", onChange);
  };
  subscribe();
  return () => {
    disposed = true;
    query?.removeEventListener("change", onChange);
  };
}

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
  private readonly canvas = (() => { const c = document.createElement("canvas"); c.setAttribute("aria-hidden", "true"); c.setAttribute("focusable", "false"); c.tabIndex = -1; return c; })();
  private readonly ro: ResizeObserver;
  private readonly unwatchScale: () => void;
  private graph: Graph | null = null;
  private layout: Layout | null = null;
  private pick: ((id: string) => void) | null = null;
  private focused: string | null = null;

  constructor(host: HTMLElement) {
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
    ctx.clearRect(0, 0, w, h);
    // Label face on the cockpit scale: --step--1 (0.8125rem = 13px) in the pinned mono, like the
    // GPU renderer's DOM labels (`.topo-label`), not a raw canvas default size.
    ctx.font = "13px 'B612 Mono', monospace";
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
      // In packed grids only the first dot in each row needs a connector.
      const firstX = ms.length ? L.machines.get(defined(ms[0]).id)?.x : undefined;
      for (const m of ms) {
        const mp = L.machines.get(m.id) ?? b;
        const sel = m.id === g.selected;
        if (!dense || sel) {
          ctx.strokeStyle = sel ? COLORS.route : COLORS.rule;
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
        plate(ctx, mp.x, mp.y, sel ? dot * 1.3 : dot);
        ctx.fill();
        if (m.id === this.focused) {
          ctx.strokeStyle = COLORS.amber;
          ctx.lineWidth = 2;
          ctx.setLineDash([4, 3]);
          plate(ctx, mp.x, mp.y, dot * 2.2 + 4);
          ctx.stroke();
          ctx.setLineDash([]);
        }
        if (sel) {
          ctx.strokeStyle = COLORS.route;
          ctx.lineWidth = 1.5;
          plate(ctx, mp.x, mp.y, dot * 2.2);
          ctx.stroke();
        }
        if (dense) continue; // Show names on hover to save grid space.
        ctx.fillStyle = sel ? COLORS.route : COLORS.text;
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
      plate(ctx, b.x, b.y, 9);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = COLORS.cyan;
      ctx.textAlign = "right";
      ctx.fillText(routeCaption(name, ms, b.x - 40), b.x - 16, b.y, Math.max(1, b.x - 28));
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
        const xs = warpRow(n); // one warp per sample per draw; plates and the stroke below share it
        // A run of one finite sample draws nothing as a stroke; it still gets its plate, as the
        // GPU scope flushes a lone run to a plate. Per run, not per array: pad() front-pads a
        // fresh stream with nulls, so judging by the whole array length lost the first plate.
        for (let j = 0; j < n; j++) {
          const v = s.values[j];
          if (v == null || !Number.isFinite(v)) continue;
          const prev = j > 0 ? s.values[j - 1] : null;
          const next = j + 1 < n ? s.values[j + 1] : null;
          if ((prev === null || prev === undefined || !Number.isFinite(prev)) && (next === null || next === undefined || !Number.isFinite(next))) {
            ctx.fillStyle = s.color;
            ctx.globalAlpha = 1;
            plate(ctx, x0 + cw * defined(xs[j]), yBase - ch * (Math.min(Math.max(v, 0), scale) / scale), 2.5);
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
          if (v == null || !Number.isFinite(v)) {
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

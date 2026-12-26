import { defined } from "../../defined.ts";
/** Canvas 2D renderers: no GPU, no animation loop; each draws once per change. */
import { el } from "../dom.ts";
import { band, onPaper, packet, picture, type Layout, type Shape, type TopologyView } from "./flow.ts";
import { COLORS, canvasScale, isWin2k, THEME_CHANGE_EVENT, watchScale, WIN2K_SCOPE, type Chart, type Graph, type ScopeView } from "./model.ts";
import { MITER_LIMIT, TRACE_PX, traces } from "./trace.ts";

/** Forced colors do not reach a canvas: the plate behind it and the names over it keep the same palette. */
const keepPalette = (host: HTMLElement) => host.style.setProperty("forced-color-adjust", "none");
const makeCanvas = (): HTMLCanvasElement => {
  const c = el("canvas", { "aria-hidden": "true", tabIndex: -1 });
  c.setAttribute("focusable", "false");
  return c;
};

/** Sizes the bitmap and starts an empty picture on it. */
function fit(canvas: HTMLCanvasElement, bg: string = COLORS.night): { ctx: CanvasRenderingContext2D; w: number; h: number } | null {
  const dpr = canvasScale();
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  // A size of zero, or one that is not finite, keeps the last bitmap: the next real size draws again.
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no 2D canvas context");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  // Opaque, as the GPU views clear: print drops the panel color behind the canvas, and names and traces are near-white.
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);
  return { ctx, w, h };
}

function fill(ctx: CanvasRenderingContext2D, { c, p, strip }: Shape): void {
  ctx.fillStyle = c;
  ctx.beginPath();
  const n = p.length / 2;
  // A band goes out along its left points and back along the right ones.
  for (let i = 0; i < n; i++) {
    const k = strip ? (i < n / 2 ? i * 2 : (n - i) * 2 - 1) : i;
    ctx.lineTo(defined(p[k * 2]), defined(p[k * 2 + 1]));
  }
  ctx.fill();
}

export class PotatoTopology implements TopologyView {
  readonly renderer = "Canvas 2D";
  private readonly canvas = makeCanvas();
  private readonly unwatchScale: () => void;
  private readonly onVisible = () => { if (document.hidden !== true && this.dirty) this.draw(); };
  private readonly hasDocEvents = typeof document.addEventListener === "function";
  private drawn: { graph: Graph; L: Layout } | null = null;
  private traced: string | null = null;
  private dirty = false;

  constructor(host: HTMLElement) {
    keepPalette(host);
    host.prepend(this.canvas);
    this.unwatchScale = watchScale(() => this.draw());
    if (this.hasDocEvents) document.addEventListener("visibilitychange", this.onVisible);
  }

  onFocus(id: string | null): void {
    if (this.traced === id) return;
    this.traced = id;
    this.draw();
  }

  render(graph: Graph, L: Layout): void {
    if (this.drawn?.L === L && this.drawn.graph.selected === graph.selected) return; // a telemetry tick changes only the traffic of the open machine
    this.drawn = { graph, L };
    this.draw();
  }

  private draw(): void {
    if (!this.drawn) return;
    if (document.hidden === true) { this.dirty = true; return; }
    const fitted = fit(this.canvas);
    if (!fitted) return;
    this.dirty = false;
    const { ctx } = fitted;
    const { under, climbs, tops, traffic, routes, over } = picture(this.drawn.L, this.drawn.graph, this.traced);
    for (const s of under) fill(ctx, s);
    for (const s of climbs) fill(ctx, s);
    for (const s of tops) fill(ctx, s);
    // Still, one mark per review: as many as the moving map shows.
    for (const t of traffic) for (let i = 0; i < t.n; i++) fill(ctx, { c: COLORS.trace3, p: packet(t, (i + 0.5) / t.n) });
    for (const r of routes) fill(ctx, { c: COLORS.route, p: band(r.points, r.w), strip: true });
    for (const s of over) fill(ctx, s);
  }

  dispose(): void {
    if (this.hasDocEvents) document.removeEventListener("visibilitychange", this.onVisible);
    this.unwatchScale();
    this.canvas.remove();
  }
}

export class PotatoScope implements ScopeView {
  readonly renderer = "Canvas 2D";
  private readonly canvas = makeCanvas();
  private readonly ro: ResizeObserver;
  private readonly unwatchScale: () => void;
  private readonly offPaper: () => void;
  private readonly onVisible = () => { if (document.hidden !== true && this.dirty && this.last) this.render(...this.last); };
  private readonly onTheme = () => {
    if (this.last) this.render(...this.last);
    else if (document.hidden !== true) fit(this.canvas, isWin2k() ? WIN2K_SCOPE.face : COLORS.night);
  };
  private readonly hasDocEvents = typeof document.addEventListener === "function";
  private readonly hasWinEvents = typeof window !== "undefined" && typeof window.addEventListener === "function";
  private last: Parameters<ScopeView["render"]> | null = null;
  private dirty = false;

  constructor(host: HTMLElement) {
    keepPalette(host);
    host.prepend(this.canvas);
    this.ro = new ResizeObserver(this.onTheme);
    this.ro.observe(host);
    this.unwatchScale = watchScale(this.onTheme); // a new display scale fires no ResizeObserver
    this.offPaper = onPaper(host, this.onTheme);
    if (this.hasDocEvents) document.addEventListener("visibilitychange", this.onVisible);
    if (this.hasWinEvents) window.addEventListener(THEME_CHANGE_EVENT, this.onTheme);
  }

  render(charts: Chart[], rows: HTMLElement[], stepS: number): void {
    this.last = [charts, rows, stepS];
    if (document.hidden === true) { this.dirty = true; return; }
    const fitted = fit(this.canvas, isWin2k() ? WIN2K_SCOPE.face : COLORS.night);
    if (!fitted) return;
    this.dirty = false;
    const { ctx } = fitted;
    ctx.lineWidth = TRACE_PX;
    ctx.lineJoin = "miter";
    ctx.miterLimit = MITER_LIMIT;
    for (const { fills, lines, marks } of traces(charts, rows, this.canvas.getBoundingClientRect(), stepS)) {
      for (const s of fills) fill(ctx, s);
      for (const { c, points } of lines) {
        ctx.strokeStyle = c;
        ctx.beginPath();
        for (const p of points) ctx.lineTo(p.x, p.y);
        ctx.stroke();
      }
      for (const s of marks) fill(ctx, s);
    }
  }

  dispose(): void {
    if (this.hasDocEvents) document.removeEventListener("visibilitychange", this.onVisible);
    if (this.hasWinEvents) window.removeEventListener(THEME_CHANGE_EVENT, this.onTheme);
    this.ro.disconnect();
    this.unwatchScale();
    this.offPaper();
    this.canvas.remove();
  }
}

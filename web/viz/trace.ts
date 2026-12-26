/** Geometry of the telemetry charts, for both renderers. Time runs evenly from left to right; the newest sample stands at the scale. */
import { defined } from "../../defined.ts";
import { formatBytes } from "../bytes.ts";
import { el } from "../dom.ts";
import { mix, textScale, widthOf, type Point, type Shape } from "./flow.ts";
import { chartScale, COLORS, HISTORY, isWin2k, scopeHeaderInset, WIN2K_SCOPE, type Chart } from "./model.ts";

/** Samples across a chart: the least of these that holds all there are, so the first minute fills the plot. */
const SPANS = [30, 60, HISTORY];
export const spanOf = (n: number): number => SPANS.find((s) => s >= n) ?? n;
/** Seconds between time lines, at most five of them on a chart. */
const TICKS_S = [5, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
/** Between the plot and its scale. */
const PAD_PX = 8;
const TIME_PX = 18;
/** Width of a letter of the scale. A percent sign takes two. */
const CHAR_PX = 6.6;
/** Width of every trace. */
export const TRACE_PX = 2;
/** Longest corner of a trace, in half widths: a sharper spike must not point past its reading. */
export const MITER_LIMIT = 4;
/** Half the side of a sample with no neighbour, and of the newest one. */
const SAMPLE_PX = 2.5;
const NEWEST_PX = 4;

/** The plot of one chart in canvas pixels: under the header and as far from the edges, left of the scale. */
export type Plot = { x: number; y: number; w: number; h: number };

/** Reading at `share` of a chart's height, in its own unit. */
const figure = (chart: Chart, share: number): string => (!share ? "0" : chart.key === "net" || chart.key === "disk" ? formatBytes(chart.max * share, "/s").replace(".0 ", " ") : `${chart.max * share}%`);
const FIGURES = [1, 0.5, 0];

/** Cached border offsets read in the measurement pass (`plotOf`) before any `.scope-axis` DOM write, preventing forced layout in `label`. */
const rowClient = new WeakMap<HTMLElement, [number, number]>();

function plotOf(chart: Chart, row: HTMLElement, base: DOMRect, text: number): { plot: Plot; rect: DOMRect } | null {
  const r = row.getBoundingClientRect();
  const head = scopeHeaderInset(row, r.top);
  const inset = (row.children[0]?.getBoundingClientRect().left ?? r.left) - r.left; // the name of the chart starts here
  rowClient.set(row, [row.clientLeft, row.clientTop]);
  const plot = {
    x: r.left - base.left + inset, y: r.top - base.top + head,
    w: r.width - 2 * inset - PAD_PX - Math.max(...FIGURES.map((f) => figure(chart, f).replace("%", "%%").length)) * CHAR_PX * text, h: r.height - head - TIME_PX * text,
  };
  // A hidden or collapsed row has no plot; `NaN <= 0` is false, so the range alone would let one through.
  return Number.isFinite(plot.x) && Number.isFinite(plot.y) && Number.isFinite(plot.w) && Number.isFinite(plot.h) && plot.w > 0 && plot.h > 0 ? { plot, rect: r } : null;
}

const spell = (s: number): string => (s < 60 ? `${s} s` : s < 3600 ? `${Number((s / 60).toFixed(1))} min` : `${Number((s / 3600).toFixed(1))} h`);

/** Writes the figures of the scale and of the time beside the plot. The current values are text of their own: these are hidden from screen readers. */
function label(chart: Chart, row: HTMLElement, plot: Plot, r: DOMRect, base: DOMRect, stepS: number, text: number): void {
  let axis = row.querySelector<HTMLElement>(".scope-axis");
  if (!axis) {
    axis = el("div", { className: "scope-axis", "aria-hidden": "true" }, ...[...FIGURES, "ago", "now"].map(() => el("span")));
    row.append(axis);
  }
  const [clientLeft, clientTop] = rowClient.get(row) ?? [0, 0];
  const x = plot.x + base.left - r.left - clientLeft;
  const y = plot.y + base.top - r.top - clientTop;
  const span = (spanOf(Math.max(0, ...chart.series.map((s) => s.values.length))) - 1) * stepS;
  const texts = [...FIGURES.map((f) => figure(chart, f)), `${spell(Math.round(span / 5) * 5 || span)} ago`, "now"];
  const kids = axis.children;
  const timePad = isWin2k() ? 5 : 3;
  for (let i = 0; i < kids.length; i++) {
    const e = defined(kids[i]);
    const at = FIGURES[i];
    const style = (e as HTMLElement).style;
    if (e.textContent !== texts[i]) e.textContent = defined(texts[i]);
    // Both ends of the time need their room: a narrow plot names only the newest.
    if (i === FIGURES.length) style.visibility = plot.w < widthOf(`${texts[i]}  now`, 12) * text ? "hidden" : "";
    style.left = `${at === undefined && i === FIGURES.length ? x : x + plot.w + (at === undefined ? 0 : PAD_PX)}px`;
    style.top = `${at === undefined ? y + plot.h + timePad : y + plot.h * (1 - at)}px`;
  }
}

const bar = (c: string, x0: number, y0: number, x1: number, y1: number): Shape => ({ c, p: [x0, y0, x1, y0, x1, y1, x0, y1] });
const square = (c: string, at: Point, half: number): Shape => bar(c, at.x - half, at.y - half, at.x + half, at.y + half);

/** Runs of samples with nothing missing between them, in canvas pixels; the newest last. */
export function runs(values: readonly (number | null)[], max: number, plot: Plot): Point[][] {
  const scale = chartScale(max);
  if (!scale) return []; // a bad maximum would turn the trace over
  const last = spanOf(values.length) - 1;
  const all: Point[][] = [];
  let run: Point[] | null = null;
  values.forEach((v, j) => {
    if (v === null || !Number.isFinite(v)) { run = null; return; } // a gap stays a gap
    if (!run) all.push(run = []);
    // The share first: a height times a value past about 1e307 is Infinity.
    run.push({ x: plot.x + plot.w * (last > 0 ? 1 - (values.length - 1 - j) / last : 1), y: plot.y + plot.h * (1 - Math.min(Math.max(v, 0), scale) / scale) });
  });
  return all;
}

export type Trace = {
  /** Painted in the order of these fields: the filled ground of the first series, the grid, the traces, single samples and the newest one. */
  fills: Shape[];
  lines: { c: string; points: Point[] }[];
  marks: Shape[];
};

/** What both renderers draw for `chart` in `plot`, with `stepS` seconds from sample to sample. */
export function trace(chart: Chart, plot: Plot, stepS: number, win2k: boolean = isWin2k()): Trace {
  const { x, y, w, h } = plot;
  const fills: Shape[] = [];
  const lines: Trace["lines"] = [];
  const marks: Shape[] = [];
  const bx = Math.round(x);
  const by = Math.round(y);
  const bw = Math.round(w);
  const bh = Math.round(h);
  if (win2k) {
    // Classic Win2K/XP Task Manager sunken 3D bevel framing a pure black CRT plot well.
    fills.push(
      bar(WIN2K_SCOPE.shadow, bx - 2, by - 2, bx + bw + 2, by - 1),
      bar(WIN2K_SCOPE.shadow, bx - 2, by - 1, bx - 1, by + bh + 2),
      bar(WIN2K_SCOPE.hilight, bx - 2, by + bh + 1, bx + bw + 2, by + bh + 2),
      bar(WIN2K_SCOPE.hilight, bx + bw + 1, by - 2, bx + bw + 2, by + bh + 2),
      bar(WIN2K_SCOPE.dkShadow, bx - 1, by - 1, bx + bw + 1, by),
      bar(WIN2K_SCOPE.dkShadow, bx - 1, by, bx, by + bh + 1),
      bar(WIN2K_SCOPE.face, bx - 1, by + bh, bx + bw + 1, by + bh + 1),
      bar(WIN2K_SCOPE.face, bx + bw, by - 1, bx + bw + 1, by + bh + 1),
      bar(WIN2K_SCOPE.screen, bx, by, bx + bw, by + bh),
    );
  }
  const colorOf = (i: number, fallback: string) => (win2k ? (i === 0 ? WIN2K_SCOPE.trace : WIN2K_SCOPE.trace2) : fallback);
  // The first series is the one read out in large: it goes over the second.
  for (let i = chart.series.length - 1; i >= 0; i--) {
    const s = defined(chart.series[i]);
    const c = colorOf(i, s.color);
    const all = runs(s.values, chart.max, plot);
    for (const run of all) {
      if (run.length === 1) marks.push(square(c, defined(run[0]), SAMPLE_PX));
      else lines.push({ c, points: run });
      if (!i && run.length > 1) {
        const p: number[] = [];
        for (const pt of run) p.push(pt.x, pt.y, pt.x, y + h);
        fills.push({ c: win2k ? WIN2K_SCOPE.wash : mix(s.color, 0.16), strip: true, p });
      }
    }
    const newest = s.values.at(-1);
    const at = all.at(-1)?.at(-1);
    if (at && newest !== null && newest !== undefined && Number.isFinite(newest)) {
      if (win2k) {
        const clamped: Point = { x: Math.min(bx + bw - 3, Math.max(bx + 3, at.x)), y: Math.min(by + bh - 3, Math.max(by + 3, at.y)) };
        marks.push(square(WIN2K_SCOPE.screen, clamped, 3.5), square(c, clamped, 2.5));
      } else {
        marks.push(square(COLORS.night, at, NEWEST_PX + 1.5), square(c, at, NEWEST_PX));
      }
    }
  }
  if (win2k) {
    // Task Manager square emerald-green grid: 8 rows (aligning 25/50/75%) and matching square columns from the right edge.
    const rows = 8;
    const cell = Math.max(10, Math.round(bh / rows));
    for (let k = 1; k < rows; k++) {
      const gy = Math.round(by + (bh * k) / rows);
      fills.push(bar(WIN2K_SCOPE.grid, bx, gy, bx + bw, gy + 1));
    }
    for (let gx = bx + bw - cell; gx > bx; gx -= cell) {
      fills.push(bar(WIN2K_SCOPE.grid, gx, by, gx + 1, by + bh));
    }
  } else {
    for (const share of [1, 0.75, 0.5, 0.25]) fills.push(bar(COLORS.gridline, x, Math.round(y + h * (1 - share)), x + w, Math.round(y + h * (1 - share)) + 1));
    const spanS = (spanOf(Math.max(0, ...chart.series.map((s) => s.values.length))) - 1) * stepS;
    const every = TICKS_S.find((s) => spanS / s <= 5.5) ?? spanS / 5;
    if (spanS > 0) for (let s = every; s < spanS; s += every) {
      const at = Math.round(x + w * (1 - s / spanS));
      fills.push(bar(COLORS.gridline, at, y, at + 1, y + h));
    }
    fills.push(bar(COLORS.ruleFaint, x, Math.round(y + h), x + w, Math.round(y + h) + 1));
  }
  return { fills, lines, marks };
}

/** The drawn charts among `charts`, each in its row, with the figures written beside them. `base` is the canvas. */
export function traces(charts: Chart[], rows: HTMLElement[], base: DOMRect, stepS: number): Trace[] {
  const text = textScale();
  // Every row is measured before the first figure is written: a write in between would lay the page out again for each.
  const measured = charts.map((chart, i) => (rows[i] ? plotOf(chart, rows[i], base, text) : null));
  const out: Trace[] = [];
  for (let i = 0; i < charts.length; i++) {
    const entry = measured[i];
    const row = rows[i];
    if (!entry || !row) continue;
    const chart = defined(charts[i]);
    label(chart, row, entry.plot, entry.rect, base, stepS, text);
    out.push(trace(chart, entry.plot, stepS));
  }
  return out;
}

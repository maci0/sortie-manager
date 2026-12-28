import type { MachineState } from "../types.ts";
/** Shared by the GPU (three.js) and potato (Canvas 2D) renderers, so both draw the same picture. */

export type Lamp = "running" | "caution" | "failed" | "idle";

/** Every status that sortie reports. A new one goes here and into `MachineState`; tsc then asks for its lamp below. */
const MACHINE_STATES: ReadonlySet<MachineState> = new Set<MachineState>(["running", "finished", "unknown", "failed", "refused", "stopped"]);

/** Runtime guard for the unvalidated wire string: true only for a known `MachineState`. */
export const isMachineState = (v: unknown): v is MachineState =>
  typeof v === "string" && MACHINE_STATES.has(v as MachineState);

/** The lamp of each status. A string that is none of them is caution: a status this page does not know must
 * ask for a look, never read as a machine at rest. */
const LAMP_OF_STATE: Record<MachineState, Lamp> = {
  running: "running",
  finished: "caution", // the cloud agent ended its turn; the VM may still run
  unknown: "caution",
  failed: "failed",
  refused: "failed",
  stopped: "idle",
};

export function lampOf(machine: string): Lamp {
  return isMachineState(machine) ? LAMP_OF_STATE[machine] : "caution";
}

/** Mirrors `web/style.css` tokens (`route` = control/selection, `trace` = cyan, `trace2` = text, `trace3` = midpoint ramp). */
export const COLORS = {
  night: "#0b0e16",
  panel: "#121621",
  raised: "#1d2331",
  hair: "#7c879f",
  selection: "#24294a",
  grid: "#808ba4",
  /** Scope gridline: `grid` at GRID_ALPHA over `night`, premixed because the GPU blends in linear light and came out brighter. */
  gridline: "#343a48",
  rule: "#929db5",
  /** Airways of the map: `rule` at 0.6 over `night` (3:1 for a line that carries meaning), premixed for the same reason as `gridline`. */
  ruleFaint: "#5c6475",
  text: "#f2f5ff",
  dim: "#a6b0c6",
  cyan: "#70ccff",
  route: "#9eabff",
  amber: "#f8c46a",
  red: "#ff8896",
  green: "#48dfac",
  idle: "#9ca8c2",
  trace: "#70ccff",
  trace2: "#f2f5ff",
  trace3: "#b1e1ff",
} as const;

/** Gridline opacity in the session chart; the scope renderers draw the premixed `COLORS.gridline`. */
export const GRID_ALPHA = 0.35;

/** Windows 2000 / XP Task Manager CRT graph palette (pure black well, emerald square grid, phosphor green & yellow traces). */
export const WIN2K_SCOPE = {
  face: "#d4d0c8",
  screen: "#000000",
  grid: "#006800",
  trace: "#00ff00",
  trace2: "#ffff00",
  wash: "#002b00",
  gap: "#2a2a2a",
  alert: "#ff3333",
  shadow: "#808080",
  dkShadow: "#404040",
  hilight: "#ffffff",
} as const;

/** Custom event dispatched on `window` whenever the active UI theme changes so canvases repaint immediately. */
export const THEME_CHANGE_EVENT = "sortie-theme-change";

/** True while the Windows 2000 theme is active on the document root. */
export const isWin2k = (): boolean =>
  typeof document !== "undefined" && document.documentElement?.dataset.theme === "win2k";

/** The top of a chart's scale, or 0 for one that is not finite or not above zero: no trace can be drawn on it. */
export function chartScale(max: number): number {
  return Number.isFinite(max) && max > 0 ? max : 0;
}

/** Lamp to stroke/fill color for both renderers, from the shared `COLORS` palette. */
export const LAMP_COLOR: Record<Lamp, string> = {
  running: COLORS.green,
  caution: COLORS.amber,
  failed: COLORS.red,
  idle: COLORS.idle,
};

export type MachineNode = {
  id: string;
  label: string;
  /** Its rate as text, or its profile. */
  detail: string;
  lamp: Lamp;
  backend: string;
  /** Tokens per second; null without a reading, undefined before the first answer. */
  rate?: number | null | undefined;
  age?: string;
  /** Reviews in flight. */
  flight?: number | null;
};

export type Graph = {
  machines: MachineNode[];
  selected: string | null;
  /** Selected machine's network rate, 0..1 of its recent peak; null without telemetry. */
  activity: number | null;
};

/** Samples kept per scope series: the last 150 readings, at the telemetry interval (2 s by default, about five minutes of history). */
export const HISTORY = 150;

export type Series = { label: string; color: string; values: (number | null)[] };
export type Chart = { key: string; max: number; series: Series[] };

/** Full scale of a chart of bytes: the next power of two above every value present, so its half reads as a round figure too; at least `min`, so an idle link does not fill the chart with noise. */
export function autoscale(series: Series[], min: number): number {
  let peak = Number.isFinite(min) && min > 0 ? min : 0;
  for (const s of series) for (const v of s.values) if (v !== null && Number.isFinite(v) && v > peak) peak = v;
  const round = 2 ** Math.ceil(Math.log2(peak));
  // Near the end of the number range there is no next power.
  return peak > 0 ? (Number.isFinite(round) && round > 0 ? round : peak) : 1;
}

/** Above this, extra device pixels cost fill rate and show no detail in lines. */
const MAX_CANVAS_SCALE = 2;

/** Device-pixel ratio (defaults to 1 if invalid), clamped so `side * scale <= most` (GPU texture cap). */
export function canvasScale(side: number = 1, most: number = Infinity): number {
  const dpr = window.devicePixelRatio;
  return Math.min(Number.isFinite(dpr) && dpr > 0 ? Math.min(dpr, MAX_CANVAS_SCALE) : 1, most / side);
}

/** Invokes `draw` on `devicePixelRatio` changes (display move/zoom without CSS resize). Returns unsubscribe. */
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
    // The raw ratio, not the capped scale: a query for the cap would never match on a display above it, and
    // would not fire on a move between two of them.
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

/** Plot top inset in CSS px below row header (`.scope-name`/`.scope-value`), minimum 20 px. */
export function scopeHeaderInset(row: HTMLElement, rowTop: number): number {
  let bottom = rowTop + 20;
  for (const child of row.children) {
    if (child.className === "scope-axis") continue; // the figures beside the plot
    const cr = child.getBoundingClientRect();
    if (Number.isFinite(cr.bottom) && cr.bottom > bottom) bottom = cr.bottom;
  }
  const inset = Math.ceil(bottom - rowTop) + 8; // the top figure of the scale stands on the edge of the plot
  return Number.isFinite(inset) && inset > 20 ? inset : 20;
}

export interface ScopeView {
  readonly renderer: string;
  /** Rows: one element per chart, in `charts` order; the view draws inside their boxes. `stepS` is the seconds between samples. */
  render(charts: Chart[], rows: HTMLElement[], stepS: number): void;
  /** Awaited teardown, as TopologyView.dispose. */
  dispose(): void | Promise<void>;
}

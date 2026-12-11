/** Shared by the GPU (three.js) and potato (Canvas 2D) renderers, so both draw the same picture. */

export type Lamp = "running" | "caution" | "failed" | "idle";

/** sortie machine states (backend.Status) to lamp colours. */
export function lampOf(machine: string): Lamp {
  switch (machine) {
    case "running":
      return "running";
    case "finished": // the cloud agent ended its turn; the VM may still run
    case "unknown":
      return "caution";
    case "failed":
    case "refused":
      return "failed";
    default:
      return "idle";
  }
}

export const COLORS = {
  night: "#0f1b2d",
  rule: "#2a4466",
  text: "#d7e2f0",
  dim: "#8fa4bf",
  cyan: "#4fd8e8",
  magenta: "#e26ad4",
  amber: "#f0b43c",
  red: "#ff6b6b",
  green: "#5ad98f",
  idle: "#4b5d75",
} as const;

export const LAMP_COLOR: Record<Lamp, string> = {
  running: COLORS.green,
  caution: COLORS.amber,
  failed: COLORS.red,
  idle: COLORS.idle,
};

/** How each backend reaches its machines (sortie's transports). */
export const LINK_OF: Record<string, string> = {
  grok: "tailcat relay",
  agy: "tailcat relay",
  ssh: "SSH",
  provider: "SSH",
};

export type MachineNode = { id: string; label: string; detail: string; lamp: Lamp; backend: string };

export type Graph = {
  machines: MachineNode[];
  selected: string | null;
  /** Selected machine's network rate, 0..1 of its recent peak; null without telemetry. */
  activity: number | null;
};

export type Point = { x: number; y: number };

/** Vertical room per machine row, in pixels; rows spread wider when the panel has space. */
const MIN_ROW_PX = 30;
const MAX_ROW_PX = 64;
/** Margins: room for "this computer" on the left and machine labels on the right. */
const PAD_LEFT_PX = 70;
const PAD_RIGHT_PX = 280;
const PAD_Y_PX = 24;
/** Column positions as a fraction of the width between the margins. */
const BACKEND_COLUMN = 0.42;

export type Layout = { local: Point; backends: Map<string, Point>; machines: Map<string, Point> };

/**
 * Left-to-right network diagram in pixels, y down: this computer, then one node per backend
 * (or SSH host) centred on its machines, then every machine in one column grouped by backend.
 */
export function layout(g: Graph, w: number, h: number): Layout {
  const names = [...new Set(g.machines.map((m) => m.backend))].sort();
  const ordered = names.flatMap((n) => g.machines.filter((m) => m.backend === n));
  const row = Math.max(MIN_ROW_PX, Math.min(MAX_ROW_PX, (h - 2 * PAD_Y_PX) / Math.max(ordered.length, 1)));
  const top = h / 2 - (row * (ordered.length - 1)) / 2;
  const x0 = PAD_LEFT_PX;
  const x1 = Math.max(x0 + 120, w - PAD_RIGHT_PX);
  const machines = new Map<string, Point>();
  ordered.forEach((m, k) => machines.set(m.id, { x: x1, y: top + k * row }));
  const backends = new Map<string, Point>();
  for (const n of names) {
    const ys = g.machines.filter((m) => m.backend === n).map((m) => machines.get(m.id)?.y ?? h / 2);
    backends.set(n, { x: x0 + (x1 - x0) * BACKEND_COLUMN, y: ys.reduce((a, b) => a + b, 0) / ys.length });
  }
  return { local: { x: x0, y: h / 2 }, backends, machines };
}

const PICK_HALF_ROW_PX = 14;
const LABEL_REACH_PX = 280;

/** The machine whose dot or label is under (x, y), if any. */
export function pickMachine(L: Layout, x: number, y: number): string | null {
  for (const [id, p] of L.machines) {
    if (Math.abs(y - p.y) < PICK_HALF_ROW_PX && x > p.x - PICK_HALF_ROW_PX && x < p.x + LABEL_REACH_PX) return id;
  }
  return null;
}

/** Cubic link with horizontal tangents at both ends, sampled into `steps + 1` points. */
export function link(a: Point, b: Point, steps: number): Point[] {
  const mx = (a.x + b.x) / 2;
  const pts: Point[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    pts.push({
      x: u * u * u * a.x + 3 * u * u * t * mx + 3 * u * t * t * mx + t * t * t * b.x,
      y: u * u * u * a.y + 3 * u * u * t * a.y + 3 * u * t * t * b.y + t * t * t * b.y,
    });
  }
  return pts;
}

export const HISTORY = 150;

// SCOPE_TIME_WARP bends the scope's time axis (tmog-style): older samples pack toward the left
// while the live edge keeps full width, so a long history fits and recent detail stays legible.
// 0 would be linear time; higher curves more sharply.
export const SCOPE_TIME_WARP = 6;

// warpX maps a sample index (0 oldest, n-1 newest) to a normalized x in [0,1], compressing older
// time toward the left. Both scope renderers place samples through it.
export function warpX(j: number, n: number): number {
  if (n <= 1) return 1;
  const age = (n - 1 - j) / (n - 1); // 0 at the newest sample, 1 at the oldest
  return 1 - Math.log1p(SCOPE_TIME_WARP * age) / Math.log1p(SCOPE_TIME_WARP);
}

export type Series = { label: string; color: string; values: (number | null)[] };
export type Chart = { key: string; max: number; series: Series[] };

/** Peak of every value present, floored at `min` so an idle link does not fill the chart with noise. */
export function autoscale(series: Series[], min: number): number {
  let peak = min;
  for (const s of series) for (const v of s.values) if (v !== null && v > peak) peak = v;
  return peak;
}

export interface TopologyView {
  readonly renderer: string;
  render(g: Graph): void;
  onPick(cb: (id: string) => void): void;
  dispose(): void;
}

export interface ScopeView {
  readonly renderer: string;
  /** rows: one element per chart, in `charts` order; the view draws inside their boxes. */
  render(charts: Chart[], rows: HTMLElement[]): void;
  dispose(): void;
}

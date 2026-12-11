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

/** Angle between neighbouring machines on the outer ring, wide enough that labels do not collide. */
const MACHINE_GAP_RAD = 0.75;

/**
 * Hub-and-spoke layout in unit space (-1..1): this computer in the centre, one spoke per
 * backend, that backend's machines fanned out on the outer ring around the spoke.
 */
export function layout(g: Graph): { local: Point; backends: Map<string, Point>; machines: Map<string, Point> } {
  const names = [...new Set(g.machines.map((m) => m.backend))].sort();
  const backends = new Map<string, Point>();
  const machines = new Map<string, Point>();
  const sector = (2 * Math.PI) / Math.max(names.length, 1);
  names.forEach((name, i) => {
    const a = -Math.PI / 2 + i * sector;
    backends.set(name, { x: 0.42 * Math.cos(a), y: 0.42 * Math.sin(a) });
    const ms = g.machines.filter((m) => m.backend === name);
    const spread = Math.min(sector * 0.85, (ms.length - 1) * MACHINE_GAP_RAD);
    ms.forEach((m, j) => {
      const t = ms.length === 1 ? 0 : j / (ms.length - 1) - 0.5;
      const b = a + t * spread;
      machines.set(m.id, { x: 0.88 * Math.cos(b), y: 0.88 * Math.sin(b) });
    });
  });
  return { local: { x: 0, y: 0 }, backends, machines };
}

export const HISTORY = 150;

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

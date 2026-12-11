/** Fleet summary figures for the start page: pure, so the page only draws them. */
import { lampOf, type Lamp } from "./viz/model.ts";

export type Breakdown = { key: string; total: number; lamps: Record<Lamp, number> };

/** Machines counted per key with their states, largest group first, ties by name. */
export function breakdown<T extends { machine: string }>(items: T[], keyOf: (i: T) => string): Breakdown[] {
  const rows = new Map<string, Breakdown>();
  for (const i of items) {
    const key = keyOf(i);
    const row = rows.get(key) ?? { key, total: 0, lamps: { running: 0, caution: 0, failed: 0, idle: 0 } };
    row.total++;
    row.lamps[lampOf(i.machine)]++;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));
}

/** The first `keep` rows, and how many machines the rest hold. */
export function head(rows: Breakdown[], keep: number): { shown: Breakdown[]; restGroups: number; restMachines: number } {
  const rest = rows.slice(keep);
  return { shown: rows.slice(0, keep), restGroups: rest.length, restMachines: rest.reduce((n, r) => n + r.total, 0) };
}

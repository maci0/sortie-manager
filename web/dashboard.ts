/** Pure fleet summaries for the start page to render. */
import { lampOf, type Lamp } from "./viz/model.ts";

export type Breakdown = { key: string; total: number; lamps: Record<Lamp, number> };

/** Machines counted per key with their states, largest group first, ties by name.
 * Keys fold to NFC: the same repo/host spelled NFD by one machine and NFC by another is one group. */
export function breakdown<T extends { machine: string }>(items: T[], keyOf: (i: T) => string): Breakdown[] {
  const rows = new Map<string, Breakdown>();
  for (const i of items) {
    const key = keyOf(i).normalize("NFC");
    const row = rows.get(key) ?? { key, total: 0, lamps: { running: 0, caution: 0, failed: 0, idle: 0 } };
    row.total++;
    row.lamps[lampOf(i.machine)]++;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));
}

/** The first `keep` rows, and how many machines the rest hold. A negative keep shows none (slice would count from the end). */
export function head(rows: Breakdown[], keep: number): { shown: Breakdown[]; restGroups: number; restMachines: number } {
  const shown = rows.slice(0, Math.max(0, keep));
  const rest = rows.slice(shown.length);
  return { shown, restGroups: rest.length, restMachines: rest.reduce((n, r) => n + r.total, 0) };
}

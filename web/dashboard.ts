/** Pure fleet summaries for the start page to render. */
import { codepoint } from "../codepoint.ts";
import { natural } from "./dom.ts";
import { lampOf, type Lamp } from "./viz/model.ts";
import { parseInstantMs } from "./time.ts";
import type { Item } from "./types.ts";

const itemCreatedCache = new WeakMap<object, { iso: string; ms: number | null }>();

function instantMsOf(value: string | { created: string }): number | null {
  if (typeof value === "string") return parseInstantMs(value);
  const iso = value.created;
  const hit = itemCreatedCache.get(value);
  if (hit !== undefined && hit.iso === iso) return hit.ms;
  const ms = parseInstantMs(iso);
  itemCreatedCache.set(value, { iso, ms });
  return ms;
}

/** Compare pre-parsed timestamps; missing dates sort last in either direction. */
export function compareInstants(x: number | null, y: number | null, newest = false): number {
  if (x === null) return y === null ? 0 : 1;
  if (y === null) return -1;
  return newest ? y - x : x - y;
}

/** Missing dates sort last in either direction. */
export function compareCreated(a: string | { created: string }, b: string | { created: string }, newest = false): number {
  if (a === b) return 0;
  return compareInstants(instantMsOf(a), instantMsOf(b), newest);
}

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
  // `natural` ignores case and accents: without the last step "Cafe" and "cafe" would stand in the order of the fleet.
  return [...rows.values()].sort((a, b) => b.total - a.total || natural(a.key, b.key) || codepoint(a.key, b.key));
}

/** The first `keep` rows, and how many machines the rest hold. A negative keep shows none (slice would count from the end). */
export function head(rows: Breakdown[], keep: number): { shown: Breakdown[]; restGroups: number; restMachines: number } {
  const shown = rows.slice(0, Math.max(0, keep));
  const rest = rows.slice(shown.length);
  return { shown, restGroups: rest.length, restMachines: rest.reduce((n, r) => n + r.total, 0) };
}

/** Rows per start-page card before "and N more". */
export const DASH_ROWS = 6;

/** Worst first, so sorting or grouping by state opens on what needs attention. */
export const LAMP_ORDER: Lamp[] = ["failed", "caution", "running", "idle"];
export const LAMP_NAME: Record<Lamp, string> = { failed: "failed", caution: "finished or unknown", running: "running", idle: "stopped" };

export const shortName = (i: Item): string => i.name || (i.repo ? (i.repo.split("/").filter(Boolean).pop() ?? i.repo) : i.id);
/** The name with the session ID, for texts where a name alone could mean two machines. */
export const nameAndId = (i: Item): string => (shortName(i) === i.id ? i.id : `${shortName(i)} (${i.id})`);

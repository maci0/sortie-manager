import { redact } from "./redact.ts";
import { truncateUtf8 } from "./text.ts";
import { parseInstantMs } from "../instant.ts";

const LIMIT = 100;

type TimelineEvent = { time: string; action: string; exit_code: number | null };

export function timelineItems(data: unknown, id: string): TimelineEvent[] | null {
  const items = typeof data === "object" && data !== null ? (data as { items?: unknown }).items : undefined;
  if (!Array.isArray(items)) return null;
  // Filter to this session's valid events first, then keep the newest LIMIT: slicing the raw
  // page first lets other sessions' tail events evict this machine's own latest events, so the
  // panel showed an older window than the documented "latest lifecycle events" (docs).
  return items.flatMap((item: unknown) => {
    if (typeof item !== "object" || item === null) return [];
    const event = item as Record<string, unknown>;
    if (event.id !== id || typeof event.time !== "string" || typeof event.action !== "string"
      || (event.exit_code !== null && (typeof event.exit_code !== "number" || !Number.isSafeInteger(event.exit_code)))) return [];
    const at = parseInstantMs(event.time);
    if (at === null) return [];
    // Canonical UTC form: the remote stamp's own offset/precision would otherwise
    // render the fall-back repeated hour identically in the browser. `at` is a
    // validated instant, but it can exceed the `Date` range the regex admits
    // (years 0000-9999 with a large offset stay finite) — still within Date's
    // ±8.64e15 ms for 4-digit years — so `toISOString` cannot throw here.
    return [{ time: new Date(at).toISOString(), action: truncateUtf8(redact(event.action), 120), exit_code: event.exit_code }];
  }).slice(-LIMIT);
}

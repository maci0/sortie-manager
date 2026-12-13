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
    const time = new Date(at).toISOString();
    // Round-trip loss at the edges: year 0000 with a positive offset canonicalizes
    // to year -1, and 9999 with a negative one to year 10000, which `toISOString`
    // spells with a sign or five digits that `parseInstantMs` (the wire parser the
    // browser ages through) rejects — the event would render as no instant while
    // the raw stamp named one. Drop it like every other stamp naming no instant
    // the wire can hold, rather than emitting a form nothing downstream parses.
    if (parseInstantMs(time) !== at) return [];
    return [{ time, action: truncateUtf8(redact(event.action), 120), exit_code: event.exit_code }];
  }).slice(-LIMIT);
}

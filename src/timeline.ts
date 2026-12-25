import { redact } from "./redact.ts";
import { truncateUtf8 } from "./text.ts";
import { parseInstantMs } from "../instant.ts";

const LIMIT = 100;

type TimelineEvent = { time: string; action: string; exit_code: number | null };

export function timelineItems(data: unknown, id: string): TimelineEvent[] | null {
  const items = typeof data === "object" && data !== null ? (data as { items?: unknown }).items : undefined;
  if (!Array.isArray(items)) return null;
  // This session's valid events first, then the newest LIMIT of them: cut the other way round,
  // events of other sessions would push out this machine's own latest ones.
  return items.flatMap((item: unknown) => {
    if (typeof item !== "object" || item === null) return [];
    const event = item as Record<string, unknown>;
    if (event.id !== id || typeof event.time !== "string" || typeof event.action !== "string"
      || (event.exit_code !== null && (typeof event.exit_code !== "number" || !Number.isSafeInteger(event.exit_code)))) return [];
    const at = parseInstantMs(event.time);
    if (at === null) return [];
    // In UTC, as two events in the hour a clock change repeats would look the same with the
    // remote's own offset. `toISOString` cannot throw: four-digit years stay far inside Date's
    // range, whatever the offset.
    const time = new Date(at).toISOString();
    // At the edges the UTC year leaves four digits (year 0000 with a positive offset, 9999
    // with a negative one), and the browser's `parseInstantMs` rejects that form: drop the
    // event, like any other without a usable time.
    if (parseInstantMs(time) !== at) return [];
    return [{ time, action: truncateUtf8(redact(event.action), 120), exit_code: event.exit_code }];
  }).slice(-LIMIT);
}

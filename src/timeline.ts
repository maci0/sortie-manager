import { redact } from "./redact.ts";
import { truncateUtf8 } from "./text.ts";
import { parseInstantMs } from "./time.ts";

const LIMIT = 100;

type TimelineEvent = { time: string; action: string; exit_code: number | null };

export function timelineItems(data: unknown, id: string): TimelineEvent[] | null {
  const items = (data as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return null;
  return items.slice(-LIMIT).flatMap((item: unknown) => {
    const event = item as Record<string, unknown> | null;
    if (event?.id !== id || typeof event.time !== "string" || parseInstantMs(event.time) === null
      || typeof event.action !== "string" || (event.exit_code !== null && (typeof event.exit_code !== "number" || !Number.isSafeInteger(event.exit_code)))) return [];
    return [{ time: event.time, action: truncateUtf8(redact(event.action), 120), exit_code: event.exit_code }];
  });
}

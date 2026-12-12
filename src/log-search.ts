import { defined } from "../defined.ts";
import type { LogField, LogLevel } from "./log.ts";
import { truncateUtf8 } from "./text.ts";

export type LogEntry = Record<string, LogField> & { ts: string; level: LogLevel; msg: string };

const CAPACITY = 1024;
const RESULT_LIMIT = 100;
const LEVELS = new Set(["debug", "info", "warn", "error"]);

type LogQuery = { q: string; level: string; rid: string };

/** Case-fold for matching: the page's fleet filter (`web/app.ts` `fold`), kept in step.
 * NFC first (NFD input matches NFC fields), full folding via upper+lower (ß folds to ss),
 * and final sigma to σ. `toLowerCase()` alone misses all three: "Cafe\u0301" never matches
 * "Café", "STRASSE" never matches "Straße", and "ΟΣ" lowers to "ος", not "οσ". */
const fold = (s: string): string => s.normalize("NFC").toUpperCase().toLowerCase().replaceAll("ς", "σ");

export function logQuery(params: URLSearchParams): LogQuery | null {
  const q = fold(params.get("q")?.trim() ?? "");
  const level = params.get("level") ?? "";
  const rid = params.get("rid") ?? "";
  // The limit counts the folded form, in UTF-8 bytes like the other text caps
  // (`truncateUtf8`): fold expands (ß -> ss) and NFC shrinks (NFD -> NFC), so a
  // UTF-16 length on the raw input both over- and under-counts what is matched.
  if (new TextEncoder().encode(q).length > 256 || (level && !LEVELS.has(level)) || (rid && !/^[A-Za-z0-9._-]{1,64}$/.test(rid))) return null;
  return { q, level, rid };
}

export class LogSearch {
  private readonly rows: LogEntry[] = [];
  private next = 0;

  append = (entry: LogEntry): void => {
    this.rows[this.next] = Object.fromEntries(Object.entries(entry).map(([key, value]) => [
      key, typeof value === "string" ? truncateUtf8(value, 2048) : value,
    ])) as LogEntry;
    this.next = (this.next + 1) % CAPACITY;
  };

  search(query: LogQuery): LogEntry[] {
    const items: LogEntry[] = [];
    for (let offset = 1; offset <= this.rows.length && items.length < RESULT_LIMIT; offset++) {
      const row = defined(this.rows[(this.next + CAPACITY - offset) % CAPACITY]);
      if (query.level && row.level !== query.level) continue;
      if (query.rid && row.rid !== query.rid) continue;
      if (query.q && !Object.values(row).some((value) => fold(String(value)).includes(query.q))) continue;
      items.push(row);
    }
    return items;
  }
}

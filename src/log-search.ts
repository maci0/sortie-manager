import { defined } from "../defined.ts";
import type { LogField, LogLevel } from "./log.ts";
import { truncateUtf8 } from "./text.ts";

export type LogEntry = Record<string, LogField> & { ts: string; level: LogLevel; msg: string };

const CAPACITY = 1024;
const RESULT_LIMIT = 100;
const LEVELS = new Set(["debug", "info", "warn", "error"]);

type LogQuery = { q: string; level: string; rid: string };

export function logQuery(params: URLSearchParams): LogQuery | null {
  const q = params.get("q")?.trim().toLowerCase() ?? "";
  const level = params.get("level") ?? "";
  const rid = params.get("rid") ?? "";
  if (q.length > 256 || (level && !LEVELS.has(level)) || (rid && !/^[A-Za-z0-9._-]{1,64}$/.test(rid))) return null;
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
      if (query.q && !Object.values(row).some((value) => String(value).toLowerCase().includes(query.q))) continue;
      items.push(row);
    }
    return items;
  }
}

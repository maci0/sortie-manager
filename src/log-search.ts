import { defined } from "../defined.ts";
import { isLogLevel, type LogEntry, type LogLevel } from "./logtypes.ts";
import { replaceLoneSurrogates, truncateUtf8, utf8ByteLengthCapped } from "./text.ts";

const CAPACITY = 1024;
const RESULT_LIMIT = 100;

type LogQuery = { q: string; level: LogLevel | ""; rid: string };

/** Case-fold for matching: the page's fleet filter (`web/app.ts` `fold`), kept in step.
 * NFC first (NFD input matches NFC fields), full folding via upper+lower (ß folds to ss),
 * and final sigma to σ. `toLowerCase()` alone misses all three: "Cafe\u0301" never matches
 * "Café", "STRASSE" never matches "Straße", and "ΟΣ" lowers to "ος", not "οσ".
 * The round runs twice: capital ẞ (U+1E9E) lowers to ß, which only a second upper+lower
 * expands to ss, so a one-round fold leaves ẞ and ß/SS in different buckets. Lone surrogates
 * clean to U+FFFD first, like the stored side (`truncateUtf8` above), so a query still
 * carrying one matches the stored replacement char instead of stranding. Invisible format
 * characters (zero-width space/joiners, bidi marks and controls, word joiner, soft hyphen,
 * variation selectors, BOM: `trim()` removes none mid-string) are dropped on both sides: a
 * pasted query carrying one would otherwise never match the plain text. ZWJ/ZWNJ included
 * here on purpose: this is search folding, not identity validation (`invisible.ts` keeps
 * them for names). */
const fold = (s: string): string => replaceLoneSurrogates(s).normalize("NFC").replace(INVISIBLE_FORMAT, "").toUpperCase().toLowerCase().toUpperCase().toLowerCase().replaceAll("ς", "σ");
const INVISIBLE_FORMAT = /(?:[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]|[\ufe00-\ufe0f])/gu;

export function logQuery(params: URLSearchParams): LogQuery | null {
  const q = fold(params.get("q")?.trim() ?? "");
  const level = params.get("level") ?? "";
  const rid = params.get("rid") ?? "";
  // The limit counts the folded form, in UTF-8 bytes like the other text caps
  // (`truncateUtf8`): fold expands (ß -> ss) and NFC shrinks (NFD -> NFC), so a
  // UTF-16 length on the raw input both over- and under-counts what is matched.
  if (utf8ByteLengthCapped(q, 256) > 256 || (level && !isLogLevel(level)) || (rid && !/^[A-Za-z0-9._-]{1,64}$/.test(rid))) return null;
  return { q, level: level !== "" && isLogLevel(level) ? level : "", rid };
}

export class LogSearch {
  private readonly rows: LogEntry[] = [];
  // The folded search text of each row (parallel to `rows`): `search` folded every field of every
  // scanned row on every query as written, so a no-hit `q` re-folded all 1024 rows (normalize
  // + 2x upper/lower per field) per search; folding once at append makes a search a substring
  // scan. One haystack string per row (fields joined with "\u0001"), so a miss scans one
  // `includes` per row instead of one per field. The separator cannot occur in a folded
  // field or query unless the field itself carried it: log fields are single-line JSON
  // strings whose control chars render escaped, and a query carrying a raw control char
  // matches only text that literally carries it — so no query matches across a field
  // boundary unless it spells the separator, exactly the per-field rule.
  private readonly folded: string[] = [];
  private next = 0;

  // `src/server.ts` binds this capture for every request except `/api/logs` itself
  // (`route === "/api/logs" ? undefined : logSearch.append`, an explicit ALS store that
  // suppresses the process default in `requestctx.ts`), and as the process default for
  // background work (collector/terminal/provisioning callbacks, escapes): a search
  // request's own access/errors would otherwise append to the ring mid-search and
  // self-match the next query. The exclusion lives at the bind site, not here — a
  // caller binding `append` unconditionally reintroduces that self-reference.
  append = (entry: LogEntry): void => {
    // Copy field-by-field so the stored row is a `LogEntry` by construction:
    // `ts`/`level`/`msg` are the required strings, every other field only when
    // it is a `LogField` (non-string fields pass through untruncated).
    // Null-prototype row like `logLine`'s (`src/log.ts`): a `__proto__` field key on a
    // plain object would invoke the setter, replacing the row's prototype and silently
    // swallowing the field instead of storing it as data (a `constructor` key would
    // shadow likewise). `Object.entries` still lists such a key as data.
    const row: LogEntry = Object.assign(Object.create(null), {
      // `null` only for `logLine`'s unnameable-instant fallback: keep the row (the
      // browser renders a null stamp as `n/a`) rather than dropping the whole line.
      ts: entry.ts === null ? null : truncateUtf8(entry.ts, 2048),
      level: entry.level,
      msg: truncateUtf8(entry.msg, 2048),
    });
    for (const [key, value] of Object.entries(entry)) {
      // A stack is an operator-log diagnostic (absolute install paths, captured values), never
      // a page field: the ring is served at /api/logs, so drop it here however it was logged.
      if (key === "ts" || key === "level" || key === "msg" || key === "stack") continue;
      row[key] = typeof value === "string" ? truncateUtf8(value, 2048) : value;
    }
    this.rows[this.next] = row;
    this.folded[this.next] = Object.values(row).map((value) => fold(String(value))).join("\u0001");
    this.next = (this.next + 1) % CAPACITY;
  };

  /** The newest matches; `more` says that older ones were left out. */
  search(query: LogQuery): { items: LogEntry[]; more: boolean } {
    const items: LogEntry[] = [];
    for (let offset = 1; offset <= this.rows.length; offset++) {
      const slot = (this.next + CAPACITY - offset) % CAPACITY;
      const row = defined(this.rows[slot]);
      if (query.level && row.level !== query.level) continue;
      if (query.rid && row.rid !== query.rid) continue;
      if (query.q && !defined(this.folded[slot]).includes(query.q)) continue;
      if (items.length === RESULT_LIMIT) return { items, more: true };
      items.push(row);
    }
    return { items, more: false };
  }
}

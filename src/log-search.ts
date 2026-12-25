import { defined } from "../defined.ts";
import { isLogLevel, type LogEntry, type LogLevel } from "./logtypes.ts";
import { replaceLoneSurrogates, truncateUtf8, utf8ByteLengthCapped } from "./text.ts";

const CAPACITY = 1024;
const RESULT_LIMIT = 100;

type LogQuery = { q: string; level: LogLevel | ""; rid: string };

/** Case fold for matching, in step with the fleet filter of the page (`fold`,
 * `web/app.ts`):
 * lone surrogates to U+FFFD, as `truncateUtf8` stores them;
 * NFC, so "Cafe\u0301" matches "Café";
 * invisible format characters dropped (zero-width space and joiners, bidi marks and
 * controls, word joiner, soft hyphen, variation selectors, BOM), as a pasted query may
 * carry one that `trim()` does not remove; ZWJ and ZWNJ too, which `invisible.ts` keeps for
 * names;
 * upper and lower, twice: ß becomes ss, so "STRASSE" matches "Straße", and capital ẞ
 * becomes ß in the first round and ss in the second;
 * final sigma to σ, as "ΟΣ" lowers to "ος". */
const fold = (s: string): string => replaceLoneSurrogates(s).normalize("NFC").replace(INVISIBLE_FORMAT, "").toUpperCase().toLowerCase().toUpperCase().toLowerCase().replaceAll("ς", "σ");
const INVISIBLE_FORMAT = /(?:[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]|[\ufe00-\ufe0f])/gu;

export function logQuery(params: URLSearchParams): LogQuery | null {
  const q = fold(params.get("q")?.trim() ?? "");
  const level = params.get("level") ?? "";
  const rid = params.get("rid") ?? "";
  // The limit counts UTF-8 bytes of the folded query, the text that is matched: the raw
  // UTF-16 length can be shorter (ß becomes ss) or longer (NFC joins an accent to its
  // letter).
  if (utf8ByteLengthCapped(q, 256) > 256 || (level && !isLogLevel(level)) || (rid && !/^[A-Za-z0-9._-]{1,64}$/.test(rid))) return null;
  return { q, level: level !== "" && isLogLevel(level) ? level : "", rid };
}

export class LogSearch {
  private readonly rows: LogEntry[] = [];
  // The search text of each row, folded once when it is added: folding all 1,024 rows on
  // every search would repeat the same work. The fields of a row are joined with "\u0001",
  // so a query matches across two fields only if it holds that character itself.
  private readonly folded: string[] = [];
  private next = 0;

  // `src/server.ts` binds this as the log capture of every request except `/api/logs`, and
  // as the process default for background work. A caller that bound it there too would make
  // each search find the log lines of the searches before it.
  append = (entry: LogEntry): void => {
    // Null prototype, as in `logLine`: a `__proto__` field is stored as data.
    const row: LogEntry = Object.assign(Object.create(null), {
      // The page shows a null stamp as `n/a`.
      ts: entry.ts === null ? null : truncateUtf8(entry.ts, 2048),
      level: entry.level,
      msg: truncateUtf8(entry.msg, 2048),
    });
    for (const [key, value] of Object.entries(entry)) {
      // A stack holds absolute install paths and captured values: the ring is served at
      // /api/logs, so it is dropped here however it was logged.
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

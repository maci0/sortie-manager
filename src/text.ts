/** String tails and heads that never split a surrogate pair, plus UTF-8 byte truncation. */

/** Last `max` UTF-16 code units of `s`, dropping a leading low surrogate left by the cut. */
export function tailChars(s: string, max: number): string {
  if (s.length <= max) return s;
  let start = s.length - max;
  const c = s.charCodeAt(start);
  if (c >= 0xdc00 && c <= 0xdfff) start++;
  return s.slice(start);
}

/** First `max` UTF-16 code units of `s`, dropping a trailing high surrogate left by the cut. */
export function headChars(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return s.slice(0, end);
}

/** `s` cut to at most `maxBytes` of UTF-8, dropping an incomplete trailing sequence.
 * A lone surrogate in `s` encodes as U+FFFD here, as everywhere it is encoded. */
export function truncateUtf8(s: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(s);
  if (bytes.length <= maxBytes) return s;
  let cut = bytes.slice(0, maxBytes);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (;;) {
    try {
      return decoder.decode(cut);
    } catch {
      cut = cut.slice(0, -1); // an astral character is at most 4 bytes, so this ends within 3 steps
    }
  }
}

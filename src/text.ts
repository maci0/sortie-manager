/** String cuts that never split a surrogate pair or a grapheme cluster, lone-surrogate replacement, line tails, plus UTF-8 byte truncation. */

const graphemes: Intl.Segmenter | null = (() => {
  try {
    return new Intl.Segmenter(undefined, { granularity: "grapheme" });
  } catch {
    return null; // older runtime: cuts fall back to surrogate-pair safety only
  }
})();

/** Whether `s` holds a lone surrogate (JSON `"\ud800"`), which every UTF-8 encoding rewrites as U+FFFD. */
export function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) i++;
      else return true;
    } else if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

/** `s` with each lone surrogate replaced by U+FFFD, as any UTF-8 encoding of it would produce. */
export function replaceLoneSurrogates(s: string): string {
  if (!hasLoneSurrogate(s)) return s;
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff) {
      out += s.slice(i, i + 2);
      i++;
    } else if (c >= 0xd800 && c <= 0xdfff) out += "\uFFFD";
    else out += s[i];
  }
  return out;
}

/** Largest grapheme boundary at or before `end`, so `s.slice(0, bound)` splits no cluster or pair. */
function headBound(s: string, end: number): number {
  if (end <= 0) return 0;
  if (end >= s.length) return s.length;
  if (!graphemes) {
    const c = s.charCodeAt(end - 1);
    return c >= 0xd800 && c <= 0xdbff ? end - 1 : end;
  }
  for (const { index, segment } of graphemes.segment(s)) {
    if (end < index + segment.length) return index; // the cut lands inside this cluster: drop it whole
    if (end === index + segment.length) return end;
  }
  return s.length;
}

/** Smallest grapheme boundary at or after `start`, so `s.slice(bound)` splits no cluster or pair. */
function tailBound(s: string, start: number): number {
  if (start <= 0) return 0;
  if (start >= s.length) return s.length;
  if (!graphemes) {
    const c = s.charCodeAt(start);
    return c >= 0xdc00 && c <= 0xdfff ? start + 1 : start;
  }
  for (const { index, segment } of graphemes.segment(s)) {
    if (start < index + segment.length) return start <= index ? index : index + segment.length;
  }
  return s.length;
}

function clampMax(max: number): number {
  return Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
}

/** Last `max` UTF-16 code units of `s`, shortened so the cut splits no surrogate pair or grapheme cluster. */
export function tailChars(s: string, max: number): string {
  max = clampMax(max);
  if (s.length <= max) return s;
  return s.slice(tailBound(s, s.length - max));
}

/** First `max` UTF-16 code units of `s`, shortened so the cut splits no surrogate pair or grapheme cluster. */
export function headChars(s: string, max: number): string {
  max = clampMax(max);
  if (s.length <= max) return s;
  return s.slice(0, headBound(s, max));
}

/** Last `lines` lines of trimmed `s`, joined by "\n"; "" when none. Non-positive or non-finite `lines` is 0, never `slice(-0)` (all lines). */
export function lastLines(s: string, lines: number): string {
  const t = s.trim();
  if (!t) return "";
  const n = Number.isFinite(lines) ? Math.max(0, Math.floor(lines)) : 0;
  if (n === 0) return "";
  return t.split("\n").slice(-n).join("\n");
}

/** `s` cut to at most `maxBytes` of UTF-8, dropping an incomplete trailing sequence and any lone surrogates. */
export function truncateUtf8(s: string, maxBytes: number): string {
  maxBytes = clampMax(maxBytes);
  const bytes = new TextEncoder().encode(s);
  if (bytes.length <= maxBytes) return replaceLoneSurrogates(s);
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

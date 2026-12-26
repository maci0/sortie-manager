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
  return !s.isWellFormed();
}

/** `s` with each lone surrogate replaced by U+FFFD, as any UTF-8 encoding of it would produce. */
export function replaceLoneSurrogates(s: string): string {
  return s.toWellFormed();
}

/** Window start `margin` before `at` (never inside surrogate pair) for O(margin) segmentation; falls back to full scan if cluster spans start or `contextSensitiveNear`. */
function windowStart(s: string, at: number, margin: number): number {
  const start = Math.max(0, at - margin);
  const c = s.charCodeAt(start);
  return start > 0 && c >= 0xdc00 && c <= 0xdfff ? start + 1 : start;
}

const WINDOW = 4096;

/** True if RI (GB12/13 parity) or ZWJ (GB11) sits within 2 code units of window start `at`. */
function contextSensitiveNear(s: string, at: number): boolean {
  for (let i = Math.max(0, at - 2); i < Math.min(s.length, at + 2); i++) {
    const cp = s.codePointAt(i);
    if (cp === 0x200d || (cp !== undefined && cp >= 0x1f1e6 && cp <= 0x1f1ff)) return true;
    if (cp !== undefined && cp > 0xffff) i++; // skip the low half of an astral character
  }
  return false;
}

/** Largest grapheme boundary at or before `end`, so `s.slice(0, bound)` splits no cluster or pair. */
function headBound(s: string, end: number): number {
  if (end <= 0) return 0;
  if (end >= s.length) return s.length;
  if (!graphemes) {
    const c = s.charCodeAt(end - 1);
    return c >= 0xd800 && c <= 0xdbff ? end - 1 : end;
  }
  // A cut in one of the window's first two segments may belong to a cluster that
  // starts before the window (longer than WINDOW; a start inside a cluster can
  // leave a ZWJ fragment as the first segment): segment the whole string then.
  const from = windowStart(s, end, WINDOW);
  let segN = 0;
  const riskyStart = from > 0 && contextSensitiveNear(s, from);
  for (const { index, segment } of graphemes.segment(s.slice(from, Math.min(s.length, end + WINDOW)))) {
    const idx = from + index;
    if (end < idx + segment.length) {
      if ((segN <= 1 || riskyStart) && from > 0) {
        let bound = from;
        for (const seg of graphemes.segment(s)) {
          if (end < seg.index + seg.segment.length) return seg.index;
          bound = seg.index + seg.segment.length;
        }
        return bound;
      }
      return idx; // the cut lands inside this cluster: drop it whole
    }
    if (end === idx + segment.length) {
      if (!riskyStart) return end;
      for (const seg of graphemes.segment(s)) {
        if (end < seg.index + seg.segment.length) return seg.index;
        if (end === seg.index + seg.segment.length) return end;
      }
      return end;
    }
    segN++;
  }
  return end;
}

/** Smallest grapheme boundary at or after `start`, so `s.slice(bound)` splits no cluster or pair. */
function tailBound(s: string, start: number): number {
  if (start <= 0) return 0;
  if (start >= s.length) return s.length;
  if (!graphemes) {
    const c = s.charCodeAt(start);
    return c >= 0xdc00 && c <= 0xdfff ? start + 1 : start;
  }
  const from = windowStart(s, start, WINDOW);
  let segN = 0;
  const riskyStart = from > 0 && contextSensitiveNear(s, from);
  for (const { index, segment } of graphemes.segment(s.slice(from))) {
    const idx = from + index;
    if (start < idx + segment.length) {
      // Segment the whole string in the same cases as headBound.
      if ((segN <= 1 || riskyStart) && from > 0) {
        for (const seg of graphemes.segment(s)) {
          if (start < seg.index + seg.segment.length) return start <= seg.index ? seg.index : seg.index + seg.segment.length;
        }
        return s.length;
      }
      return start <= idx ? idx : idx + segment.length;
    }
    segN++;
  }
  return s.length;
}

function clampMax(max: number): number {
  return Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
}

/** Last `max` UTF-16 code units without splitting surrogate pairs or grapheme clusters (preserves existing lone surrogates). */
export function tailChars(s: string, max: number): string {
  max = clampMax(max);
  if (s.length <= max) return s;
  return s.slice(tailBound(s, s.length - max));
}

/** First `max` UTF-16 code units of `s`, shortened so the cut splits no surrogate pair or grapheme cluster. A slice of `s`, like `tailChars`. */
export function headChars(s: string, max: number): string {
  max = clampMax(max);
  if (s.length <= max) return s;
  return s.slice(0, headBound(s, max));
}

/** First `max` grapheme clusters (code-point fallback if no `Intl.Segmenter`); O(max) early stop. */
export function headGraphemes(s: string, max: number): string {
  max = clampMax(max);
  if (s.length <= max) return s;
  if (!graphemes) {
    let units = 0;
    let count = 0;
    for (const ch of s) {
      if (count >= max) break;
      units += ch.length;
      count++;
    }
    return s.slice(0, units);
  }
  let end = 0; // the segmenter is lazy: leaving the loop stops the scan
  let count = 0;
  for (const { index, segment } of graphemes.segment(s)) {
    if (count >= max) return s.slice(0, end);
    end = index + segment.length;
    count++;
  }
  return s;
}

/** Last `lines` lines of trimmed `s`, joined by "\n"; "" when none, or when `lines` is not positive and finite. Scans backwards, so an 8 MB stderr tail costs only the lines kept. */
export function lastLines(s: string, lines: number): string {
  const t = s.trim();
  const want = clampMax(lines);
  if (!t || want === 0) return "";
  let cut = t.length;
  for (let i = 0; i < want; i++) {
    const nl = t.lastIndexOf("\n", cut - 1);
    if (nl < 0) return t;
    cut = nl;
    if (i === want - 1) return t.slice(cut + 1);
  }
  return t.slice(cut + 1);
}

/** Zero-alloc UTF-8 byte length capped early past `cap` (lone surrogates count as 3-byte U+FFFD). */
export function utf8ByteLengthCapped(s: string, cap: number): number {
  const len = s.length;
  // Every UTF-16 code unit encodes to at least 1 UTF-8 byte (valid surrogate pairs are 2 units -> 4 bytes).
  if (len > cap) return len;
  let i = 0;
  while (i < len && s.charCodeAt(i) < 0x80) i++;
  if (i === len) return len;
  let bytes = i;
  for (; i < len; i++) {
    const c = s.charCodeAt(i);
    let need = 1;
    if (c >= 0x80) {
      if (c < 0x800) need = 2;
      else if (c >= 0xd800 && c <= 0xdbff && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff) { need = 4; i++; }
      else need = 3;
    }
    bytes += need;
    if (bytes > cap) return bytes;
  }
  return bytes;
}

/** `s` cut to at most `maxBytes` of UTF-8, dropping an incomplete trailing sequence and any lone surrogates. */
export function truncateUtf8(s: string, maxBytes: number): string {
  maxBytes = clampMax(maxBytes);
  const len = s.length;
  if (maxBytes === 0) return "";
  // Count code points until the byte budget runs out: keeping 2048 bytes of an 8 MB tail must
  // not encode all of it. A lone surrogate costs the 3 bytes of its U+FFFD replacement, and
  // `clean` below keeps the UTF-16 length, so `units` indexes both strings.
  let units = 0;
  const asciiLimit = len < maxBytes ? len : maxBytes;
  while (units < asciiLimit && s.charCodeAt(units) < 0x80) units++;
  if (units === len) return s;
  // Two ASCII bytes never join into one grapheme cluster except CR+LF (GB3).
  if (units === maxBytes && s.charCodeAt(units) < 0x80 && !(s.charCodeAt(units - 1) === 13 && s.charCodeAt(units) === 10)) {
    return s.slice(0, units);
  }
  let bytes = units;
  let lone = false;
  while (units < len) {
    const c = s.charCodeAt(units);
    let need = 1;
    let step = 1;
    if (c >= 0x80) {
      if (c < 0x800) need = 2;
      else if (c >= 0xd800 && c <= 0xdbff) {
        const n = s.charCodeAt(units + 1);
        if (n >= 0xdc00 && n <= 0xdfff) { need = 4; step = 2; }
        else { need = 3; lone = true; }
      } else { need = 3; if (c >= 0xdc00) lone = true; }
    }
    if (bytes + need > maxBytes) break;
    bytes += need;
    units += step;
  }
  if (units === len) return lone ? replaceLoneSurrogates(s) : s;
  // The cut can still land inside a grapheme (ZWJ sequence, combining marks, flag pair): drop
  // the partial last cluster, which would show as a different character.
  const clean = lone ? replaceLoneSurrogates(s) : s;
  const bound = headBound(clean, units);
  return bound === units ? clean.slice(0, units) : clean.slice(0, bound);
}

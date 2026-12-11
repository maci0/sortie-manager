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

/**
 * Window starting `margin` before `at`, aligned to a code-point boundary (never
 * inside a surrogate pair). Grapheme segmentation needs the preceding context
 * only for clusters spanning the cut; a margin larger than any cluster that can
 * span it keeps the boundaries identical to segmenting the whole string, while
 * the scan stays O(margin) instead of O(s.length) on an 8 MB probe tail.
 */
function windowStart(s: string, at: number, margin: number): number {
  const start = Math.max(0, at - margin);
  const c = s.charCodeAt(start);
  return start > 0 && c >= 0xdc00 && c <= 0xdfff ? start + 1 : start;
}

const WINDOW = 4096;

/** Largest grapheme boundary at or before `end`, so `s.slice(0, bound)` splits no cluster or pair. */
function headBound(s: string, end: number): number {
  if (end <= 0) return 0;
  if (end >= s.length) return s.length;
  if (!graphemes) {
    const c = s.charCodeAt(end - 1);
    return c >= 0xd800 && c <= 0xdbff ? end - 1 : end;
  }
  // Window first (O(margin) on an 8 MB tail). If the cut lands in the window's
  // first segment and that segment still overruns the cut, the real cluster may
  // start before the window (a >WINDOW cluster), so re-segment from the start;
  // the first segment's own boundary is only trusted when it starts the window.
  const from = windowStart(s, end, WINDOW);
  // Escalate when the cut's containing segment is one of the window's first two
  // (a mid-cluster window start segments a ZWJ fragment first).
  let segN = 0;
  for (const { index, segment } of graphemes.segment(s.slice(from, Math.min(s.length, end + WINDOW)))) {
    const idx = from + index;
    if (end < idx + segment.length) {
      if (segN <= 1 && from > 0) {
        let bound = from;
        for (const seg of graphemes.segment(s)) {
          if (end < seg.index + seg.segment.length) return seg.index;
          bound = seg.index + seg.segment.length;
        }
        return bound;
      }
      return idx; // the cut lands inside this cluster: drop it whole
    }
    if (end === idx + segment.length) return end;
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
  for (const { index, segment } of graphemes.segment(s.slice(from))) {
    const idx = from + index;
    if (start < idx + segment.length) {
      // Same >WINDOW-cluster escalation as headBound (first two segments: see there).
      if (segN <= 1 && from > 0) {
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

/** Last `lines` lines of trimmed `s`, joined by "\n"; "" when none. Non-positive or non-finite `lines` is 0, never `slice(-0)` (all lines). Scans backwards so an 8 MB stderr tail costs O(tail), not O(split) over every line. */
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

/** `s` cut to at most `maxBytes` of UTF-8, dropping an incomplete trailing sequence and any lone surrogates. */
export function truncateUtf8(s: string, maxBytes: number): string {
  maxBytes = clampMax(maxBytes);
  const bytes = new TextEncoder().encode(s);
  if (bytes.length <= maxBytes) return replaceLoneSurrogates(s);
  let cut = bytes.slice(0, maxBytes);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let out = "";
  for (;;) {
    try {
      out = decoder.decode(cut);
      break;
    } catch {
      cut = cut.slice(0, -1); // an astral character is at most 4 bytes, so this ends within 3 steps
    }
  }
  // A byte cut can still land inside a grapheme (ZWJ sequence, combining marks, flag pair):
  // drop the partial trailing cluster whole instead of showing a mangled person or a bare
  // base letter for a different character. `out` is a prefix of the lone-surrogate-cleaned
  // input (same UTF-16 length), so its length either is a grapheme boundary there or sits
  // inside the trailing cluster headBound drops.
  const clean = replaceLoneSurrogates(s);
  const bound = headBound(clean, out.length);
  return bound === out.length ? out : clean.slice(0, bound);
}

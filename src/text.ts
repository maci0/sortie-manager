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

/**
 * Window starting `margin` before `at`, aligned to a code-point boundary (never
 * inside a surrogate pair). Segmenting only this window is the fast path: it
 * matches segmenting the whole string except when a cluster spans the cut or a
 * context-sensitive start (regional indicator, ZWJ) flips later pairings; the
 * callers escalate to a full re-segment in those cases. Ordinary text keeps the
 * scan at O(margin) instead of O(s.length) on an 8 MB probe tail.
 */
function windowStart(s: string, at: number, margin: number): number {
  const start = Math.max(0, at - margin);
  const c = s.charCodeAt(start);
  return start > 0 && c >= 0xdc00 && c <= 0xdfff ? start + 1 : start;
}

const WINDOW = 4096;

/**
 * Whether a regional indicator or ZWJ sits within two code units of `at`. Those
 * are the only context-sensitive grapheme rules whose effect reaches past the
 * window's first segments: RI pairing (GB12/13) counts parity from the run
 * start, so a mid-run window start flips every later pairing in the window,
 * flag boundaries included; ZWJ joining (GB11) needs the cluster before it.
 * Near a window start both force a full re-segment (see headBound/tailBound);
 * ordinary text never carries them there and keeps the bounded scan.
 */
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
  // Window first (O(margin) on an 8 MB tail). If the cut lands in the window's
  // first segment and that segment still overruns the cut, the real cluster may
  // start before the window (a >WINDOW cluster), so re-segment from the start;
  // the first segment's own boundary is only trusted when it starts the window.
  const from = windowStart(s, end, WINDOW);
  // Escalate when the cut's containing segment is one of the window's first two
  // (a mid-cluster window start segments a ZWJ fragment first).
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
      // Same >WINDOW-cluster escalation as headBound (first two segments: see there),
      // plus the RI/ZWJ context-sensitive start: its flips reach the cut segment.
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

/** Last `max` UTF-16 code units of `s`, shortened so the cut splits no surrogate pair or grapheme cluster. The result is a slice of `s` (a lone half already in `s` stays a lone half; clean first with `replaceLoneSurrogates` when a strict encoder will consume it, as `truncateUtf8` does internally). */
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

/**
 * First `max` grapheme clusters of `s` — the unit the "characters" caps name
 * (`src/launch.ts`, `web/presets.ts`): a flag pair, a ZWJ sequence, or a letter
 * with combining marks is one character, not 2-5 code points, so `headChars`
 * (UTF-16 units) would cap 128 combining-mark characters at 64. Whole clusters
 * only, like `headChars`. Without a segmenter (older runtime) falls back to code
 * points, which at least never split a pair (the `web/nomad.ts` fallback).
 * Fast path: short strings (`s.length <= max` units, hence at most `max`
 * graphemes) return untouched, so the common ASCII name never segments; the
 * scan stops at the (`max`+1)-th cluster, so an 8 MiB tail costs O(max), not O(s).
 */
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
  // The segmenter is lazy over the whole string, but breaking out of the loop
  // stops it there: clusters past the cap are never produced.
  let end = 0;
  let count = 0;
  for (const { index, segment } of graphemes.segment(s)) {
    if (count >= max) return s.slice(0, end);
    end = index + segment.length;
    count++;
  }
  return s;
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

/**
 * UTF-8 byte length of `s`, counted code point by code point (a lone surrogate counts as
 * the 3-byte U+FFFD a UTF-8 encoder emits for it) and stopping as soon as the count passes
 * `cap`: returns some value `> cap` exactly when the true length exceeds it. Scans at most
 * `cap` bytes' worth of code points (plus the first over-cap one), however long `s` is, and
 * allocates nothing — the encode-the-whole-string check it replaces copied `s` in full on
 * every call, including from the per-log-line ring in `src/log-search.ts`.
 */
export function utf8ByteLengthCapped(s: string, cap: number): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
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
  // Count code points until the byte budget runs out instead of encoding the whole string:
  // the scan stops at the first code point past `maxBytes`, so the work is O(maxBytes) however
  // long `s` is (a stray 8 MB tail no longer pays an 8 MB encode to keep 2048 bytes of it),
  // and a fitting string (at most `maxBytes` UTF-16 units, since every unit costs >= 1 byte)
  // allocates nothing. A lone surrogate costs the 3 bytes its U+FFFD replacement encodes to,
  // and `clean` below keeps the same UTF-16 length, so the counted prefix length indexes it.
  let bytes = 0;
  let units = 0;
  let lone = false;
  while (units < s.length) {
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
  if (units === s.length) return lone ? replaceLoneSurrogates(s) : s;
  // A byte cut can still land inside a grapheme (ZWJ sequence, combining marks, flag pair):
  // drop the partial trailing cluster whole instead of showing a mangled person or a bare
  // base letter for a different character. The counted prefix is a prefix of the
  // lone-surrogate-cleaned input (same UTF-16 length), so its length either is a grapheme
  // boundary there or sits inside the trailing cluster headBound drops.
  const clean = lone ? replaceLoneSurrogates(s) : s;
  const bound = headBound(clean, units);
  return bound === units ? clean.slice(0, units) : clean.slice(0, bound);
}

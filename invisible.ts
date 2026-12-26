const EMOJI_SELECTOR = /(?<=\p{Extended_Pictographic})[\uFE0E\uFE0F]|(?<=[0-9#*])\uFE0F(?=\u20E3)/gu;

/**
 * Detects C0/C1 controls, lone surrogates (which spawns turn into U+FFFD), and invisible format chars
 * (U+00AD, U+034F, U+061C, U+115F–1160, U+17B4–17B5, U+180B–180F, U+200B–200F, U+202A–202E,
 * U+2060–206F, U+3164, U+FEFF, U+FFA0, U+FFF9–FFFB, U+FE00–FE0F, U+E0100–E01EF, U+E0000–E0FFF).
 * Root leaf shared by `src/launch.ts` and `web/presets.ts`.
 * Exceptions: ZWJ/ZWNJ (U+200D/U+200C) and emoji variation selectors (`EMOJI_SELECTOR`).
 */
export function hasInvisible(s: string): boolean {
  const len = s.length;
  let i = 0;
  for (; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
    if (c > 0x7f) break;
  }
  if (i === len) return false;
  const cleaned = s.includes("\uFE0E") || s.includes("\uFE0F") ? s.replace(EMOJI_SELECTOR, "") : s;
  const cLen = cleaned.length;
  for (let j = cleaned === s ? i : 0; j < cLen; ) {
    const cp = cleaned.codePointAt(j) ?? 0;
    j += cp > 0xffff ? 2 : 1;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0xd800 && cp <= 0xdfff)) return true;
    if (
      (cp >= 0x200b && cp <= 0x200f && cp !== 0x200c && cp !== 0x200d) ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2060 && cp <= 0x206f) ||
      cp === 0xfeff ||
      cp === 0x00ad ||
      cp === 0x034f || // combining grapheme joiner: joins invisibly, no width of its own
      cp === 0x061c ||
      cp === 0x180e ||
      (cp >= 0x180b && cp <= 0x180d) || cp === 0x180f || // Mongolian free variation selectors FVS1-FVS4
      (cp >= 0x115f && cp <= 0x1160) || // Hangul fillers: blank glyphs that pad a syllable block
      (cp >= 0x17b4 && cp <= 0x17b5) || // Khmer inherent aq/aa: no glyph of their own
      cp === 0x3164 || // Hangul filler: a blank glyph with a cell
      cp === 0xffa0 || // halfwidth Hangul filler
      (cp >= 0xfff9 && cp <= 0xfffb) ||
      (cp >= 0xfe00 && cp <= 0xfe0f) ||
      (cp >= 0xe0100 && cp <= 0xe01ef) ||
      (cp >= 0xe0000 && cp <= 0xe0fff)
    )
      return true;
  }
  return false;
}

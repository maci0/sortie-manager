const EMOJI_SELECTOR = /(?<=\p{Extended_Pictographic})[\uFE0E\uFE0F]|(?<=[0-9#*])\uFE0F(?=\u20E3)/gu;

/**
 * Invisible/lone-surrogate predicate shared by the server (`src/launch.ts`) and
 * the browser (`web/presets.ts`) so the two cannot drift: a root leaf like
 * `defined.ts`, imported by both; `web/` never reaches into `src/`.
 *
 * Rejects C0/C1 controls, lone surrogates, and invisible format characters
 * (U+00AD, U+034F, U+061C, U+115F-U+1160, U+17B4-U+17B5, U+180E, U+200B-U+200F,
 * U+202A-U+202E, U+2060-U+206F, U+3164, U+FEFF, U+FFA0, U+FFF9-U+FFFB, variation
 * selectors U+FE00-U+FE0F and U+E0100-U+E01EF, tag characters U+E0000-U+E0FFF). Spawn encodes a lone surrogate as U+FFFD,
 * silently rewriting the value; invisibles carry no display width, so a host
 * or message showing one value while another is received cannot be told apart
 * by eye. ZWJ/ZWNJ (U+200C/U+200D) stay allowed for scripts that need them
 * inside a word; they change no identity at a boundary. So does the selector
 * behind an emoji (`\u2764\uFE0F`, `1\uFE0F\u20E3`): keyboards type it, and it shows.
 */
export function hasInvisible(s: string): boolean {
  for (const ch of s.replace(EMOJI_SELECTOR, "")) {
    const cp = ch.codePointAt(0) ?? 0;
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

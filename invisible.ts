/**
 * Invisible/lone-surrogate predicate shared by the server (`src/launch.ts`) and
 * the browser (`web/presets.ts`) so the two cannot drift: a root leaf like
 * `defined.ts`, imported by both; `web/` never reaches into `src/`.
 *
 * Rejects C0/C1 controls, lone surrogates, and invisible format characters
 * (U+00AD, U+061C, U+180E, U+200B-U+200F, U+202A-U+202E, U+2060-U+206F, U+FEFF,
 * U+FFF9-U+FFFB, variation selectors U+FE00-U+FE0F and U+E0100-U+E01EF, tag
 * characters U+E0000-U+E0FFF). Spawn encodes a lone surrogate as U+FFFD,
 * silently rewriting the value; invisibles carry no display width, so a host
 * or message showing one value while another is received cannot be told apart
 * by eye. ZWJ/ZWNJ (U+200C/U+200D) stay allowed for scripts that need them
 * inside a word; they change no identity at a boundary.
 */
export function hasInvisible(s: string): boolean {
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0xd800 && cp <= 0xdfff)) return true;
    if (
      (cp >= 0x200b && cp <= 0x200f && cp !== 0x200c && cp !== 0x200d) ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2060 && cp <= 0x206f) ||
      cp === 0xfeff ||
      cp === 0x00ad ||
      cp === 0x061c ||
      cp === 0x180e ||
      (cp >= 0xfff9 && cp <= 0xfffb) ||
      (cp >= 0xfe00 && cp <= 0xfe0f) ||
      (cp >= 0xe0100 && cp <= 0xe01ef) ||
      (cp >= 0xe0000 && cp <= 0xe0fff)
    )
      return true;
  }
  return false;
}

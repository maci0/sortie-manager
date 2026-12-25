/**
 * String order by code point. A root leaf shared by `src/`, `web/` and `scripts/`, like
 * `defined.ts`.
 *
 * Not `localeCompare`: the default locale differs by host and browser, so the same data
 * would come out in another order. Not `<`: it compares UTF-16 units, where an astral
 * character (lead surrogate U+D800-U+DBFF) sorts before U+E000-U+FFFF instead of after.
 * A lone surrogate compares by its own value.
 */
export function codepoint(a: string, b: string): number {
  let ia = 0;
  let ib = 0;
  while (ia < a.length && ib < b.length) {
    const ca = a.codePointAt(ia) ?? 0;
    const cb = b.codePointAt(ib) ?? 0;
    if (ca !== cb) return ca < cb ? -1 : 1;
    ia += ca > 0xffff ? 2 : 1;
    ib += cb > 0xffff ? 2 : 1;
  }
  if (ia < a.length) return 1;
  if (ib < b.length) return -1;
  return 0;
}

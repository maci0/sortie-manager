/**
 * String order by code point, not `localeCompare`: the ICU default locale varies by
 * host/browser, so locale order would reorder identical data between machines. Root
 * leaf shared by `src/`, `web/` and `scripts/` like `defined.ts`.
 *
 * Not `<`: JS string comparison is UTF-16 code-unit order, which disagrees with code
 * point order exactly where a lead surrogate (U+D800-U+DBFF, every astral character)
 * meets a BMP character at U+E000-U+FFFF: U+10000 sorts before U+E000 by units but
 * after it by code points. Walk code points (`codePointAt` steps a pair in one move);
 * a lone surrogate compares by its own value, like any other code point here.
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

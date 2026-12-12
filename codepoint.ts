/** String order by code point (`<`/`>`), not `localeCompare`: the ICU default locale varies by host/browser, so locale order would reorder identical data between machines. Root leaf shared by `src/`, `web/` and `scripts/` like `defined.ts`. */
export function codepoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

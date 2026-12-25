/** The message of a caught value: an Error's `message`, else `String(e)`. Never throws: a value whose `toString`, `Symbol.toPrimitive` or `message` getter throws reads as `unnameable error`, so a failure path cannot fail again. A leaf, so `src/httpbody.ts`, `src/config.ts` and `src/provisioning.ts` can name a cause without importing the log sink (`src/log.ts`, request context, redaction). */
export function errMessage(e: unknown): string {
  try {
    return e instanceof Error ? e.message : String(e);
  } catch {
    return "unnameable error";
  }
}

/** `e` as a displayable message without trusting its shape: Error message, else String(e). Total: a hostile non-Error (throwing `toString`/`Symbol.toPrimitive`) or an `Error` with a throwing `message` getter reads as `unnameable error` instead of propagating into a failure path. Leaf, so the HTTP boundary (`src/httpbody.ts`), startup config (`src/config.ts`) and provisioning (`src/provisioning.ts`) format a cause without importing the log sink (`src/log.ts`, request context, redaction). */
export function errMessage(e: unknown): string {
  try {
    return e instanceof Error ? e.message : String(e);
  } catch {
    return "unnameable error";
  }
}

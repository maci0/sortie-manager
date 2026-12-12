/** Prometheus label-value escaping, shared by the fleet page merge (`metrics.ts`, which adds redaction/NFC first) and this process's own series (`registry.ts`). */
const ESCAPED: Record<string, string> = { "\\": "\\\\", '"': '\\"', "\n": "\\n", "\r": "\\r" };
/* One pass over the four escapable characters instead of four `replaceAll` scans: a value
   needing no escape pays one scan and returns itself (the common case — every label of every
   fleet scrape, which folds through here per sample). Order is inherent in the single pass:
   a backslash emitted for another escape is never re-escaped. */
export const escLabel = (v: string): string => v.replace(/[\\"\n\r]/g, (c) => ESCAPED[c] ?? c);

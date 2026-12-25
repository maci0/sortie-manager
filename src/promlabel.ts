/** Prometheus label-value escaping, shared by the fleet page merge (`metrics.ts`, which adds redaction/NFC first) and this process's own series (`registry.ts`).
 *  The format defines `\\`, `\"` and `\n` only: CR becomes the text `\r`, since a strict parser refuses the page over any other escape. */
const ESCAPED: Record<string, string> = { "\\": "\\\\", '"': '\\"', "\n": "\\n", "\r": "\\\\r" };
/* One pass: every label of every fleet sample goes through here and most need no escape, and a
   backslash written for one escape is never escaped again. */
export const escLabel = (v: string): string => v.replace(/[\\"\n\r]/g, (c) => ESCAPED[c] ?? c);

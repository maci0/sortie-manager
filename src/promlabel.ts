/** Prometheus label-value escaping, shared by the fleet page merge (`metrics.ts`, which adds redaction/NFC first) and this process's own series (`registry.ts`). */
export const escLabel = (v: string): string => v.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n").replaceAll("\r", "\\r");

/**
 * A span in seconds as its two largest units ("1d 2h", "1h 30m", "2m"). A missing, negative or
 * non-finite span reads n/a. Shared by the page and the server's process lists (`src/probes.ts`).
 */
export function duration(s: number | null): string {
  if (s === null || !Number.isFinite(s) || s < 0) return "n/a";
  s = Math.floor(s);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

/** Optional local launch caps (`SORTIE_MANAGER_MAX_MACHINES`/`_MAX_TTL_SECONDS`) as a root leaf,
 *  shared by the server (`src/launchlimits.ts` re-exports it) and the browser (`web/presets.ts`)
 *  so the form cap and the server ceiling cannot drift: `web/` never imports `src/`, and a root
 *  leaf is the one place both may name (like `defined.ts`/`instant.ts`). */
export type LaunchLimits = { maxMachines?: number; maxTtlSeconds?: number };

/** Global ceiling on a workload TTL (30 days), whatever a configured limit says. */
export const MAX_TTL_SECONDS: number = 30 * 24 * 60 * 60;

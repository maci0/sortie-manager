/** Optional local launch caps (`SORTIE_MANAGER_MAX_MACHINES`/`_MAX_TTL_SECONDS`), as a leaf:
 *  the shape `config.ts` builds and the ceilings `launch.ts`/`launch-budget.ts` enforce, so
 *  neither value-imports the other (nor `config.ts`'s load chain) for a cap constant. */
export type LaunchLimits = { maxMachines?: number; maxTtlSeconds?: number };

/** Global ceiling on a workload TTL (30 days), whatever a configured limit says. */
export const MAX_TTL_SECONDS: number = 30 * 24 * 60 * 60;

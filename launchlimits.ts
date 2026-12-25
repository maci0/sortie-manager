/** The limits of a launch: `LaunchLimits` holds the configured ones
 * (`SORTIE_MANAGER_MAX_MACHINES`, `SORTIE_MANAGER_MAX_TTL_SECONDS`), the rest are sortie's. A
 * root leaf, so that the launch form (`web/presets.ts`) and the server use the same values and
 * `web/` never imports `src/`. */
export type LaunchLimits = { maxMachines?: number; maxTtlSeconds?: number };

/** Longest workload lifetime (30 days), whatever limit is configured. */
export const MAX_TTL_SECONDS: number = 30 * 24 * 60 * 60;

/** Built-in profiles that take no arguments in sortie (`profileArgs` in `internal/cli/profile.go`), for `src/launch.ts` and the launch form. */
export const NO_ARGS_PROFILES: ReadonlySet<string> = new Set(["shell", "docker", "geekbench", "code-server", "devcontainer", "jupyter", "ollama", "paseo", "playwright", "postgres", "redis", "vllm"]);

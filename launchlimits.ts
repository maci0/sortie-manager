/** Optional local launch caps (`SORTIE_MANAGER_MAX_MACHINES`/`_MAX_TTL_SECONDS`) as a root leaf,
 *  shared by the server and the browser (`web/presets.ts`), each importing this leaf directly
 *  so the form cap and the server ceiling cannot drift: `web/` never imports `src/`, and a root
 *  leaf is the one place both may name (like `defined.ts`/`instant.ts`). */
export type LaunchLimits = { maxMachines?: number; maxTtlSeconds?: number };

/** Global ceiling on a workload TTL (30 days), whatever a configured limit says. */
export const MAX_TTL_SECONDS: number = 30 * 24 * 60 * 60;

/** Built-in profiles that take no profile arguments in sortie (`internal/cli/profile.go` `profileArgs`), shared by server validation (`src/launch.ts`) and the launch form (`web/app.ts`). */
export const NO_ARGS_PROFILES: ReadonlySet<string> = new Set(["shell", "docker", "geekbench", "code-server", "devcontainer", "jupyter", "ollama", "paseo", "playwright", "postgres", "redis", "vllm"]);

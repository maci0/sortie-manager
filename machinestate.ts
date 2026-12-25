/**
 * What a `sortie ls` machine state allows, for the server and the page. Root leaf, like `pct.ts`,
 * so `src/` and `web/` share it without either importing the other.
 */

/** There is no machine to reach. A `finished` one may still run, and `unknown` only says that sortie could not ask. */
export const isGone = (machine: string): boolean => machine === "stopped" || machine === "failed" || machine === "refused";

/** Can hold telemetry: running, or finished with its machine up until the provider recycles it. A poll that nobody asked for reads only `running` ones, since a recycled machine is known by a dial that times out. */
export const isUp = (machine: string): boolean => machine === "running" || machine === "finished";

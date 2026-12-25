/**
 * What a `sortie ls` machine state allows, for the server and the page. Root leaf, like `pct.ts`,
 * so `src/` and `web/` share it without either importing the other.
 */

/** There is no machine to reach. A `finished` one may still run, and `unknown` only says that sortie could not ask. */
export const isGone = (machine: string): boolean => machine === "stopped" || machine === "failed" || machine === "refused";

/** Worth reading without being asked: running, or finished with its machine up until the provider recycles it. */
export const isUp = (machine: string): boolean => machine === "running" || machine === "finished";

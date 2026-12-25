/**
 * Environment for spawned children: `childEnv`, and `sessionEnv` for terminals. A leaf,
 * so the low-level spawners (`sortie.ts`, `collector.ts`, `paseo.ts`) do not load
 * `config.ts` with its `bun:sqlite` history and Nomad modules to strip an environment.
 */
import { hasInvisible } from "../invisible.ts";

/** Printable ASCII, 0x21 to 0x7e: such a key needs only the uppercase step of `foldedKey`. */
function isCleanAscii(k: string): boolean {
  for (let i = 0; i < k.length; i++) {
    const c = k.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) return false;
  }
  return true;
}

/**
 * One fold for every comparison of environment names, so a spelling `loadConfig` rejects is
 * also stripped from children: controls, format characters (`hasInvisible`) and whitespace
 * dropped wherever they stand, NFC, the Turkish dotted I (U+0130) and dotless i (U+0131)
 * mapped to I (`toUpperCase()` keeps the first), then uppercase. That covers a padded
 * ` SORTIE_MANAGER_PORT`, a U+200B, NBSP or tab inside the name and a leading BOM, as a
 * hand-written `.env` copied through a rich-text editor carries them. No real variable name
 * holds whitespace. ZWJ and ZWNJ, which `hasInvisible` keeps, are not dropped.
 */
export function foldedKey(k: string): string {
  if (isCleanAscii(k)) return k.toUpperCase();
  let stripped = "";
  for (const ch of k) if (!hasInvisible(ch) && !/\s/.test(ch)) stripped += ch;
  return stripped.trim().normalize("NFC").replaceAll("\u0130", "I").replaceAll("\u0131", "I").toUpperCase();
}

/**
 * `foldedKey` for the manager's own names, where runs of `_`, `-` and `.` also collapse
 * to one `_`: `SORTIE__MANAGER_PORT`, `SORTIE-MANAGER-PORT` and `SORTIE.MANAGER.PORT` all
 * fold onto `SORTIE_MANAGER_PORT`. `foldedKey` keeps separators, as folding them would
 * rename an operator's own `MY-VAR`.
 */
export function foldedManagerKey(k: string): string {
  return foldedKey(k).replace(/[-.]+/g, "_").replace(/_+/g, "_");
}

/**
 * The stripped env per env object, as every spawn passes the same `process.env`. It is
 * recomputed only when the number of keys changed: a value changed in place, or one key
 * swapped for another, would be missed, so nothing may write to a memoized env.
 * `process.env` is written only by `scrubOtlpEnv` at startup, before the first spawn.
 */
const childEnvMemo = new WeakMap<Record<string, string | undefined>, { keys: number; out: Record<string, string> }>();

/**
 * Environment for the non-interactive sortie children (`sortieJSON`, `sshProbe`, the
 * collector, Paseo forwards, desktop): the operator's, minus every `SORTIE_MANAGER_*`
 * setting in any spelling `foldedManagerKey` catches. The OTLP bearer must never reach them:
 * a local `sortie` shim and a remote workload can read their own `/proc/<pid>/environ`.
 * `XDG_CONFIG_HOME` stays, as sortie reads `$XDG_CONFIG_HOME/sortie/config.yaml`, and `TERM`
 * is left as it is. Callers must not change the result: it is the memo's own object.
 */
export function childEnv(env: Record<string, string | undefined>): Record<string, string> {
  const hit = childEnvMemo.get(env);
  if (hit && Object.keys(env).length === hit.keys) return hit.out;
  // Null prototype: an env name spelled "__proto__" is data, not a prototype to mutate.
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (foldedManagerKey(k).startsWith("SORTIE_MANAGER_")) continue;
    out[k] = v;
  }
  childEnvMemo.set(env, { keys: Object.keys(env).length, out });
  return out;
}

/**
 * `childEnv` for terminal children, plus the `TERM` only they get. Never add the session
 * token: a local shell (`env`) and a remote workload (`/proc/<pid>/environ`) could read
 * this fleet-wide credential.
 */
export function sessionEnv(env: Record<string, string | undefined>): Record<string, string> {
  return { ...childEnv(env), TERM: "xterm-256color" };
}

/**
 * Deletes the OTLP token, in every spelling, from the process environment at startup.
 * Defense in depth only, for a later spawn that passes the raw environment or a read of
 * this process's environ: what keeps the token from children is `childEnv`/`sessionEnv`
 * at each spawn.
 */
export function scrubOtlpEnv(env: Record<string, string | undefined>): void {
  for (const k of Object.keys(env)) if (foldedManagerKey(k) === "SORTIE_MANAGER_OTLP_TOKEN") delete env[k];
}

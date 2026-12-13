/**
 * Spawn-env strippers, as a leaf: `childEnv` (non-terminal children) and
 * `sessionEnv` (terminals, same strip plus `TERM` pin), so low-level spawners
 * (`sortie.ts`, `collector.ts`, `paseo.ts`, `server.ts`) never value-import
 * `config.ts` — and its `bun:sqlite` history / Nomad load chain — just to
 * scrub a child env. Consumers import this leaf directly (no `config.ts` facade).
 */
import { hasInvisible } from "../invisible.ts";

/**
 * One fold for every env-name comparison: NFC, surrounding whitespace (a padded
 * `" SORTIE_MANAGER_PORT"` sorts before `SORTIE_MANAGER_` in an env dump and
 * matched no branch), the Turkish dotted capital İ (U+0130, and its NFC
 * composition from I + U+0307) and dotless ı mapped to I (`toUpperCase()`
 * leaves İ as itself), then uppercase. Used by the unknown-key check in
 * `loadConfig` and by the spawn-env strips, so a spelling one rejects the
 * other also strips. Invisible/code-point format characters and controls
 * (`hasInvisible`, the predicate `launch.ts` applies to form values) and every
 * whitespace code point are dropped before the fold: an interior
 * `SORTIE\u200b_MANAGER_PORT`, a NBSP/tab inside the name, or a leading
 * `\uFEFFSORTIE_MANAGER_PORT` from a hand-written `.env` copied through a
 * rich-text editor used to fold to a key that matched nothing, so startup
 * silently ran on defaults and the same spelling rode into spawn children.
 * Env names never legitimately carry whitespace, so dropping every `\s` code
 * point cannot swallow a real operator variable. ZWJ/ZWNJ (`hasInvisible`
 * keeps them) stay: they change no env-name identity here and are not dropped.
 * Clean-ASCII keys (printable 0x21-0x7e: no whitespace, invisible, NFC or Turkish-fold
 * work to do) take the `isCleanAscii` fast path below; every exotic spelling keeps
 * this full fold.
 */
function isCleanAscii(k: string): boolean {
  for (let i = 0; i < k.length; i++) {
    const c = k.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) return false;
  }
  return true;
}

export function foldedKey(k: string): string {
  if (isCleanAscii(k)) return k.toUpperCase();
  let stripped = "";
  for (const ch of k) if (!hasInvisible(ch) && !/\s/.test(ch)) stripped += ch;
  return stripped.trim().normalize("NFC").replaceAll("\u0130", "I").replaceAll("\u0131", "I").toUpperCase();
}

/**
 * Separator-folded key for the manager namespace only: `_`/`-`/`.` runs collapse
 * to one `_`, so `SORTIE__MANAGER_PORT`, `SORTIE-MANAGER-PORT` and
 * `SORTIE.MANAGER.PORT` fold onto `SORTIE_MANAGER_PORT` beside the
 * case/invisible fold above. Env names are taken literally by children and by
 * `loadConfig`'s exact-spelling match, so a separator variant previously ran
 * on defaults at startup AND rode into spawn children. `foldedKey` itself
 * stays separator-exact (`PATH`, `TERM`): folding separators there would
 * rename an operator's own `MY-VAR`.
 */
export function foldedManagerKey(k: string): string {
  return foldedKey(k).replace(/[-.]+/g, "_").replace(/_+/g, "_");
}

/**
 * Inherited env for non-interactive sortie children (`sortieJSON`, `sshProbe`, the
 * collector, Paseo forwards, desktop): the operator's environment minus every
 * `SORTIE_MANAGER_*` setting (folded spellings included) and `XDG_CONFIG_HOME`. The
 * OTLP bearer must never reach those children — a remote workload can read its own
 * `/proc/<pid>/environ`, and a local `sortie` shim can too — and deleting the one
 * exact spelling from the parent env left every case/Turkish/padded variant behind.
 * `TERM` is untouched here: only terminals pin it (`sessionEnv`).
 * Spellings `loadConfig` rejects (case variants, Turkish İ, padded/invisible-infested
 * names) never take effect, but a child reads `env` literally: strip by the same fold,
 * not only the exact prefix, or a lowercase `sortie_manager_port` would ride along.
 */
/**
 * Memo of the last stripped env by reference: every spawn passes the same
 * `process.env` object, so re-folding every name per spawn re-did the same
 * entry order and folds. A WeakMap keyed on the env object returns the cached
 * strip only while the object's key count is unchanged — a key added or
 * deleted busts the memo; a value mutated in place would ride stale, so
 * callers must not mutate a memoized env (none does: `process.env` writes go
 * through `scrubOtlpEnv` at startup, before the first spawn). `sessionEnv`
 * spreads the result, so a caller mutating its copy cannot poison the cache.
 */
const childEnvMemo = new WeakMap<Record<string, string | undefined>, { keys: number; out: Record<string, string> }>();

export function childEnv(env: Record<string, string | undefined>): Record<string, string> {
  const hit = childEnvMemo.get(env);
  if (hit && Object.keys(env).length === hit.keys) return hit.out;
  // Null prototype: an env name spelled "__proto__" is data, not a prototype to mutate.
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const folded = foldedManagerKey(k);
    if (folded === "XDG_CONFIG_HOME" || folded.startsWith("SORTIE_MANAGER_")) continue;
    out[k] = v;
  }
  childEnvMemo.set(env, { keys: Object.keys(env).length, out });
  return out;
}

/**
 * Strip all SORTIE_MANAGER_* settings from terminal sortie children, including future
 * loadConfig additions. Never set the session token. Local shells (env/printenv) and remote
 * workloads (environment or /proc/<pid>/environ) must never read this fleet-wide credential.
 * Strip XDG_CONFIG_HOME too. It only relocates manager profiles.
 */
export function sessionEnv(env: Record<string, string | undefined>): Record<string, string> {
  // Same folded/trimmed strip as `childEnv` (a terminal child reads `env` literally, so a
  // lowercase `sortie_manager_port` must not ride in), plus the pinned TERM only terminals get.
  return { ...childEnv(env), TERM: "xterm-256color" };
}

/**
 * Delete every folded OTLP token spelling from a live env record (the process
 * env at startup). loadConfig refuses case/padded/invisible variants carrying
 * a value, so only the exact spelling can hold the ingest bearer in a serving
 * process; scrubbing by the same fold keeps any other spelling out of a future
 * raw-env spawn or proc-environ read. Defense in depth only, never the
 * mechanism: every spawn passes childEnv/sessionEnv at spawn.
 */
export function scrubOtlpEnv(env: Record<string, string | undefined>): void {
  // biome-ignore lint/nursery/noDynamicDelete: the folded spelling is the point; the exact name cannot be enumerated
  for (const k of Object.keys(env)) if (foldedManagerKey(k) === "SORTIE_MANAGER_OTLP_TOKEN") delete env[k];
}

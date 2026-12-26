/** Child env builders (`childEnv`, `sessionEnv`); leaf kept free of `config.ts`. */
import { hasInvisible } from "../invisible.ts";

/** Printable ASCII, 0x21 to 0x7e: such a key needs only the uppercase step of `foldedKey`. */
function isCleanAscii(k: string): boolean {
  for (let i = 0; i < k.length; i++) {
    const c = k.charCodeAt(i);
    if (c < 0x21 || c > 0x7e) return false;
  }
  return true;
}

/** Normalizes env key names (strips controls/invisibles/whitespace keeping ZWJ/ZWNJ, NFC, Turkish I/ı -> I, uppercase). */
export function foldedKey(k: string): string {
  if (isCleanAscii(k)) return k.toUpperCase();
  let stripped = "";
  for (const ch of k) if (!hasInvisible(ch) && !/\s/.test(ch)) stripped += ch;
  return stripped.trim().normalize("NFC").replaceAll("\u0130", "I").replaceAll("\u0131", "I").toUpperCase();
}

/** `foldedKey` plus collapsing `_`/`-`/`.` runs to `_` (matches `SORTIE_MANAGER_*` separator variants). */
export function foldedManagerKey(k: string): string {
  return foldedKey(k).replace(/[-.]+/g, "_").replace(/_+/g, "_");
}

/** Per-env memo (invalidated on key-count change; callers must treat returned object as immutable). */
const childEnvMemo = new WeakMap<Record<string, string | undefined>, { keys: number; out: Record<string, string> }>();

/** Env for non-terminal spawns: strips all `foldedManagerKey` `SORTIE_MANAGER_*` spellings (keeps `XDG_CONFIG_HOME`/`TERM`). Do not mutate result. */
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

/** `childEnv` + fixed `TERM` for terminal spawns (never include session token). */
export function sessionEnv(env: Record<string, string | undefined>): Record<string, string> {
  return { ...childEnv(env), TERM: "xterm-256color" };
}

/** Startup defense-in-depth: strips all `SORTIE_MANAGER_OTLP_TOKEN` spellings from `env` (`childEnv`/`sessionEnv` remain primary guard). */
export function scrubOtlpEnv(env: Record<string, string | undefined>): void {
  for (const k of Object.keys(env)) if (foldedManagerKey(k) === "SORTIE_MANAGER_OTLP_TOKEN") delete env[k];
}

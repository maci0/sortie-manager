import { hasInvisible } from "../invisible.ts";
import { MAX_TTL_SECONDS } from "../launchlimits.ts";
/**
 * Validate every untrusted form field for the command in `Schema.launch` (`sortie run` from
 * 0.17, otherwise `sortie up`). Pass each as one argv element without a shell to prevent extra flags.
 * Terminal argv (`termArgv`, `src/termargv.ts`) is a separate builder beside this one, not in it.
 */
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Schema } from "./sortie.ts";
import { errnoCode } from "./errno.ts";
import { LaunchError } from "./launcherror.ts";
import { headGraphemes } from "./text.ts";

const MAX_FIELD = 4096;
const MAX_ARGS = 64;
const PROVIDER_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/; // sortie's provider name rule
const PROVIDER_OPT = /^[A-Za-z0-9_.-]+=.*$/;

function text(name: string, v: unknown, allowEmpty = false): string | undefined {
  if (v === undefined || v === null || (v === "" && !allowEmpty)) return undefined;
  if (typeof v !== "string") throw new LaunchError(`${name} must be text`);
  // Graphemes, not UTF-16 units or code points: an astral character, a flag pair,
  // a ZWJ sequence and a combining sequence are each one character. The cheap
  // UTF-16 length gate keeps the segmenter off short fields; it can only skip
  // the exact count when units exceed the limit, never admit past it.
  // `headGraphemes(v, MAX_FIELD)` falls short of `v` exactly when `v` holds more
  // than MAX_FIELD graphemes (its code-point fallback on segmenter-less runtimes
  // is stricter still), so this is the same gate `src/text.ts` counts with.
  if (v.length > MAX_FIELD && headGraphemes(v, MAX_FIELD).length !== v.length) throw new LaunchError(`${name} is longer than ${MAX_FIELD} characters`);
  if (hasInvisible(v)) throw new LaunchError(`${name} contains control or invisible characters`);
  return v;
}

function existing(name: string, path: string | undefined, kind: "dir" | "file"): string | undefined {
  if (path === undefined) return undefined;
  if (!isAbsolute(path)) throw new LaunchError(`${name} must be an absolute path`);
  // Linux lookups are byte-exact, so an NFD input for an NFC-on-disk dir (or the reverse) only
  // opens in the stored form: try the value as given, then NFC, then NFD, and return the first
  // that exists so the cwd handed to spawn opens. APFS lookups ignore normalization, so there
  // the input spelling opens as given.
  let denied: unknown;
  for (const candidate of [path, path.normalize("NFC"), path.normalize("NFD")]) {
    let st: import("node:fs").Stats;
    try {
      st = statSync(candidate);
    } catch (e) {
      // A missing entry is "does not exist"; a permission failure on an existing
      // path (EACCES/EPERM, ENOTDIR past a file) is not: naming it missing sends
      // the operator to recreate a directory that is really unreadable.
      const code = errnoCode(e);
      if (code !== "ENOENT") denied = e;
      continue;
    }
    if (kind === "dir" ? !st.isDirectory() : !st.isFile()) throw new LaunchError(`${name} is not a ${kind === "dir" ? "directory" : "file"}: ${path}`);
    return candidate;
  }
  if (denied !== undefined) throw new LaunchError(`${name} cannot be checked: ${path}: ${denied instanceof Error ? denied.message : String(denied)}`);
  throw new LaunchError(`${name} does not exist: ${path}`);
}

function list(name: string, v: unknown, re?: RegExp): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > MAX_ARGS) throw new LaunchError(`${name} must be a list of at most ${MAX_ARGS} items`);
  return v.map((x, i) => {
    // A null/number/object item is no argument: `text` with allowEmpty folds null to ""
    // (its absent-value spelling for scalar fields), which would forward an empty-string
    // argv element the caller never named (sortie reads it as an empty profile argument).
    if (typeof x !== "string") throw new LaunchError(`${name}[${i}] must be text`);
    const s = text(`${name}[${i}]`, x, true) ?? "";
    if (re && !re.test(s)) throw new LaunchError(`${name}[${i}] is malformed`);
    return s;
  });
}

/** A boolean form field (`keep`): absent is no; a present non-boolean is refused, never read as no. `keep: 1`/`"true"` from a JSON client asks to keep the VM: reading it as false launches an ephemeral machine and destroys the checkout the operator asked to preserve, the same silent-drop every other field here refuses (`text`/`list`/`copyCount`). Presence with null counts as present-and-wrong, like a null list item. */
function flag(name: string, v: unknown): boolean {
  if (v === undefined) return false;
  if (typeof v !== "boolean") throw new LaunchError(`${name} must be a boolean`);
  return v;
}

function workloadTTL(spec: Record<string, unknown>, schema: Schema, limit: number | undefined, terminal: boolean): number | undefined {
  // A configured limit outside the global ceiling (or non-integer/NaN) must not widen it:
  // clamp to the global max so `ttlSeconds` alone can never outrun `MAX_TTL_SECONDS`.
  const configured = limit ?? MAX_TTL_SECONDS;
  const maximum = Number.isSafeInteger(configured) && configured >= 1 ? Math.min(configured, MAX_TTL_SECONDS) : MAX_TTL_SECONDS;
  const requested = spec.ttlSeconds;
  const seconds = requested === undefined ? limit : requested;
  if (seconds === undefined) return undefined;
  // Default TTL (no explicit ttlSeconds) comes from the clamped limit, so a limit above the
  // global ceiling still defaults to the ceiling, not beyond it.
  const effective = requested === undefined ? maximum : seconds;
  if (typeof effective !== "number" || !Number.isSafeInteger(effective) || effective < 1 || effective > maximum) {
    throw new LaunchError(`ttlSeconds must be an integer from 1 to ${maximum}`);
  }
  if (terminal) throw new LaunchError("Workload TTL requires a detached submission through the provisioning queue");
  if (schema.launch !== "run" || !schema.workloadTTL) throw new LaunchError("Workload TTL requires a sortie build advertising run --ttl");
  if (spec.profile === "shell") throw new LaunchError("Workload TTL requires a runnable profile; shell has no workload");
  if (flag("keep", spec.keep)) throw new LaunchError("Workload TTL cannot be combined with keeping the machine");
  return effective;
}

/** Returns argv after `sortie` and its working directory. */
export function launchArgv(raw: unknown, schema: Schema, opts?: { ttlLimit: number | undefined; terminal?: boolean }): { argv: string[]; cwd: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new LaunchError("launch request must be a JSON object");
  const r = raw as Record<string, unknown>; // narrowed object above; the cast only adds the index signature
  const ttlSeconds = workloadTTL(r, schema, opts?.ttlLimit, opts?.terminal === true);
  const cwd = existing("dir", text("dir", r.dir), "dir");
  if (!cwd) throw new LaunchError("dir is required: the local checkout to launch from");
  const argv: string[] = [];
  const backendIn = text("backend", r.backend);
  const backend = backendIn !== undefined ? schema.backends.find((b) => b.normalize("NFC") === backendIn.normalize("NFC")) : undefined;
  if (backendIn !== undefined && backend === undefined) throw new LaunchError(`backend must be one of ${schema.backends.join(", ")}`);
  if (backend !== undefined) {
    argv.push(`--backend=${backend}`);
  }
  const host = text("host", r.host);
  if (host !== undefined) {
    if (backend !== "ssh") throw new LaunchError("host applies to the ssh backend only");
    if (/\s/.test(host)) throw new LaunchError("host must not contain spaces");
    // ZWJ/ZWNJ are allowed inside a value (scripts that need them), but at a host's edge they
    // join nothing and render as nothing: a leading one shows as no host at all while sortie
    // receives a different host string. Interior ones stay.
    if (host.startsWith("\u200C") || host.startsWith("\u200D") || host.endsWith("\u200C") || host.endsWith("\u200D")) throw new LaunchError("host must not start or end with a zero-width joiner");
    argv.push(`--host=${host}`);
  }
  if (backend === "ssh" && host === undefined) throw new LaunchError("the ssh backend needs a host");
  const provider = text("provider", r.provider);
  if (provider !== undefined) {
    if (backend !== "provider") throw new LaunchError("provider applies to the provider backend only");
    if (!PROVIDER_NAME.test(provider)) throw new LaunchError("provider must be lowercase letters, digits and hyphens");
    argv.push(`--provider=${provider}`);
  }
  const providerOpts = list("providerOpts", r.providerOpts, PROVIDER_OPT);
  if (providerOpts.length && backend !== "provider") throw new LaunchError("providerOpts apply to the provider backend only");
  for (const o of providerOpts) argv.push(`--provider-opt=${o}`);
  const profileIn = text("profile", r.profile);
  // Enum identity folds to NFC like every other identity here (`existing` paths, preset/profile
  // names): an NFD spelling of a schema profile (macOS-typed) matches, and argv carries the
  // schema's own spelling, never the caller's variant sortie would refuse.
  const profile = profileIn !== undefined ? schema.profiles.find((p) => p.normalize("NFC") === profileIn.normalize("NFC")) : undefined;
  const profileFile = existing("profileFile", text("profileFile", r.profileFile), "file");
  if (profileIn !== undefined && profileFile !== undefined) throw new LaunchError("choose a profile or a profile file, not both");
  if (profileIn !== undefined && profile === undefined) throw new LaunchError(`profile must be one of ${schema.profiles.join(", ")}`);
  if (schema.launch === "up") {
    if (profile !== undefined) argv.push(`--profile=${profile}`);
    if (profileFile !== undefined) argv.push(`--profile-file=${profileFile}`);
  }
  // sortie rejects --env-file/--image for the gauntlet and shell profiles (the dialog hides
  // each where it does not apply): refuse them here with the reason instead of forwarding a
  // launch sortie will refuse.
  const scriptProfile = profileFile !== undefined || (profile !== undefined && profile !== "gauntlet" && profile !== "shell");
  const envFile = existing("envFile", text("envFile", r.envFile), "file");
  if (envFile !== undefined && !scriptProfile) throw new LaunchError("envFile applies to script profiles only, not gauntlet or shell");
  if (envFile !== undefined) argv.push(`--env-file=${envFile}`);
  const image = text("image", r.image);
  if (image !== undefined && !scriptProfile) throw new LaunchError("image applies to script profiles only, not gauntlet or shell");
  if (image !== undefined) argv.push(`--image=${image}`);
  const message = text("message", r.message);
  if (message !== undefined) argv.push(`--message=${message}`);
  if (flag("keep", r.keep)) argv.push("--keep");
  if (ttlSeconds !== undefined) argv.push(`--ttl=${ttlSeconds}s`);
  // No detach here: every caller launches detached already (`/ws/launch` and the copies runner
  // insert --detach after the command), so a spec flag would only duplicate it.
  const args = list("args", r.args);
  if (schema.launch === "up") return { argv: ["up", ...argv, ...(args.length ? ["--", ...args] : [])], cwd };
  // run: options, then PROFILE, then the profile's arguments verbatim. sortie takes a PROFILE
  // containing / as a script; profileFile is absolute, so it always has one.
  const positional = profile ?? profileFile;
  if (positional === undefined) throw new LaunchError("choose a profile or a profile file");
  return { argv: ["run", ...argv, positional, ...args], cwd };
}

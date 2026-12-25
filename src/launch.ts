import { hasInvisible } from "../invisible.ts";
import { MAX_TTL_SECONDS, NO_ARGS_PROFILES } from "../launchlimits.ts";
/**
 * Validate every untrusted form field for `sortie run`. Pass each as one argv element without a
 * shell to prevent extra flags. Terminal argv (`termArgv`, `src/termargv.ts`) is a separate
 * builder beside this one, not in it.
 */
import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Schema } from "./sortie.ts";
import { errnoCode } from "./errno.ts";
import { LaunchError } from "./launcherror.ts";
import { headGraphemes } from "./text.ts";

const MAX_FIELD = 4096;
/** sortie's limit for `--message` (`backend.MaxMessage`). */
const MAX_MESSAGE_BYTES = 4000;
const MAX_ARGS = 64;
const MAX_LABEL_VALUE_BYTES = 256;
/** sortie's provider name rule (`session.ValidProviderName`). */
export const PROVIDER_NAME: RegExp = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PROVIDER_OPT = /^[A-Za-z0-9_.-]+=.*$/;
/** sortie's session name & label key rule (`session.ValidName` / `session.ValidLabel`). */
const SESSION_NAME = /^[a-zA-Z][a-zA-Z0-9_.-]{0,62}$/;

/** Validates an SSH host field (`--host`) for both launch and doctor. */
export function validateHost(host: string): string {
  const checked = text("host", host);
  if (checked === undefined) throw new LaunchError("host is required");
  if (/\s/.test(checked)) throw new LaunchError("host must not contain spaces");
  // ZWJ/ZWNJ are allowed inside a value (scripts that need them), but at a host's edge they
  // join nothing and render as nothing: a leading one shows as no host at all while sortie
  // receives a different host string. Interior ones stay.
  if (checked.startsWith("\u200C") || checked.startsWith("\u200D") || checked.endsWith("\u200C") || checked.endsWith("\u200D")) {
    throw new LaunchError("host must not start or end with a zero-width joiner");
  }
  return checked;
}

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

/** The cloud agent message is prose: line feeds and tabs stay, as `sortie run --message` takes them, and a CRLF break becomes LF. Every other control is refused like in any field. */
function messageText(v: unknown): string | undefined {
  if (typeof v !== "string") return text("message", v);
  const lf = v.replaceAll("\r\n", "\n");
  if (text("message", lf.replace(/[\n\t]/g, " ")) === undefined) return undefined;
  const bytes = Buffer.byteLength(lf, "utf8");
  if (bytes > MAX_MESSAGE_BYTES) throw new LaunchError(`message is ${bytes} bytes, over the ${MAX_MESSAGE_BYTES}-byte limit`);
  return lf;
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
      // `stat` accepts a directory without search permission, and the spawn then fails naming sortie.
      if (kind === "dir" && st.isDirectory()) accessSync(candidate, constants.X_OK);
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
  if (!schema.workloadTTL) throw new LaunchError("Workload TTL requires a sortie build advertising run --ttl");
  if (spec.profile === "shell") throw new LaunchError("Workload TTL requires a runnable profile; shell has no workload");
  if (flag("keep", spec.keep)) throw new LaunchError("Workload TTL cannot be combined with keeping the machine");
  return effective;
}

/** Returns argv after `sortie` and its working directory. */
export function launchArgv(raw: unknown, schema: Schema, opts?: { ttlLimit: number | undefined; terminal?: boolean; count?: number }): { argv: string[]; cwd: string } {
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
    argv.push(`--host=${validateHost(host)}`);
  }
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
  const profilePath = existing("profileFile", text("profileFile", r.profileFile), "file");
  // `listProfiles` offers a symlink to a script, but sortie opens the script without following
  // links and refuses it: pass the target. `envFile` holds secrets, so sortie's refusal stands there.
  const profileFile = profilePath !== undefined && lstatSync(profilePath).isSymbolicLink() ? realpathSync(profilePath) : profilePath;
  if (profileIn !== undefined && profileFile !== undefined) throw new LaunchError("choose a profile or a profile file, not both");
  if (profileIn !== undefined && profile === undefined) throw new LaunchError(`profile must be one of ${schema.profiles.join(", ")}`);
  // Sortie rejects --image for gauntlet, shell and docker, and --env-file for shell.
  // Refuse them here with the reason instead of forwarding a launch sortie will refuse.
  const scriptProfile = profileFile !== undefined || (profile !== undefined && profile !== "gauntlet" && profile !== "shell");
  const envFile = existing("envFile", text("envFile", r.envFile), "file");
  if (envFile !== undefined) {
    if (profile === "shell") throw new LaunchError("envFile applies to gauntlet and script profiles only, not shell");
    argv.push(`--env-file=${envFile}`);
  }
  const image = text("image", r.image);
  if (image !== undefined) {
    if (!scriptProfile || profile === "docker") throw new LaunchError("image applies to script profiles only, not gauntlet, shell or docker");
    argv.push(`--image=${image}`);
  }
  const message = messageText(r.message);
  if (message !== undefined) {
    if (backend === "ssh" || backend === "provider") {
      throw new LaunchError(`message applies to cloud backends only, not ${backend}`);
    }
    argv.push(`--message=${message}`);
  }
  const sessionName = text("name", r.name);
  if (sessionName !== undefined) {
    if (!schema.sessionName) throw new LaunchError("session name requires a sortie build advertising run --name");
    if (!SESSION_NAME.test(sessionName) || sessionName.startsWith("bc-")) {
      throw new LaunchError("name must be 1-63 letters, digits, dots, underscores or hyphens, starting with a letter and excluding bc-");
    }
    if ((opts?.count ?? 1) > 1) throw new LaunchError("session name requires a single machine (copies = 1)");
    argv.push(`--name=${sessionName}`);
  }
  const labels = list("labels", r.labels);
  if (labels.length) {
    if (!schema.labels) throw new LaunchError("labels require a sortie build advertising run --label");
    for (let i = 0; i < labels.length; i++) {
      const pair = labels[i] ?? "";
      const eq = pair.indexOf("=");
      const k = eq > 0 ? pair.slice(0, eq) : "";
      const v = eq > 0 ? pair.slice(eq + 1) : "";
      if (eq <= 0 || !SESSION_NAME.test(k) || !v || Buffer.byteLength(v, "utf8") > MAX_LABEL_VALUE_BYTES) {
        throw new LaunchError(`labels[${i}] must be KEY=VALUE (valid key, non-empty value up to ${MAX_LABEL_VALUE_BYTES} bytes)`);
      }
      argv.push(`--label=${pair}`);
    }
  }
  const rendezvousIn = text("rendezvous", r.rendezvous);
  if (rendezvousIn !== undefined) {
    const allowed = schema.rendezvous;
    if (!allowed?.length) throw new LaunchError("rendezvous requires a sortie build advertising run --rendezvous");
    const rendezvous = allowed.find((v) => v.normalize("NFC") === rendezvousIn.normalize("NFC"));
    if (rendezvous === undefined) throw new LaunchError(`rendezvous must be one of ${allowed.join(", ")}`);
    if (backend === "ssh" || backend === "provider") throw new LaunchError(`rendezvous applies to cloud backends only, not ${backend}`);
    if ((rendezvous === "tailnet" || rendezvous === "boot") && backend === "agy") throw new LaunchError(`rendezvous=${rendezvous} requires the grok backend`);
    argv.push(`--rendezvous=${rendezvous}`);
  }
  if (flag("keep", r.keep)) argv.push("--keep");
  if (ttlSeconds !== undefined) argv.push(`--ttl=${ttlSeconds}s`);
  // No detach here: every caller launches detached already (`/ws/launch` and the copies runner
  // insert --detach after the command), so a spec flag would only duplicate it.
  const args = list("args", r.args);
  if (args.length && profile !== undefined && NO_ARGS_PROFILES.has(profile)) {
    throw new LaunchError(`the ${profile} profile takes no arguments`);
  }
  // run: options, then PROFILE, then the profile's arguments verbatim. sortie takes a PROFILE
  // containing / as a script; profileFile is absolute, so it always has one.
  const positional = profile ?? profileFile;
  if (positional === undefined) throw new LaunchError("choose a profile or a profile file");
  return { argv: ["run", ...argv, positional, ...args], cwd };
}

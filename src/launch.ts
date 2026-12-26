import { hasInvisible } from "../invisible.ts";
import { MAX_TTL_SECONDS, NO_ARGS_PROFILES } from "../launchlimits.ts";
/**
 * Checks every form field for `sortie run`, none of which is trusted, and passes each as one
 * argv element without a shell, so a value cannot add a flag. `src/termargv.ts` builds the
 * argv of terminals.
 */
import { accessSync, constants, lstatSync, realpathSync, statSync, type Stats } from "node:fs";
import { isAbsolute } from "node:path";
import type { Schema } from "./sortie.ts";
import { errnoCode } from "./errno.ts";
import { errMessage } from "./error.ts";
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
export const SESSION_NAME: RegExp = /^[a-zA-Z][a-zA-Z0-9_.-]{0,62}$/;

/** Validates an SSH host field (`--host`) for both launch and doctor. */
export function validateHost(host: string): string {
  const checked = text("SSH host", host);
  if (checked === undefined) throw new LaunchError("SSH host is required");
  if (/\s/.test(checked)) throw new LaunchError("SSH host must not contain spaces");
  // A ZWJ or ZWNJ may stand inside a value, but at the edge of a host it joins nothing and
  // shows as nothing, while sortie would receive another host.
  if (checked.startsWith("\u200C") || checked.startsWith("\u200D") || checked.endsWith("\u200C") || checked.endsWith("\u200D")) {
    throw new LaunchError("SSH host must not start or end with a zero-width joiner");
  }
  return checked;
}

function text(name: string, v: unknown, allowEmpty = false): string | undefined {
  if (v === undefined || v === null || (v === "" && !allowEmpty)) return undefined;
  if (typeof v !== "string") throw new LaunchError(`${name} must be text`);
  // Counted in graphemes: an emoji, a flag, a ZWJ sequence and a letter with its accents are
  // one character each. A value within the limit in UTF-16 units is within it in graphemes
  // too, which spares the segmenter; `headGraphemes` falls short of `v` exactly when `v` has
  // more than MAX_FIELD (its fallback without a segmenter counts code points, which is
  // stricter).
  if (v.length > MAX_FIELD && headGraphemes(v, MAX_FIELD).length !== v.length) throw new LaunchError(`${name}: longer than ${MAX_FIELD} characters`);
  if (hasInvisible(v)) throw new LaunchError(`${name}: control or invisible characters are not allowed`);
  return v;
}

/** The instructions for a cloud agent are prose: line feeds and tabs stay, as `sortie run --message` takes them, and CRLF becomes LF. Any other control character is refused, as in every field. */
function messageText(v: unknown): string | undefined {
  if (typeof v !== "string") return text("Instructions", v);
  const lf = v.replaceAll("\r\n", "\n");
  if (text("Instructions", lf.replace(/[\n\t]/g, " ")) === undefined) return undefined;
  const bytes = Buffer.byteLength(lf, "utf8");
  if (bytes > MAX_MESSAGE_BYTES) throw new LaunchError(`Instructions: ${bytes} bytes, over the ${MAX_MESSAGE_BYTES}-byte limit`);
  return lf;
}

/** The path in the spelling that exists on disk, or a refusal that names the field. */
export function existing(name: string, path: string | undefined, kind: "dir" | "file"): string | undefined {
  if (path === undefined) return undefined;
  if (!isAbsolute(path)) throw new LaunchError(`${name} must be an absolute path`);
  // Linux looks names up byte for byte, so an NFD input misses a directory that is NFC on disk
  // (or the reverse). Try the value as given, then NFC, then NFD, and return the first that
  // exists, so that the spawn finds its working directory. APFS ignores normalization: there
  // the input opens as given.
  let denied: unknown;
  for (const candidate of [path, path.normalize("NFC"), path.normalize("NFD")]) {
    let st: Stats;
    try {
      st = statSync(candidate);
      // `stat` accepts a directory without search permission, and the spawn then fails naming sortie.
      if (kind === "dir" && st.isDirectory()) accessSync(candidate, constants.X_OK);
    } catch (e) {
      // Only ENOENT means missing. A permission failure (EACCES, EPERM, ENOTDIR past a file)
      // reported as missing would send the operator to create a directory that exists and
      // cannot be read.
      const code = errnoCode(e);
      if (code !== "ENOENT") denied = e;
      continue;
    }
    if (kind === "dir" ? !st.isDirectory() : !st.isFile()) throw new LaunchError(`${name} is not a ${kind === "dir" ? "directory" : "file"}: ${path}`);
    return candidate;
  }
  if (denied !== undefined) throw new LaunchError(`${name} cannot be checked: ${path}: ${errMessage(denied)}`);
  throw new LaunchError(`${name} does not exist: ${path}`);
}

const matchNfc = (list: readonly string[], value: string): string | undefined => {
  const nfc = value.normalize("NFC");
  return list.find((item) => item.normalize("NFC") === nfc);
};

function list(name: string, item: string, v: unknown, re?: RegExp): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > MAX_ARGS) throw new LaunchError(`${name} must be a list of at most ${MAX_ARGS} items`);
  return v.map((x, i) => {
    // `text` turns null into undefined, which the next line would turn into "": sortie would
    // read an empty profile argument that nobody typed.
    if (typeof x !== "string") throw new LaunchError(`${item} ${i + 1} must be text`);
    const s = text(`${item} ${i + 1}`, x, true) ?? "";
    if (re && !re.test(s)) throw new LaunchError(`${item} ${i + 1} must be KEY=VALUE`);
    return s;
  });
}

/** A boolean form field (`keep`): absent is no, anything but a boolean is refused, null included. A JSON client that sends `keep: 1` wants to keep the VM; read as no, it would lose the checkout with the machine. */
function flag(name: string, v: unknown): boolean {
  if (v === undefined) return false;
  if (typeof v !== "boolean") throw new LaunchError(`${name} must be a boolean`);
  return v;
}

function workloadTTL(spec: Record<string, unknown>, schema: Schema, limit: number | undefined, terminal: boolean): number | undefined {
  // The limit can only lower MAX_TTL_SECONDS: one above it, or not a whole number, counts as
  // the maximum.
  const configured = limit ?? MAX_TTL_SECONDS;
  const maximum = Number.isSafeInteger(configured) && configured >= 1 ? Math.min(configured, MAX_TTL_SECONDS) : MAX_TTL_SECONDS;
  const requested = spec.ttlSeconds;
  const seconds = requested === undefined ? limit : requested;
  if (seconds === undefined) return undefined;
  // Without ttlSeconds the lifetime is the limit, clamped as above.
  const effective = requested === undefined ? maximum : seconds;
  if (typeof effective !== "number" || !Number.isSafeInteger(effective) || effective < 1 || effective > maximum) {
    throw new LaunchError(`Workload lifetime must be a whole number of seconds from 1 to ${maximum}`);
  }
  if (terminal) throw new LaunchError("A workload lifetime needs a launch through the queue: turn off Attach when it starts");
  if (!schema.workloadTTL) throw new LaunchError("A workload lifetime needs a sortie that has run --ttl");
  if (spec.profile === "shell") throw new LaunchError("The shell profile has no workload that could end, so it takes no lifetime");
  if (flag("keep", spec.keep)) throw new LaunchError("A workload lifetime and keeping the VM exclude each other");
  return effective;
}

/** Returns argv after `sortie` and its working directory. */
export function launchArgv(raw: unknown, schema: Schema, opts?: { ttlLimit: number | undefined; terminal?: boolean; count?: number }): { argv: string[]; cwd: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new LaunchError("launch request must be a JSON object");
  const r = raw as Record<string, unknown>; // narrowed object above; the cast only adds the index signature
  const ttlSeconds = workloadTTL(r, schema, opts?.ttlLimit, opts?.terminal === true);
  const cwd = existing("Checkout", text("Checkout", r.dir), "dir");
  if (!cwd) throw new LaunchError("Checkout is required: the folder on this computer to launch from");
  const argv: string[] = [];
  const backendIn = text("Backend", r.backend);
  const backend = backendIn !== undefined ? matchNfc(schema.backends, backendIn) : undefined;
  if (backendIn !== undefined && backend === undefined) throw new LaunchError(`Backend must be one of ${schema.backends.join(", ")}`);
  if (backend !== undefined) {
    argv.push(`--backend=${backend}`);
  }
  const host = text("SSH host", r.host);
  if (host !== undefined) {
    if (backend !== "ssh") throw new LaunchError("SSH host applies to the ssh backend only");
    argv.push(`--host=${validateHost(host)}`);
  }
  const provider = text("Provider", r.provider);
  if (provider !== undefined) {
    if (backend !== "provider") throw new LaunchError("Provider applies to the provider backend only");
    if (!PROVIDER_NAME.test(provider)) throw new LaunchError("Provider must be lowercase letters, digits and hyphens");
    argv.push(`--provider=${provider}`);
  }
  const providerOpts = list("Provider options", "Provider option", r.providerOpts, PROVIDER_OPT);
  if (providerOpts.length && backend !== "provider") throw new LaunchError("Provider options apply to the provider backend only");
  for (const o of providerOpts) argv.push(`--provider-opt=${o}`);
  const profileIn = text("Profile", r.profile);
  // Compared in NFC, as every name here is, so a profile typed in NFD on macOS matches; the
  // argv carries the schema's own spelling.
  const profile = profileIn !== undefined ? matchNfc(schema.profiles, profileIn) : undefined;
  const profilePath = existing("Profile file", text("Profile file", r.profileFile), "file");
  // `listProfiles` offers a symlink to a script, but sortie opens the script without following
  // links and refuses it: pass the target. `envFile` holds secrets, so sortie's refusal stands there.
  const profileFile = profilePath !== undefined && lstatSync(profilePath).isSymbolicLink() ? realpathSync(profilePath) : profilePath;
  if (profileIn !== undefined && profileFile !== undefined) throw new LaunchError("Choose a profile or a profile file, not both");
  if (profileIn !== undefined && profile === undefined) throw new LaunchError(`Profile must be one of ${schema.profiles.join(", ")}`);
  // sortie refuses --image for gauntlet, shell and docker, and --env-file for shell: refuse
  // them here and say why.
  const scriptProfile = profileFile !== undefined || (profile !== undefined && profile !== "gauntlet" && profile !== "shell");
  const envFile = existing("Env file", text("Env file", r.envFile), "file");
  if (envFile !== undefined) {
    if (profile === "shell") throw new LaunchError("Env file applies to gauntlet and script profiles only, not shell");
    argv.push(`--env-file=${envFile}`);
  }
  const image = text("Container image", r.image);
  if (image !== undefined) {
    if (!scriptProfile || profile === "docker") throw new LaunchError("Container image applies to script profiles only, not gauntlet, shell or docker");
    argv.push(`--image=${image}`);
  }
  const message = messageText(r.message);
  if (message !== undefined) {
    if (backend === "ssh" || backend === "provider") {
      throw new LaunchError(`Instructions apply to cloud backends only, not ${backend}`);
    }
    argv.push(`--message=${message}`);
  }
  const sessionName = text("Session name", r.name);
  if (sessionName !== undefined) {
    if (!schema.sessionName) throw new LaunchError("A session name needs a sortie that has run --name");
    if (!SESSION_NAME.test(sessionName) || sessionName.startsWith("bc-")) {
      throw new LaunchError("Session name must be 1 to 63 letters, digits, dots, underscores or hyphens, starting with a letter but not with bc-");
    }
    if ((opts?.count ?? 1) > 1) throw new LaunchError("A session name is for a single machine: set Machines to 1");
    argv.push(`--name=${sessionName}`);
  }
  const labels = list("Labels", "Label", r.labels);
  if (labels.length) {
    if (!schema.labels) throw new LaunchError("Labels need a sortie that has run --label");
    for (let i = 0; i < labels.length; i++) {
      const pair = labels[i] ?? "";
      const eq = pair.indexOf("=");
      const k = eq > 0 ? pair.slice(0, eq) : "";
      const v = eq > 0 ? pair.slice(eq + 1) : "";
      if (eq <= 0 || !SESSION_NAME.test(k) || !v || Buffer.byteLength(v, "utf8") > MAX_LABEL_VALUE_BYTES) {
        throw new LaunchError(`Label ${i + 1} must be KEY=VALUE, with a key like a session name and a value of 1 to ${MAX_LABEL_VALUE_BYTES} bytes`);
      }
      argv.push(`--label=${pair}`);
    }
  }
  const rendezvousIn = text("Rendezvous", r.rendezvous);
  if (rendezvousIn !== undefined) {
    const allowed = schema.rendezvous;
    if (!allowed?.length) throw new LaunchError("Rendezvous needs a sortie that has run --rendezvous");
    const rendezvous = matchNfc(allowed, rendezvousIn);
    if (rendezvous === undefined) throw new LaunchError(`Rendezvous must be one of ${allowed.join(", ")}`);
    if (backend === "ssh" || backend === "provider") throw new LaunchError(`Rendezvous applies to cloud backends only, not ${backend}`);
    if ((rendezvous === "tailnet" || rendezvous === "boot") && backend === "agy") throw new LaunchError(`Rendezvous ${rendezvous} needs the grok backend`);
    argv.push(`--rendezvous=${rendezvous}`);
  }
  const holdMode = text("Agent hold", r.holdMode);
  if (holdMode !== undefined) {
    if (holdMode !== "no-hold" && holdMode !== "hold") throw new LaunchError("Agent hold must be no-hold or hold");
    if (backend !== undefined && backend !== "grok") throw new LaunchError("Agent hold applies to the grok backend only");
    if (holdMode === "no-hold") {
      if (!schema.noHold) throw new LaunchError("No hold needs a sortie that has run --no-hold");
      argv.push("--no-hold");
    } else {
      if (!schema.hold) throw new LaunchError("Keep holding needs a sortie that has run --hold");
      argv.push("--hold");
    }
  }
  if (flag("keep", r.keep)) argv.push("--keep");
  if (ttlSeconds !== undefined) argv.push(`--ttl=${ttlSeconds}s`);
  // No --detach here: both callers insert it after the command (`detachedArgv`).
  const args = list("Profile arguments", "Profile argument", r.args);
  if (args.length && profile !== undefined && NO_ARGS_PROFILES.has(profile)) {
    throw new LaunchError(`The ${profile} profile takes no arguments`);
  }
  // run: options, then PROFILE, then the profile's arguments as they are. sortie takes a
  // PROFILE with a / in it as a script, and profileFile is absolute.
  const positional = profile ?? profileFile;
  if (positional === undefined) throw new LaunchError("Choose a profile or a profile file");
  return { argv: ["run", ...argv, positional, ...args], cwd };
}

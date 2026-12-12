import { MAX_TTL_SECONDS } from "./launch-budget.ts";
import { SESSION_ID } from "./session.ts";
/**
 * Validate every untrusted form field for the command in `Schema.launch` (`sortie run` from
 * 0.17, otherwise `sortie up`). Pass each as one argv element without a shell to prevent extra flags.
 * Also builds terminal argv (`termArgv`): the browser supplies only kind/mode, the server builds
 * every argv element here beside `launchArgv`, never accepting browser-supplied argv.
 */
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Schema } from "./sortie.ts";
import { errnoCode } from "./errno.ts";
import { componentsScript } from "./components.ts";

const MAX_FIELD = 4096;
const MAX_ARGS = 64;
const PROVIDER_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/; // sortie's provider name rule
const PROVIDER_OPT = /^[A-Za-z0-9_.-]+=.*$/;
/** C0/C1 controls, lone surrogates, and invisible format characters (U+00AD, U+061C, U+180E,
 * U+200B-U+200F, U+202A-U+202E, U+2060-U+206F, U+FEFF, U+FFF9-U+FFFB, variation selectors
 * U+FE00-U+FE0F and U+E0100-U+E01EF, tag characters U+E0000-U+E0FFF). Spawn encodes a lone surrogate as U+FFFD, silently
 * rewriting the value validated here; JSON "\ud800" reaches this check as a lone surrogate,
 * which for..of yields as a single code point in D800-DFFF. Invisibles are rejected outright:
 * they carry no display width, so a host or message showing one value while sortie receives
 * another cannot be told apart by eye. ZWJ/ZWNJ (U+200C/U+200D) stay allowed for scripts that
 * need them inside a word; they change no identity at a boundary.
 * Every field here is an identity or a single argv token, never free prose. */
function hasControlOrLoneSurrogate(v: string): boolean {
  for (const ch of v) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0xd800 && cp <= 0xdfff)) return true;
    if (
      (cp >= 0x200b && cp <= 0x200f && cp !== 0x200c && cp !== 0x200d) ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2060 && cp <= 0x206f) ||
      cp === 0xfeff ||
      cp === 0x00ad ||
      cp === 0x061c ||
      cp === 0x180e ||
      (cp >= 0xfff9 && cp <= 0xfffb) ||
      (cp >= 0xfe00 && cp <= 0xfe0f) ||
      (cp >= 0xe0100 && cp <= 0xe01ef) ||
      (cp >= 0xe0000 && cp <= 0xe0fff)
    )
      return true;
  }
  return false;
}

export class LaunchError extends Error {}

function text(name: string, v: unknown, allowEmpty = false): string | undefined {
  if (v === undefined || v === null || (v === "" && !allowEmpty)) return undefined;
  if (typeof v !== "string") throw new LaunchError(`${name} must be text`);
  // Code points, not UTF-16 units: an astral character is one character, counted once.
  if (v.length > MAX_FIELD) {
    let count = 0;
    for (const _ch of v) {
      if (++count > MAX_FIELD) throw new LaunchError(`${name} is longer than ${MAX_FIELD} characters`);
    }
  }
  if (hasControlOrLoneSurrogate(v)) throw new LaunchError(`${name} contains control or invisible characters`);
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
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_ARGS) throw new LaunchError(`${name} must be a list of at most ${MAX_ARGS} items`);
  return v.map((x, i) => {
    const s = text(`${name}[${i}]`, x, true) ?? "";
    if (re && !re.test(s)) throw new LaunchError(`${name}[${i}] is malformed`);
    return s;
  });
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
  if (spec.keep === true) throw new LaunchError("Workload TTL cannot be combined with keeping the machine");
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
  const backend = text("backend", r.backend);
  if (backend !== undefined) {
    if (!schema.backends.includes(backend)) throw new LaunchError(`backend must be one of ${schema.backends.join(", ")}`);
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
  const profile = text("profile", r.profile);
  const profileFile = existing("profileFile", text("profileFile", r.profileFile), "file");
  if (profile !== undefined && profileFile !== undefined) throw new LaunchError("choose a profile or a profile file, not both");
  if (profile !== undefined && !schema.profiles.includes(profile)) throw new LaunchError(`profile must be one of ${schema.profiles.join(", ")}`);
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
  if (r.keep === true) argv.push("--keep");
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

/** Terminal `show` commit id (moved from `src/server.ts` beside the other argv builder): 7 to 40 lowercase hex digits, guarded before the remote shell splice in `termArgv`. */
const COMMIT_ID = /^[0-9a-f]{7,40}$/;

/** Terminal tabs supply only the kind. The server builds every argv. The session-id value object is enforced here, for every kind, not left to each caller: an unvalidated id becomes a sortie flag (`attach --help`) or an ssh target the builder never meant to admit. */
export function termArgv(kind: string, id: string, mode: string | null): string[] | null {
  if (!SESSION_ID.test(id)) return null;
  switch (kind) {
    case "attach":
      return ["attach", id];
    case "logs":
      return ["logs", id];
    case "shell":
      return ["ssh", id, "--"];
    case "session-shell":
      return ["ssh", id, "--", `cd "$HOME/.sortie/${id}" && exec "\${SHELL:-sh}" -l`];
    case "components":
      // Only check and update exist (the HTTP twin at `POST .../components` refuses the rest):
      // any other mode would silently run an update.
      return mode === "check" || mode === "update" ? ["ssh", id, componentsScript(id, mode === "check")] : null;
    case "dmesg":
      return ["ssh", id, "dmesg --follow"];
    case "show":
      // mode is a commit id from the machine's own log; sortie ssh starts in the checkout for gauntlet.
      return mode !== null && COMMIT_ID.test(mode) ? ["ssh", id, `git --no-pager show --stat --patch --color=always ${mode}`] : null;
    default:
      return null;
  }
}

import { foldedManagerKey } from "./childenv.ts";
import { hasInvisible } from "../invisible.ts";
import { codepoint } from "../codepoint.ts";
import { MAX_TTL_SECONDS, type LaunchLimits } from "../launchlimits.ts";
import { historyConfig, type HistoryConfig } from "./history.ts";
import { errnoCode } from "./errno.ts";
import { errMessage } from "./error.ts";
import { readNomad, type Nomad } from "./nomad.ts";
import type { CollectTimers } from "./timers.ts";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** The server binds loopback only: every route can spawn shells on remote machines. */
export const BIND_HOST = "127.0.0.1";
const DEFAULT_PORT = 7777;
const DEFAULT_INTERVAL_S = 2;
const MAX_INTERVAL_S = 60;

export type Config = {
  launchLimits?: LaunchLimits;
  history?: HistoryConfig;
  port: number;
  /** Sortie executable, a PATH name or an absolute path. */
  sortie: string;
  /** Seconds between telemetry samples on each watched machine. */
  intervalS: number;
  /** Millisecond clock for every elapsed-time read server.ts makes: cache lifetimes, token-rate readings, probe/HTTP durations, process uptime, log-line `ts` stamps, and the failure logs in sortie.ts/copies.ts. Monotonic by default (server.ts), so an NTP step cannot stretch or void a TTL; a test drives it instead. Advancing this clock expires a cache entry; spawn/collector deadlines fire off `timers` (below), and a seeded test drives the two from one queue so the same advance does both. */
  now?: () => number;
  /** Timer seam for spawned-call deadlines (`collectOutput` timeout/grace in `sortieJSON` and ssh probes), the queue/stall deadlines in `Provisioning`/`Collector`, and every server-scope deadline (terminal/desktop stall teardown, Paseo tunnel readiness, orphan grace, idle-collector park, provisioning-kill and components-claim heartbeat): production real timers by default; a seeded test passes its simulated queue so advancing simulated time fires a timeout instead of waiting real milliseconds — the same queue `cfg.now` reads. */
  timers?: CollectTimers;
  /** Fresh request-id source for `x-request-id` minting and log correlation. Crypto UUIDs by default (server.ts); a test or simulation passes a counter so a replay carries the same ids. Never a credential: the session token is always minted from `crypto.getRandomValues` in `main`. */
  requestId?: () => string;
  /** Profile-save temp-name source (`src/profiles.ts`): production `pid-<uuid>` by default; a test or simulation passes a counter so a replay names the same tmp path. Never a credential. */
  tmpName?: () => string;
  /** Provisioning job-id source (`src/provisioning.ts`): production crypto UUIDs by default; a test or simulation passes a counter so a replay lists the same job ids. Never a credential. */
  jobId?: () => string;
  /** Custom profile script directory. */
  profilesDir: string;
  nomad?: Nomad;
  otlpToken?: string;
  /** Telemetry stall watchdog (ms) for `Collector`: a stream with no parsed sample for this long is killed and retried. Production default derived from intervalS (collector.ts: at least 60 s, two intervals plus 30 s); a test passes a short value to fire the watchdog in real time. */
  stallMs?: number;
  /** Grace (ms) after a keepOnClose terminal socket closes before its still-running local client process is group-killed: a detached launch client exits on its own once provisioned, so a client still alive past the grace is wedged holding its pty and streaming slot. Production default: `PROVISION_RUNTIME_MS` for a launch, ten minutes for an update (server.ts); a test passes a short value to fire it in real time. */
  orphanMs?: number;
};

export class ConfigError extends Error {}

/** Values arrive from the shell or a `.env` file, where padding is common: trim once here so every key treats it the same way. */
function trimmed(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  return v === "" ? undefined : v;
}

/**
 * Free-text values (paths, the sortie name) keep an interior invisible only as
 * a silent second spelling: a directory name carrying U+200B is distinct
 * from the same name without it, so a value pasted through a rich-text editor
 * silently relocates profiles, history or the sortie binary while every dump
 * looks right. `intIn` and the OTLP shape check already refuse such a value
 * by failing their grammar; refuse it here by name, like `launch.ts` refuses
 * invisibles in form values. ZWJ/ZWNJ (`hasInvisible` keeps them) stay
 * allowed for path names that carry them.
 */
function noInvisible(name: string, raw: string | undefined, v: string): string {
  if (hasInvisible(v)) throw new ConfigError(`${name} contains control or invisible characters, got ${JSON.stringify(raw)}`);
  return v;
}

function intIn(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  const v = trimmed(raw);
  if (v === undefined) return fallback;
  if (!/^\d+$/.test(v)) throw new ConfigError(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  const n = Number(v);
  // Past 2^53 Number() rounds ("9007199254740993" reads as ...992): out of range here either way, but say so without printing the rounded value as the input.
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be in ${min}..${max}, got ${v}`);
  return n;
}

function absDir(name: string, raw: string | undefined, fallback: string): string {
  const v = trimmed(raw);
  if (v === undefined) return fallback;
  noInvisible(name, raw, v);
  if (!isAbsolute(v) || v.includes("\u0000")) throw new ConfigError(`${name} must be an absolute path, got ${JSON.stringify(raw)}`);
  return v;
}

/**
 * A profiles dir naming an existing non-directory (a regular file, a FIFO) is
 * not a directory configuration can redeem: every save fails downstream
 * (`EEXIST`/`ENOTDIR` from mkdir/write) and every list returns empty, so the
 * operator's first symptom is a 500 or a silently empty profile list, days
 * after the typo. Fail at startup naming the variable instead. A path that
 * does not exist yet is fine here: `saveProfile` creates it with mode 0o700.
 */
function ensureUsableDir(name: string, dir: string): string {
  // Linux lookups are byte-exact, so an NFD spelling of an NFC-on-disk dir (or the reverse)
  // misses the real directory and `saveProfile` would create a second, byte-distinct twin
  // beside it, splitting profiles across two dirs. Like `existing()` in launch.ts and the
  // doctor dir in server.ts, try the value as given, then NFC, then NFD, and use the first
  // spelling that exists; a dir in none of them is created later under the given spelling.
  for (const candidate of new Set([dir, dir.normalize("NFC"), dir.normalize("NFD")])) {
    let st: import("node:fs").Stats;
    try {
      st = statSync(candidate);
    } catch (e) {
      if (errnoCode(e) === "ENOENT") continue;
      throw new ConfigError(`${name} is not a usable directory, got ${JSON.stringify(dir)}: ${errMessage(e)}`);
    }
    if (!st.isDirectory()) throw new ConfigError(`${name} is not a directory, got ${JSON.stringify(dir)}`);
    // Files the manager writes are 0700, but a hand-made or restored profile
    // (0644 is common) is readable by other local users through a 0755 dir, and a
    // group-writable dir lets them replace the scripts a launch runs.
    // Refuse at startup naming the variable like the inline-Nomad-token and
    // history gates, instead of serving readable scripts. A dir that does
    // not exist yet is created 0700 by `saveProfile` (`mkdir` mode), so only
    // an existing dir is judged.
    if ((st.mode & 0o077) !== 0) throw new ConfigError(`${name} is not a private directory, got ${JSON.stringify(dir)}: mode must have no group/other access`);
    return candidate;
  }
  return dir;
}

const KNOWN_KEYS = new Set(["SORTIE_MANAGER_MAX_MACHINES", "SORTIE_MANAGER_MAX_TTL_SECONDS", "SORTIE_MANAGER_HISTORY", "SORTIE_MANAGER_HISTORY_WATCH", "SORTIE_MANAGER_ALERT_ROUTES", "SORTIE_MANAGER_OTLP_TOKEN", "SORTIE_MANAGER_NOMAD", "SORTIE_MANAGER_PORT", "SORTIE_MANAGER_SORTIE", "SORTIE_MANAGER_INTERVAL", "SORTIE_MANAGER_PROFILES_DIR", "XDG_CONFIG_HOME", "HOME"]);

/**
 * The environment selects settings and the optional Nomad catalog. Bun auto-loads `.env` files
 * into `process.env` before this runs (real environment wins), so a stray
 * `.env` beside the checkout silently sets these variables: see README.
 */
export function loadConfig(env: Record<string, string | undefined>): Config {
  // A misspelled or retired SORTIE_MANAGER_* key must abort startup, not be silently ignored
  // while the server runs on defaults the operator thinks they overrode (`SORTIE_MANAGER_PROT`
  // would otherwise leave the port at 7777). Empty values count as unset, as everywhere else.
  // The two non-prefixed keys this loader reads (`XDG_CONFIG_HOME`, `HOME` — the default profiles
  // dir's sources) get the same exact-spelling rule: `xdg_config_home=/cfg` in a hand-written
  // `.env` used to be silently ignored while the profiles dir stayed at the homedir default the
  // operator believed they relocated. An inexact spelling still counts as unset only when its
  // value is empty/whitespace-only, like every other variable.
  for (const k of Object.keys(env).sort(codepoint)) {
    // Env names are case-sensitive and these keys are SCREAMING_SNAKE_CASE: a
    // lower- or mixed-case, Turkish-İ, or padded spelling (`sortie_manager_port=9999`,
    // `SORTİE_MANAGER_PORT=9999`, `" SORTIE_MANAGER_PORT"=9999` in a hand-written
    // .env) matches no known key at its exact spelling and would otherwise be
    // silently ignored while the server runs on defaults the operator thinks
    // they overrode. One fold (foldedManagerKey) covers all three — and invisible
    // characters anywhere in the name (a U+200B inside the prefix, a leading
    // BOM), plus separator variants (`SORTIE__MANAGER_PORT`, `SORTIE-MANAGER-PORT`),
    // which the same fold drops here and in the child-env strips. The
    // exact known spellings are the only ones that take effect.
    if (KNOWN_KEYS.has(k) || trimmed(env[k]) === undefined) continue;
    const folded = foldedManagerKey(k);
    if (folded.startsWith("SORTIE_MANAGER_") || folded === "XDG_CONFIG_HOME" || folded === "HOME") {
      throw new ConfigError(`${k} is not a known configuration variable (known: ${[...KNOWN_KEYS].sort(codepoint).join(", ")}; variable names are case-sensitive)`);
    }
  }
  // XDG_CONFIG_HOME only relocates the default profiles dir: validate it only when that default
  // is actually used, so an explicit SORTIE_MANAGER_PROFILES_DIR cannot be blocked by it.
  // The HOME-derived fallback is validated the same way when used: HOME=relative/home otherwise
  // bypasses the absolute-path check and yields a cwd-relative profiles dir.
  const profilesDirRaw = trimmed(env.SORTIE_MANAGER_PROFILES_DIR);
  let configHome: string;
  if (profilesDirRaw !== undefined) {
    configHome = join(homedir(), ".config");
  } else if (trimmed(env.XDG_CONFIG_HOME) !== undefined) {
    configHome = absDir("XDG_CONFIG_HOME", env.XDG_CONFIG_HOME, "");
  } else if (trimmed(env.HOME) !== undefined) {
    configHome = join(absDir("HOME", env.HOME, ""), ".config");
  } else {
    // homedir() fallback (passwd entry when HOME unset): check the result, not the source.
    configHome = join(homedir(), ".config");
    if (!isAbsolute(configHome)) throw new ConfigError(`HOME must be an absolute path, got ${JSON.stringify(homedir())}`);
  }
  const sortie = trimmed(env.SORTIE_MANAGER_SORTIE) ?? "sortie";
  noInvisible("SORTIE_MANAGER_SORTIE", env.SORTIE_MANAGER_SORTIE, sortie);
  // `.` and `..` are separators without a separator: left through, they name
  // the cwd (or its parent) and every spawn fails obscurely downstream.
  // A NUL would truncate or throw at spawn. Both fail here, naming the variable.
  // A leading `-` is a flag, not a PATH name: `Bun.spawn(["-rf", ...])` looks
  // up an option of the spawner, never an executable, so `-rf`/`--help` would
  // pass every shape check and fail only at the first spawn with a message
  // blaming the missing binary. An absolute path starts with `/`, never `-`.
  // A space in a PATH name is a command line (`sortie --verbose`); in an absolute path it is part of the path.
  if ((/\s/.test(sortie) && !isAbsolute(sortie)) || sortie === "." || sortie === ".." || sortie.startsWith("-") || sortie.includes("\u0000")) {
    throw new ConfigError(`SORTIE_MANAGER_SORTIE must be a PATH name or an absolute path, got ${JSON.stringify(env.SORTIE_MANAGER_SORTIE)}`);
  }
  // Both separators, not the host's `sep`: a relative path written with the
  // other OS's separator must not pass as a PATH name on this host either.
  if ((sortie.includes("/") || sortie.includes("\\")) && !isAbsolute(sortie)) {
    throw new ConfigError(`SORTIE_MANAGER_SORTIE must be a PATH name or an absolute path, got ${JSON.stringify(env.SORTIE_MANAGER_SORTIE)}`);
  }
  const profilesDirIn = profilesDirRaw === undefined ? join(configHome, "sortie-manager", "profiles") : absDir("SORTIE_MANAGER_PROFILES_DIR", env.SORTIE_MANAGER_PROFILES_DIR, join(configHome, "sortie-manager", "profiles"));
  const profilesDir = ensureUsableDir("SORTIE_MANAGER_PROFILES_DIR", profilesDirIn);
  const path = trimmed(env.SORTIE_MANAGER_NOMAD);
  let nomad: Nomad | undefined;
  if (path) {
    noInvisible("SORTIE_MANAGER_NOMAD", env.SORTIE_MANAGER_NOMAD, path);
    if (!isAbsolute(path)) throw new ConfigError(`SORTIE_MANAGER_NOMAD must be an absolute path, got ${JSON.stringify(env.SORTIE_MANAGER_NOMAD)}`);
    try { nomad = readNomad(path); }
    catch (e) {
      // Name the cause (missing, unreadable, invalid catalog) without echoing catalog
      // contents: readNomad throws bare Errors, so the errno / JSON detail here is
      // structural, never job or token text. A relative path used to report the same
      // generic line as a corrupt catalog, sending the operator to debug JSON.
      const code = errnoCode(e);
      const cause = code ?? (e instanceof SyntaxError ? "invalid JSON" : "invalid catalog");
      throw new ConfigError(`SORTIE_MANAGER_NOMAD must point to a valid absolute Nomad catalog file (${cause})`);
    }
  }
  const otlpToken = trimmed(env.SORTIE_MANAGER_OTLP_TOKEN);
  if (otlpToken && !/^[A-Za-z0-9_-]{43,128}$/.test(otlpToken)) {
    throw new ConfigError("SORTIE_MANAGER_OTLP_TOKEN must contain 43 to 128 base64url characters");
  }
  let history: HistoryConfig | undefined;
  try {
    // ALERT_ROUTES reaches historyConfig untrimmed-value-wise: loadConfig trim
    // already makes a whitespace-only value empty, and historyConfig names a
    // separators-only list (`,`/` , `) as no destination. Passing the raw
    // value when trimmed() collapses it to undefined would default a
    // spaces-only routes value to `history` — alerts recorded at a destination
    // the operator never selected — while `,` refused. Pass the trimmed value
    // only when the raw value is non-empty after trim; an explicitly present
    // but empty/whitespace routes value passes through as the trimmed-empty
    // string historyConfig refuses, so both spellings name the variable.
    const routesRaw = env.SORTIE_MANAGER_ALERT_ROUTES;
    const routes = routesRaw !== undefined && trimmed(routesRaw) === undefined ? "" : trimmed(routesRaw);
    // HISTORY_WATCH gets the same present-but-empty/whitespace-only refusal
    // ALERT_ROUTES does below: trimmed() would collapse it to unset, so a
    // blanked watch line in `.env` used to collect nothing at startup with
    // history still on — silently, naming no variable. The raw spelling
    // passes through untrimmed when present (historyConfig trims each id);
    // an absent value stays undefined.
    const watchRaw = env.SORTIE_MANAGER_HISTORY_WATCH;
    const watch = watchRaw !== undefined && trimmed(watchRaw) === undefined ? "" : watchRaw;
    history = historyConfig(trimmed(env.SORTIE_MANAGER_HISTORY), watch, routes);
  } catch (error) {
    if (error instanceof Error) throw new ConfigError(error.message);
    throw error;
  }
  const maxMachines = intIn("SORTIE_MANAGER_MAX_MACHINES", env.SORTIE_MANAGER_MAX_MACHINES, 0, 1, 10_000);
  const maxTtlSeconds = intIn("SORTIE_MANAGER_MAX_TTL_SECONDS", env.SORTIE_MANAGER_MAX_TTL_SECONDS, 0, 1, MAX_TTL_SECONDS);
  return {
    ...(maxMachines || maxTtlSeconds ? { launchLimits: { ...(maxMachines ? { maxMachines } : {}), ...(maxTtlSeconds ? { maxTtlSeconds } : {}) } } : {}),
    ...(history ? { history } : {}),
    ...(otlpToken ? { otlpToken } : {}),
    ...(nomad ? { nomad } : {}),
    port: intIn("SORTIE_MANAGER_PORT", env.SORTIE_MANAGER_PORT, DEFAULT_PORT, 1, 65535),
    sortie,
    intervalS: intIn("SORTIE_MANAGER_INTERVAL", env.SORTIE_MANAGER_INTERVAL, DEFAULT_INTERVAL_S, 1, MAX_INTERVAL_S),
    profilesDir,
  };
}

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
  /** Injected millisecond clock for tests, read for elapsed time and log stamps alike. Without it `src/clock.ts` picks the default for each use: monotonic for durations and TTLs, so an NTP step cannot stretch or void one, and the wall clock for log lines. It expires cache entries only: spawn and collector deadlines fire off `timers`, so a seeded test drives both from one queue. */
  now?: () => number;
  /** Timers behind spawn deadlines (`collectOutput`), the queue and stall deadlines in `Provisioning` and `Collector`, and every deadline in server.ts. Real timers by default; a seeded test passes its simulated queue, the one `now` reads, so advancing simulated time fires a timeout without waiting. */
  timers?: CollectTimers;
  /** Source of fresh `x-request-id` values, `Bun.randomUUIDv7` by default (`src/requestid.ts`); a test passes a counter so a replay carries the same ids. Never a credential: `main` mints the session token from `crypto.getRandomValues`. */
  requestId?: () => string;
  /** Source of profile-save temp names (`src/profiles.ts`), `pid-<uuid>` by default; a test passes a counter so a replay names the same path. Never a credential. */
  tmpName?: () => string;
  /** Source of provisioning job ids (`src/provisioning.ts`), `Bun.randomUUIDv7` by default; a test passes a counter so a replay lists the same ids. Never a credential. */
  jobId?: () => string;
  /** Custom profile script directory. */
  profilesDir: string;
  nomad?: Nomad;
  otlpToken?: string;
  /** Telemetry stall watchdog (ms) for `Collector`: a stream with no parsed sample for this long is killed and retried. Derived from `intervalS` by default (collector.ts: two intervals plus 30 s, at least 60 s); a test passes a short value to fire it in real time. */
  stallMs?: number;
  /** Grace (ms) between the close of a keepOnClose terminal socket and the group kill of its local client. A detached launch client exits on its own once provisioned, so one still alive past the grace is wedged and holds its pty and streaming slot. Default: `PROVISION_RUNTIME_MS` for a launch, ten minutes for an update (server.ts); a test passes a short value to fire it in real time. */
  orphanMs?: number;
};

export class ConfigError extends Error {}

/** Values arrive from the shell or a `.env` file, where padding is common: trim once here so every key treats it the same way. */
function trimmed(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  return v === "" ? undefined : v;
}

/**
 * An invisible character in a free-text value (a path, the sortie name) makes a
 * second spelling that looks the same: a directory name carrying U+200B is not
 * the directory without it, so a value pasted from a rich-text editor would
 * move profiles, history or the sortie binary while every dump looks right.
 * Refuse it by name, as `launch.ts` does for form values; the grammars of
 * `intIn` and the OTLP token refuse it already. ZWJ and ZWNJ, which
 * `hasInvisible` keeps, stay allowed in path names.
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
  // The error quotes the text typed: past 2^53 Number() rounds ("9007199254740993" reads as
  // ...992).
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
 * Refuses at startup, naming the variable, a profiles path that exists and is
 * not a directory: every save would fail (`EEXIST`/`ENOTDIR`) and every list
 * read as empty, so the typo would show up days later as a 500 or a missing
 * profile. A path that does not exist yet is fine: `saveProfile` creates it
 * with mode 0700.
 */
function ensureUsableDir(name: string, dir: string): string {
  // Linux looks names up byte for byte, so an NFD spelling of a directory that is NFC on disk (or
  // the reverse) misses it, and `saveProfile` would create a twin beside it. As in `existing()`
  // (launch.ts) and the doctor dir (server.ts), take the first of given, NFC and NFD spelling that
  // exists; with none, the given one is created later.
  for (const candidate of new Set([dir, dir.normalize("NFC"), dir.normalize("NFD")])) {
    let st: import("node:fs").Stats;
    try {
      st = statSync(candidate);
    } catch (e) {
      if (errnoCode(e) === "ENOENT") continue;
      throw new ConfigError(`${name} is not a usable directory, got ${JSON.stringify(dir)}: ${errMessage(e)}`);
    }
    if (!st.isDirectory()) throw new ConfigError(`${name} is not a directory, got ${JSON.stringify(dir)}`);
    // The files the manager writes are 0700, but a hand-made or restored profile is often 0644,
    // which other local users can read through a 0755 directory, and in a group-writable one they
    // can replace the scripts a launch runs. Refused like an inline Nomad token or a readable
    // history file.
    if ((st.mode & 0o077) !== 0) throw new ConfigError(`${name} is not a private directory, got ${JSON.stringify(dir)}: mode must have no group/other access`);
    return candidate;
  }
  return dir;
}

const KNOWN_KEYS = new Set(["SORTIE_MANAGER_MAX_MACHINES", "SORTIE_MANAGER_MAX_TTL_SECONDS", "SORTIE_MANAGER_HISTORY", "SORTIE_MANAGER_HISTORY_WATCH", "SORTIE_MANAGER_ALERT_ROUTES", "SORTIE_MANAGER_OTLP_TOKEN", "SORTIE_MANAGER_NOMAD", "SORTIE_MANAGER_PORT", "SORTIE_MANAGER_SORTIE", "SORTIE_MANAGER_INTERVAL", "SORTIE_MANAGER_PROFILES_DIR", "XDG_CONFIG_HOME", "HOME"]);

/**
 * Reads the settings and the optional Nomad catalog. Bun loads `.env` files into `process.env`
 * before this runs (the real environment wins), so a stray `.env` beside the checkout sets these
 * variables too: see README.
 */
export function loadConfig(env: Record<string, string | undefined>): Config {
  // A misspelled or retired SORTIE_MANAGER_* key aborts startup: ignored, `SORTIE_MANAGER_PROT`
  // would leave the port at 7777 while the operator believes it changed. `XDG_CONFIG_HOME` and
  // `HOME`, from which the default profiles directory comes, follow the same rule. Empty values
  // count as unset, as everywhere.
  for (const k of Object.keys(env).sort(codepoint)) {
    // Only the exact spelling takes effect. `foldedManagerKey`, which the child-env strips share,
    // catches the others: `sortie_manager_port`, `SORTİE_MANAGER_PORT`, a padded name in a
    // hand-written .env, invisible characters (a U+200B in the prefix, a leading BOM) and separator
    // variants (`SORTIE__MANAGER_PORT`, `SORTIE-MANAGER-PORT`).
    if (KNOWN_KEYS.has(k) || trimmed(env[k]) === undefined) continue;
    const folded = foldedManagerKey(k);
    if (folded.startsWith("SORTIE_MANAGER_") || folded === "XDG_CONFIG_HOME" || folded === "HOME") {
      throw new ConfigError(`${k} is not a known configuration variable (known: ${[...KNOWN_KEYS].sort(codepoint).join(", ")}; variable names are case-sensitive)`);
    }
  }
  // XDG_CONFIG_HOME and HOME only place the default profiles dir, so they are checked only when it
  // is used: an explicit SORTIE_MANAGER_PROFILES_DIR must not be blocked by them. A relative HOME
  // would put the profiles under the working directory.
  const profilesDirRaw = trimmed(env.SORTIE_MANAGER_PROFILES_DIR);
  let configHome: string;
  if (profilesDirRaw !== undefined) {
    configHome = join(homedir(), ".config");
  } else if (trimmed(env.XDG_CONFIG_HOME) !== undefined) {
    configHome = absDir("XDG_CONFIG_HOME", env.XDG_CONFIG_HOME, "");
  } else if (trimmed(env.HOME) !== undefined) {
    configHome = join(absDir("HOME", env.HOME, ""), ".config");
  } else {
    // With HOME unset, homedir() reads the passwd entry: check what it returned.
    configHome = join(homedir(), ".config");
    if (!isAbsolute(configHome)) throw new ConfigError(`HOME must be an absolute path, got ${JSON.stringify(homedir())}`);
  }
  const sortie = trimmed(env.SORTIE_MANAGER_SORTIE) ?? "sortie";
  noInvisible("SORTIE_MANAGER_SORTIE", env.SORTIE_MANAGER_SORTIE, sortie);
  // `.` and `..` name the working directory or its parent, a NUL truncates or throws at spawn, and
  // a leading `-` reads as an option: each would fail only at the first spawn, with a message that
  // blames a missing binary. A space in a PATH name is a command line (`sortie --verbose`); in an
  // absolute path it is part of the path.
  if ((/\s/.test(sortie) && !isAbsolute(sortie)) || sortie === "." || sortie === ".." || sortie.startsWith("-") || sortie.includes("\u0000")) {
    throw new ConfigError(`SORTIE_MANAGER_SORTIE must be a PATH name or an absolute path, got ${JSON.stringify(env.SORTIE_MANAGER_SORTIE)}`);
  }
  // Both separators, whatever the host's: a relative path in the other OS's spelling must not pass
  // as a PATH name.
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
      // Name the cause (missing, unreadable, invalid catalog) without quoting the catalog:
      // readNomad throws bare Errors, and the errno or JSON verdict used here never holds job or
      // token text.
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
    // A value that is present but blank goes to historyConfig as "", which it refuses by name. As
    // undefined it would mean unset: alerts would go to the default route, `history`, which nobody
    // chose.
    const routesRaw = env.SORTIE_MANAGER_ALERT_ROUTES;
    const routes = routesRaw !== undefined && trimmed(routesRaw) === undefined ? "" : trimmed(routesRaw);
    // The same for a blank watch list, which would otherwise collect nothing with history on and
    // say nothing. A list with text in it goes on untrimmed: historyConfig trims each id.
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

import { foldedManagerKey } from "./childenv.ts";
import { hasInvisible } from "../invisible.ts";
import { codepoint } from "../codepoint.ts";
import { MAX_TTL_SECONDS, type LaunchLimits } from "../launchlimits.ts";
import { historyConfig, type HistoryConfig } from "./history.ts";
import { errnoCode } from "./errno.ts";
import { errMessage } from "./error.ts";
import { readNomad, type Nomad } from "./nomad.ts";
import type { CollectTimers } from "./timers.ts";
import { statSync, type Stats } from "node:fs";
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
  /** Injectable ms clock for tests (default: monotonic for durations/TTLs, wall for logs). */
  now?: () => number;
  /** Injectable timer queue for tests (spawn, collector, provisioning, server deadlines). */
  timers?: CollectTimers;
  /** Injectable `x-request-id` generator for tests (default `Bun.randomUUIDv7`; never used for session tokens). */
  requestId?: () => string;
  /** Source of profile-save temp names (`src/profiles.ts`), `pid-<uuid>` by default; a test passes a counter so a replay names the same path. Never a credential. */
  tmpName?: () => string;
  /** Source of provisioning job ids (`src/provisioning.ts`), `Bun.randomUUIDv7` by default; a test passes a counter so a replay lists the same ids. Never a credential. */
  jobId?: () => string;
  /** Custom profile script directory. */
  profilesDir: string;
  nomad?: Nomad;
  otlpToken?: string;
  /** Collector stall watchdog override in ms (default `max(60s, 2*intervalS + 30s)`). */
  stallMs?: number;
  /** Post-close orphan grace override in ms for `keepOnClose` terminals (default: `PROVISION_RUNTIME_MS` launch / 10 min update). */
  orphanMs?: number;
};

export class ConfigError extends Error {}

/** Values arrive from the shell or a `.env` file, where padding is common: trim once here so every key treats it the same way. */
function trimmed(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  return v === "" ? undefined : v;
}

/** Rejects invisible/control characters in free-text config values (allows ZWJ/ZWNJ via `hasInvisible`). */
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

/** Validates existing profiles dir at startup (must be a private 0700 directory; resolves NFC/NFD on Linux; missing dir is created on first save). */
function ensureUsableDir(name: string, dir: string): string {
  for (const candidate of new Set([dir, dir.normalize("NFC"), dir.normalize("NFD")])) {
    let st: Stats;
    try {
      st = statSync(candidate);
    } catch (e) {
      if (errnoCode(e) === "ENOENT") continue;
      throw new ConfigError(`${name} is not a usable directory, got ${JSON.stringify(dir)}: ${errMessage(e)}`);
    }
    if (!st.isDirectory()) throw new ConfigError(`${name} is not a directory, got ${JSON.stringify(dir)}`);
    // Refuse group/other permissions (hand-made 0644 profiles would be exposed via a 0755 dir).
    if ((st.mode & 0o077) !== 0) throw new ConfigError(`${name} is not a private directory, got ${JSON.stringify(dir)}: mode must have no group/other access`);
    return candidate;
  }
  return dir;
}

const KNOWN_KEYS = new Set(["SORTIE_MANAGER_MAX_MACHINES", "SORTIE_MANAGER_MAX_TTL_SECONDS", "SORTIE_MANAGER_HISTORY", "SORTIE_MANAGER_HISTORY_WATCH", "SORTIE_MANAGER_ALERT_ROUTES", "SORTIE_MANAGER_OTLP_TOKEN", "SORTIE_MANAGER_NOMAD", "SORTIE_MANAGER_PORT", "SORTIE_MANAGER_SORTIE", "SORTIE_MANAGER_INTERVAL", "SORTIE_MANAGER_PROFILES_DIR", "XDG_CONFIG_HOME", "HOME"]);

/** Parses `SORTIE_MANAGER_*` env vars (including Bun-loaded `.env`) and optional Nomad catalog; aborts on unknown/variant keys. */
export function loadConfig(env: Record<string, string | undefined>): Config {
  for (const k of Object.keys(env).sort(codepoint)) {
    // Reject misspelled, retired, or folded case/separator/invisible variants of managed/XDG/HOME keys.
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
  // Reject relative paths, `.`/`..`, NUL, leading `-`, or spaces in bare PATH names.
  if (((/\s/.test(sortie) || sortie.includes("/") || sortie.includes("\\")) && !isAbsolute(sortie)) || sortie === "." || sortie === ".." || sortie.startsWith("-") || sortie.includes("\u0000")) {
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

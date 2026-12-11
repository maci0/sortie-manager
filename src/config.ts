import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";

/** The server binds loopback only: every route can spawn shells on remote machines. */
export const BIND_HOST = "127.0.0.1";
const DEFAULT_PORT = 7777;
const DEFAULT_INTERVAL_S = 2;
const MAX_INTERVAL_S = 60;

/** A child (terminal sortie) must not inherit the manager's own SORTIE_MANAGER_* settings. */
export const SESSION_ENV_DENY = ["SORTIE_MANAGER_SORTIE", "SORTIE_MANAGER_PORT", "SORTIE_MANAGER_INTERVAL", "SORTIE_MANAGER_PROFILES_DIR"] as const;

export function sessionEnv(env: Record<string, string | undefined>, token: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && !(SESSION_ENV_DENY as readonly string[]).includes(k)) out[k] = v;
  }
  out.TERM = "xterm-256color";
  out.SORTIE_MANAGER_SESSION_TOKEN = token;
  return out;
}

export type Config = {
  port: number;
  /** sortie executable, a PATH name or an absolute path. */
  sortie: string;
  /** Seconds between telemetry samples on each watched machine. */
  intervalS: number;
  /** Millisecond clock for cache lifetimes and token-rate readings; the wall clock unless a test drives it. */
  now?: () => number;
  /** Custom profile script directory. */
  profilesDir: string;
};

export class ConfigError extends Error {}

function intIn(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigError(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  const n = Number(raw);
  if (n < min || n > max) throw new ConfigError(`${name} must be in ${min}..${max}, got ${n}`);
  return n;
}

function absDir(name: string, raw: string | undefined, fallback: string): string {
  if (raw === undefined || raw === "") return fallback;
  if (!isAbsolute(raw)) throw new ConfigError(`${name} must be an absolute path, got ${JSON.stringify(raw)}`);
  return raw;
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const configHome = absDir("XDG_CONFIG_HOME", env.XDG_CONFIG_HOME, join(homedir(), ".config"));
  const sortie = env.SORTIE_MANAGER_SORTIE || "sortie";
  if (sortie.includes(sep) && !isAbsolute(sortie)) {
    throw new ConfigError(`SORTIE_MANAGER_SORTIE must be a PATH name or an absolute path, got ${JSON.stringify(sortie)}`);
  }
  return {
    port: intIn("SORTIE_MANAGER_PORT", env.SORTIE_MANAGER_PORT, DEFAULT_PORT, 1, 65535),
    sortie,
    intervalS: intIn("SORTIE_MANAGER_INTERVAL", env.SORTIE_MANAGER_INTERVAL, DEFAULT_INTERVAL_S, 1, MAX_INTERVAL_S),
    profilesDir: absDir(
      "SORTIE_MANAGER_PROFILES_DIR",
      env.SORTIE_MANAGER_PROFILES_DIR,
      join(configHome, "sortie-manager", "profiles"),
    ),
  };
}

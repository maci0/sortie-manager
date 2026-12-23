import { defined } from "../defined.ts";
/**
 * Seeded structure-aware fuzzing for startup configuration (`src/config.ts`)
 * and the bounded route labels (`src/route.ts`).
 *
 * Go beyond unit samples of untrusted .env strings (case variants, Turkish İ, padded names,
 * invisible-infested names and values, huge numerics) and request paths (mutated session IDs, overlong profile segments).
 * `loadConfig` must match an independent model of documented acceptance and values,
 * rejecting with its own `ConfigError` naming the expected variable. `sessionEnv` strips
 * exactly keys folding to the manager prefix or `XDG_CONFIG_HOME`, keeping rejected
 * spellings out of terminal children; invisible/control characters in free-text
 * path/sortie values are rejected by name in both model and code. `routeOf` must
 * return only enumerated labels even for
 * malformed paths to bound metric cardinality. Set FUZZ_SEED / FUZZ_ITERS to replay or
 * extend. Failures print seed and input.
 */
import { expect, test } from "bun:test";
import { isAbsolute, join } from "node:path";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";
import { ConfigError, loadConfig } from "../src/config.ts";
import { sessionEnv } from "../src/childenv.ts";
import { routeOf } from "../src/route.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(600);

// Independent model of loadConfig's rules (config.test.ts states them in
// prose; this re-derives them so a drift in either direction fails here).

const KNOWN_KEYS = new Set(["SORTIE_MANAGER_PORT", "SORTIE_MANAGER_SORTIE", "SORTIE_MANAGER_INTERVAL", "SORTIE_MANAGER_PROFILES_DIR", "XDG_CONFIG_HOME", "HOME"]);
// Independent model of hasInvisible (invisible.ts) for single code points: invisible.ts
// feeds the fold one code point at a time, so this predicate mirrors its ranges.
const cpInvisible = (cp: number): boolean =>
  cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0xd800 && cp <= 0xdfff) ||
  ((cp >= 0x200b && cp <= 0x200f && cp !== 0x200c && cp !== 0x200d) ||
    (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2060 && cp <= 0x206f) || cp === 0xfeff ||
    cp === 0x00ad || cp === 0x034f || cp === 0x061c || cp === 0x180e || (cp >= 0xfff9 && cp <= 0xfffb) ||
    (cp >= 0x180b && cp <= 0x180d) || cp === 0x180f || (cp >= 0x115f && cp <= 0x1160) || (cp >= 0x17b4 && cp <= 0x17b5) ||
    cp === 0x3164 || cp === 0xffa0 ||
    (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef) ||
    (cp >= 0xe0000 && cp <= 0xe0fff));
const cpHasInvisible = (s: string): boolean => {
  for (const ch of s) if (cpInvisible(ch.codePointAt(0) ?? 0)) return true;
  return false;
};
const fold = (k: string): string => {
  let stripped = "";
  for (const ch of k) if (!cpInvisible(ch.codePointAt(0) ?? 0) && !/\s/.test(ch)) stripped += ch;
  return stripped.trim().normalize("NFC").replaceAll("\u0130", "I").replaceAll("\u0131", "I").toUpperCase();
};
const trimmed = (raw: string | undefined): string | undefined => {
  const v = raw?.trim();
  return v === "" ? undefined : v;
};

type ModelLoad = { ok: true; port: number; intervalS: number; sortie: string; profilesDir: string } | { ok: false; name: string; unknownKey?: string };

function modelLoadConfig(env: Record<string, string>): ModelLoad {
  for (const k of Object.keys(env).sort()) {
    if (KNOWN_KEYS.has(k) || trimmed(env[k]) === undefined) continue;
    const folded = fold(k);
    if (folded.startsWith("SORTIE_MANAGER_") || folded === "XDG_CONFIG_HOME" || folded === "HOME") return { ok: false, name: k, unknownKey: k };
  }
  const profilesDirRaw = trimmed(env.SORTIE_MANAGER_PROFILES_DIR);
  const absDir = (name: string, raw: string | undefined): { err: string } | { v: string } => {
    const v = trimmed(raw);
    return v === undefined || !isAbsolute(v) || v.includes("\u0000") || cpHasInvisible(v) ? { err: name } : { v };
  };
  let configHome: string;
  if (profilesDirRaw !== undefined) {
    configHome = "/unused-when-profiles-dir-is-explicit";
  } else if (trimmed(env.XDG_CONFIG_HOME) !== undefined) {
    const r = absDir("XDG_CONFIG_HOME", env.XDG_CONFIG_HOME);
    if ("err" in r) return { ok: false, name: r.err };
    configHome = r.v;
  } else if (trimmed(env.HOME) !== undefined) {
    const r = absDir("HOME", env.HOME);
    if ("err" in r) return { ok: false, name: r.err };
    configHome = join(r.v, ".config");
  } else {
    // Generation forbids this branch (it would consult the host homedir());
    // reaching it means the generator, not the model, is wrong.
    throw new Error("generation invariant violated: no profiles-dir source");
  }
  const sortie = trimmed(env.SORTIE_MANAGER_SORTIE) ?? "sortie";
  if (cpHasInvisible(sortie)) return { ok: false, name: "SORTIE_MANAGER_SORTIE" };
  if (/\s/.test(sortie) || sortie === "." || sortie === ".." || sortie.startsWith("-") || sortie.includes("\u0000")) return { ok: false, name: "SORTIE_MANAGER_SORTIE" };
  if ((sortie.includes("/") || sortie.includes("\\")) && !isAbsolute(sortie)) return { ok: false, name: "SORTIE_MANAGER_SORTIE" };
  let profilesDir: string;
  if (profilesDirRaw !== undefined) {
    const r = absDir("SORTIE_MANAGER_PROFILES_DIR", env.SORTIE_MANAGER_PROFILES_DIR);
    if ("err" in r) return { ok: false, name: r.err };
    profilesDir = r.v;
  } else {
    profilesDir = join(configHome, "sortie-manager", "profiles");
  }
  // ensureUsableDir rejects only an existing non-directory; generation names
  // nonexistent paths or existing directories only (its file case is
  // unit-tested in config.test.ts), so it never fires here.
  const intIn = (name: string, raw: string | undefined, fallback: number, min: number, max: number): { err: string } | { v: number } => {
    const v = trimmed(raw);
    if (v === undefined) return { v: fallback };
    if (!/^\d+$/.test(v)) return { err: name };
    const n = Number(v);
    return !Number.isSafeInteger(n) || n < min || n > max ? { err: name } : { v: n };
  };
  const port = intIn("SORTIE_MANAGER_PORT", env.SORTIE_MANAGER_PORT, 7777, 1, 65535);
  if ("err" in port) return { ok: false, name: port.err };
  const intervalS = intIn("SORTIE_MANAGER_INTERVAL", env.SORTIE_MANAGER_INTERVAL, 2, 1, 60);
  if ("err" in intervalS) return { ok: false, name: intervalS.err };
  return { ok: true, port: port.v, intervalS: intervalS.v, sortie, profilesDir };
}

const BASE_KEYS = ["SORTIE_MANAGER_PORT", "SORTIE_MANAGER_INTERVAL", "SORTIE_MANAGER_SORTIE", "SORTIE_MANAGER_PROFILES_DIR", "SORTIE_MANAGER_TOKEN", "SORTIE_MANAGER_PROT", "SORTIE_MANAGER_PORTS", "XDG_CONFIG_HOME", "HOME", "PATH", "EDITOR"] as const;
const VALUES = ["", " ", "9999", "7777", "1", "65535", "65536", "0", "61", "60", "2", "abc", "1.5", "-1", "+1", "007", "1e3", "sortie", "/opt/s", "rel/path", "bin/sortie", ".", "..", "a b", "a\tb", "x\u0000y", "/abs/path", "/xdg-fuzz", "/home-fuzz", "relative", "tok", "/", "/tmp", "/nonexistent-fuzz/profiles", "bin\\sortie", "9".repeat(40), "9".repeat(5000), "9007199254740993"] as const;

function mutateKey(rand: () => number, key: string): string {
  let out = "";
  for (const ch of key) {
    const r = rand();
    if (r < 0.1) out += pick(rand, ["i", "\u0131", "\u0130", "s", "\u017f", "o", "a", "e", "_", " "] as const);
    else if (r < 0.2) out += ch.toLowerCase();
    else if (r < 0.24) out += `${ch}\u0307`; // precomposed-vs-combining İ spellings
    else out += ch;
  }
  if (rand() < 0.15) out = pick(rand, [" ", "\t", ""] as const) + out;
  if (rand() < 0.2) {
    // Invisible insertions anywhere in the name (incl. a leading BOM): the fold drops
    // them, so an infested spelling of a known key is rejected as unknown and stripped.
    const ch = pick(rand, ["\u200b", "\ufeff", "\u00ad", "\u202e", "\u200e", "\u2060", "\u0007", "\u200c", "\u200d"] as const);
    const at = Math.floor(rand() * (out.length + 1));
    out = out.slice(0, at) + ch + out.slice(at);
  }
  if (rand() < 0.1) out += pick(rand, [" ", "\t", ""] as const);
  return out;
}

function fuzzConfigEnv(rand: () => number): Record<string, string> {
  const env: Record<string, string> = { XDG_CONFIG_HOME: "/xdg-fuzz", HOME: "/home-fuzz" };
  for (let i = 0, n = 1 + Math.floor(rand() * 4); i < n; i++) {
    const base = pick(rand, BASE_KEYS);
    env[rand() < 0.4 ? mutateKey(rand, base) : base] = pick(rand, VALUES);
  }
  // Generation invariant (see the model): keep one profiles-dir source so
  // loadConfig never takes its host-homedir fallback branch.
  if (trimmed(env.SORTIE_MANAGER_PROFILES_DIR) === undefined && trimmed(env.XDG_CONFIG_HOME) === undefined && trimmed(env.HOME) === undefined) env.XDG_CONFIG_HOME = "/xdg-fuzz";
  return env;
}

test("fuzz: loadConfig matches an independent model and sessionEnv strips exactly the folded manager keys", () => {
  const rand = rng(SEED);
  for (let i = 0; i < ITERS; i++) {
    const env = fuzzConfigEnv(rand);
    const where = `iter ${i} seed ${SEED} env ${JSON.stringify(env).slice(0, 400)}`;
    const want = modelLoadConfig(env);
    if (want.ok) {
      let cfg: ReturnType<typeof loadConfig>;
      try {
        cfg = loadConfig(env);
      } catch (e) {
        // `ensureUsableDir` judges an existing dir on disk (group/other refusal);
        // the value-only model cannot see it, so that one refusal is in-contract.
        if (e instanceof ConfigError && e.message.includes("is not a private directory")) continue;
        throw new Error(`${where} model accepts but loadConfig threw: ${e}`, { cause: e });
      }
      expect([cfg.port, cfg.intervalS, cfg.sortie, cfg.profilesDir], `${where} accepted config`).toEqual([want.port, want.intervalS, want.sortie, want.profilesDir]);
    } else {
      let err: unknown = null;
      try {
        loadConfig(env);
      } catch (e) {
        err = e;
      }
      expect(err, `${where} rejected`).toBeInstanceOf(ConfigError);
      const msg = (err as Error).message;
      // The profiles-dir privacy gate judges the dir on disk before later
      // variable checks, so it can name SORTIE_MANAGER_PROFILES_DIR ahead of
      // the model's first failing variable; that refusal is in-contract.
      expect(msg.includes("is not a private directory") || msg.includes(want.name), `${where} names the variable: ${msg}`).toBe(true);
      if (want.unknownKey !== undefined) expect(msg, `${where} unknown-key wording`).toContain("is not a known configuration variable");
    }
    // Pair across the terminal boundary: a spelling startup rejects by the
    // fold must be stripped from the child environment by the same fold.
    const childEnv: Record<string, string | undefined> = { ...env };
    // ZWJ/ZWNJ are kept by hasInvisible, so they survive the fold and stay off the
    // manager prefix: a near-miss operator variable rides along untouched in both.
    if (rand() < 0.3) childEnv["SORTIE\u200d_MANAGER_PORT"] = "1";
    if (rand() < 0.3) childEnv.PATH = undefined;
    if (rand() < 0.3) childEnv[mutateKey(rand, "SORTIE_MANAGER_TOKEN")] = "x";
    const expected: Record<string, string> = {};
    for (const [k, v] of Object.entries(childEnv)) {
      if (v === undefined) continue;
      const f = fold(k);
      if (f === "XDG_CONFIG_HOME" || f.startsWith("SORTIE_MANAGER_")) continue;
      expected[k] = v;
    }
    expected.TERM = "xterm-256color";
    const child = sessionEnv(childEnv);
    expect(child, `${where} sessionEnv`).toEqual(expected);
    for (const k of Object.keys(child)) {
      const f = fold(k);
      expect(f.startsWith("SORTIE_MANAGER_") || f === "XDG_CONFIG_HOME", `${where} no manager key reaches a terminal: ${JSON.stringify(k)}`).toBe(false);
    }
  }
});

// routeOf fuzz

const FIXED_ROUTES = new Set(["/api/history", "/api/logs", "/api/nomad", "/api/meta", "/api/perf", "/api/sessions", "/api/prune", "/api/gauntlet", "/api/otlp/v1/traces", "/api/doctor", "/api/launch", "/api/provisioning", "/api/profiles"]);
const SESSION_ROUTE = /^\/api\/sessions\/(?:\d{8}|\d{4})-\d{6}(?:\/(probe|pull|release|components|kill|paseo|artifacts|timeline))?$/;
const PROVISIONING_ROUTE = /^\/api\/provisioning\/[a-f0-9-]{36}$/;
const PROFILE_ROUTE = /^\/api\/profiles\/[a-z0-9][a-z0-9-]*$/;
const ROUTE_LABELS = new Set([...FIXED_ROUTES, "/metrics", "/api/sessions/:id", "/api/profiles/:name", "/api/sessions/:id/probe", "/api/sessions/:id/pull", "/api/sessions/:id/release", "/api/sessions/:id/components", "/api/sessions/:id/kill", "/api/sessions/:id/paseo", "/api/sessions/:id/artifacts", "/api/sessions/:id/timeline", "/api/provisioning/:id", "other"]);
const MAX_LABEL_LEN = Math.max(...[...ROUTE_LABELS].map((l) => l.length));

function modelRouteOf(p: string): string {
  if (p === "/metrics") return "/metrics";
  if (FIXED_ROUTES.has(p)) return p;
  const s = SESSION_ROUTE.exec(p);
  if (s) return s[1] ? `/api/sessions/:id/${s[1]}` : "/api/sessions/:id";
  if (PROVISIONING_ROUTE.test(p)) return "/api/provisioning/:id";
  if (PROFILE_ROUTE.test(p)) return "/api/profiles/:name";
  return "other";
}

const VALID_PATHS = ["/api/sessions/20261211-122115", "/api/sessions/20261211-122115/probe", "/api/sessions/1211-122115/kill", "/api/profiles/demo-1", "/api/sessions", "/api/gauntlet", "/api/profiles", "/metrics"] as const;
const ROUTE_SEGMENTS = ["api", "sessions", "profiles", "metrics", "meta", "perf", "prune", "gauntlet", "doctor", "launch", "20261211-122115", "1211-122115", "20261211-12211", "20261211-1221155", "probe", "pull", "release", "components", "kill", "paseo", "artifacts", "timeline", "3f9a1b2c-1234-4abc-8def-0123456789ab", "evil", "demo", "a", "0", "-", "..", "%2F", "a%20b", "a;b", "A", "DEMO", "\u00e9", "e\u0301", "\u0000", "", "a".repeat(41), "a".repeat(64), "a".repeat(65), "a".repeat(5000)] as const;

function mutatePath(rand: () => number, s: string): string {
  const cut = rand();
  if (cut < 0.25) return s.slice(0, Math.floor(rand() * (s.length + 1)));
  if (cut < 0.5) return s + pick(rand, ["/", "/evil", "x", "-x", "/probe", "%2f", ";x", "\u0000"] as const);
  if (cut < 0.7 && s.length) {
    const i = Math.floor(rand() * s.length);
    return s.slice(0, i) + defined(s[i]).toUpperCase() + s.slice(i + 1);
  }
  if (cut < 0.85 && s.length) {
    const i = Math.floor(rand() * s.length);
    return s.slice(0, i) + pick(rand, ["0", "9", "-", "/", "."] as const) + s.slice(i + 1);
  }
  return pick(rand, ["/api", "//api", "api", "/API", ""] as const) + s;
}

function fuzzPath(rand: () => number): string {
  if (rand() < 0.45) return mutatePath(rand, pick(rand, VALID_PATHS));
  const segs = Array.from({ length: Math.floor(rand() * 6) }, () => pick(rand, ROUTE_SEGMENTS));
  return (rand() < 0.85 ? "/" : "") + segs.join("/");
}

test("fuzz: routeOf returns only its enumerated labels on mutated and hostile paths, promptly", () => {
  const rand = rng(SEED ^ 0x207e);
  for (let i = 0; i < ITERS; i++) {
    const p = fuzzPath(rand);
    const label = routeOf(p);
    const where = `iter ${i} seed ${SEED} path ${JSON.stringify(p.slice(0, 200))}`;
    expect(ROUTE_LABELS.has(label), `${where} within the label allowlist`).toBe(true);
    expect(label, `${where} model label`).toBe(modelRouteOf(p));
    expect(label.length, `${where} bounded label`).toBeLessThanOrEqual(MAX_LABEL_LEN);
  }
});

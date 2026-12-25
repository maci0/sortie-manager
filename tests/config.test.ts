import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir, tmpdir, uptime } from "node:os";
import { ConfigError, loadConfig } from "../src/config.ts";
import { childEnv, foldedKey, foldedManagerKey, scrubOtlpEnv, sessionEnv } from "../src/childenv.ts";
import { ageOf, bootClock, durationMsOf, monoClock, pastMs, wallClock } from "../src/clock.ts";

// Under the ignored `.scratch`: an interrupted run skips `afterAll` and leaves the directory behind.
const scratch = join(import.meta.dir, "..", ".scratch");
mkdirSync(scratch, { recursive: true });
const profilesDir = mkdtempSync(join(scratch, "config-profiles-"));
afterAll(() => rmSync(profilesDir, { recursive: true }));

test("sessionEnv strips the manager's own settings and never carries the session token", () => {
  const env = sessionEnv({
    PATH: "/usr/bin",
    SORTIE_MANAGER_SORTIE: "/opt/other-sortie",
    SORTIE_MANAGER_PORT: "9999",
    SORTIE_MANAGER_INTERVAL: "60",
    SORTIE_MANAGER_PROFILES_DIR: "/elsewhere",
    SORTIE_MANAGER_SESSION_TOKEN: "stale",
    TERM: "dumb",
    EMPTY: undefined,
  });
  expect(env).toEqual({ PATH: "/usr/bin", TERM: "xterm-256color" });
  expect(Object.keys(env).some((k) => k.includes("TOKEN"))).toBe(false);
});

test("sessionEnv strips the whole SORTIE_MANAGER_ prefix, not a name list, and keeps XDG_CONFIG_HOME", () => {
  const env = sessionEnv({ SORTIE_MANAGER_FUTURE_KEY: "x", SORTIE_MANAGER_SESSION_TOKEN: "stale", XDG_CONFIG_HOME: "/cfg", PATH: "/bin", HOME: "/home/u" });
  // sortie reads `$XDG_CONFIG_HOME/sortie/config.yaml`. Without the variable, a launch from
  // the manager would ignore the backend defaults and contexts that the same command uses in
  // the operator's shell.
  expect(env).toEqual({ PATH: "/bin", HOME: "/home/u", XDG_CONFIG_HOME: "/cfg", TERM: "xterm-256color" });
  expect("SORTIE_MANAGER_SESSION_TOKEN" in env).toBe(false);
});

test("childEnv strips every folded SORTIE_MANAGER_* spelling, keeps XDG_CONFIG_HOME and never pins TERM", () => {
  const env = childEnv({
    PATH: "/usr/bin",
    TERM: "dumb",
    SORTIE_MANAGER_OTLP_TOKEN: "bearer-value",
    sortie_manager_port: "9999",
    " SORTIE_MANAGER_HISTORY ": "/tmp/h.db",
    XDG_CONFIG_HOME: "/cfg",
    EMPTY: undefined,
  });
  expect(env).toEqual({ PATH: "/usr/bin", TERM: "dumb", XDG_CONFIG_HOME: "/cfg" });
  expect(Object.keys(env).some((k) => k.includes("TOKEN"))).toBe(false);
});

test("scrubOtlpEnv removes every folded token spelling and keeps other settings", () => {
  const env: Record<string, string | undefined> = {
    SORTIE_MANAGER_OTLP_TOKEN: "bearer-value",
    sortie_manager_otlp_token: "stale",
    " SORTIE_MANAGER_OTLP_TOKEN\u200b": "stale",
    SORTIE_MANAGER_PORT: "7777",
    PATH: "/usr/bin",
  };
  scrubOtlpEnv(env);
  expect(env).toEqual({ SORTIE_MANAGER_PORT: "7777", PATH: "/usr/bin" });
});

test("loadConfig defaults to port 7777, a 2 s interval, PATH sortie and the XDG profiles dir", () => {
  expect(loadConfig({})).toEqual({
    port: 7777,
    sortie: "sortie",
    intervalS: 2,
    profilesDir: join(homedir(), ".config", "sortie-manager", "profiles"),
  });
  expect(loadConfig({ XDG_CONFIG_HOME: "/cfg" }).profilesDir).toBe("/cfg/sortie-manager/profiles");
});

test("loadConfig accepts in-range overrides and an absolute or PATH sortie", () => {
  const c = loadConfig({ SORTIE_MANAGER_PORT: "8080", SORTIE_MANAGER_INTERVAL: "60", SORTIE_MANAGER_SORTIE: "/opt/bin/sortie", XDG_CONFIG_HOME: "/xdg" });
  expect([c.port, c.intervalS, c.sortie, c.profilesDir]).toEqual([8080, 60, "/opt/bin/sortie", join("/xdg", "sortie-manager", "profiles")]);
  expect(loadConfig({ SORTIE_MANAGER_SORTIE: "my-sortie" }).sortie).toBe("my-sortie");
  expect(loadConfig({ SORTIE_MANAGER_PORT: "1" }).port).toBe(1);
  expect(loadConfig({ SORTIE_MANAGER_PORT: "65535" }).port).toBe(65535);
  expect(loadConfig({ SORTIE_MANAGER_INTERVAL: "1" }).intervalS).toBe(1);
});

test("loadConfig refuses a non-integer or out-of-range port and interval", () => {
  for (const bad of ["0", "65536", "abc", "1.5", "-1"]) {
    expect(() => loadConfig({ SORTIE_MANAGER_PORT: bad })).toThrow("SORTIE_MANAGER_PORT");
  }
  for (const bad of ["0", "61", "soon", "2.5"]) {
    expect(() => loadConfig({ SORTIE_MANAGER_INTERVAL: bad })).toThrow("SORTIE_MANAGER_INTERVAL");
  }
  // Past 2^53 the spelling rounds in a double; the error names the spelling, not the rounded value.
  expect(() => loadConfig({ SORTIE_MANAGER_PORT: "9007199254740993" })).toThrow("9007199254740993");
});

test("loadConfig treats unset and empty alike, and trims padding from every key", () => {
  expect(loadConfig({ SORTIE_MANAGER_PORT: "", SORTIE_MANAGER_INTERVAL: "   ", SORTIE_MANAGER_SORTIE: "  ", SORTIE_MANAGER_PROFILES_DIR: "", XDG_CONFIG_HOME: " " })).toEqual(loadConfig({}));
  expect(loadConfig({ SORTIE_MANAGER_PORT: " 7778 ", SORTIE_MANAGER_INTERVAL: " 5 ", SORTIE_MANAGER_SORTIE: "  /opt/sortie  ", SORTIE_MANAGER_PROFILES_DIR: "  /profiles  " })).toEqual({
    port: 7778,
    sortie: "/opt/sortie",
    intervalS: 5,
    profilesDir: "/profiles",
  });
  expect(loadConfig({ SORTIE_MANAGER_SORTIE: " custom-sortie " }).sortie).toBe("custom-sortie");
});

test("loadConfig rejects out-of-range and non-integer values, naming the variable", () => {
  for (const [env, name] of [
    [{ SORTIE_MANAGER_PORT: "0" }, "SORTIE_MANAGER_PORT"],
    [{ SORTIE_MANAGER_PORT: "65536" }, "SORTIE_MANAGER_PORT"],
    [{ SORTIE_MANAGER_PORT: "7777.0" }, "SORTIE_MANAGER_PORT"],
    [{ SORTIE_MANAGER_PORT: "77x" }, "SORTIE_MANAGER_PORT"],
    [{ SORTIE_MANAGER_PORT: "-1" }, "SORTIE_MANAGER_PORT"],
    [{ SORTIE_MANAGER_INTERVAL: "0" }, "SORTIE_MANAGER_INTERVAL"],
    [{ SORTIE_MANAGER_INTERVAL: "61" }, "SORTIE_MANAGER_INTERVAL"],
    [{ SORTIE_MANAGER_INTERVAL: "soon" }, "SORTIE_MANAGER_INTERVAL"],
  ] as const) {
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig(env)).toThrow(name);
  }
  expect(loadConfig({ SORTIE_MANAGER_INTERVAL: "1" }).intervalS).toBe(1);
  expect(loadConfig({ SORTIE_MANAGER_INTERVAL: "60" }).intervalS).toBe(60);
  expect(loadConfig({ SORTIE_MANAGER_PORT: "1" }).port).toBe(1);
  expect(loadConfig({ SORTIE_MANAGER_PORT: "65535" }).port).toBe(65535);
});

test("loadConfig rejects an unknown SORTIE_MANAGER_* key instead of silently ignoring it", () => {
  expect(() => loadConfig({ SORTIE_MANAGER_PROT: "9999" })).toThrow("SORTIE_MANAGER_PROT is not a known configuration variable");
  expect(() => loadConfig({ SORTIE_MANAGER_PORTS: "9999" })).toThrow(ConfigError);
  expect(() => loadConfig({ SORTIE_MANAGER_SESSION_TOKEN: "x" })).toThrow("SORTIE_MANAGER_SESSION_TOKEN");
  // An empty unknown key counts as unset, like every other variable.
  expect(loadConfig({ SORTIE_MANAGER_PROT: "  " }).port).toBe(7777);
  expect(loadConfig({ SORTIE_MANAGER_UNKNOWN: undefined }).port).toBe(7777);
});

test("loadConfig rejects a case variant of a known key", () => {
  // Environment names are case-sensitive: `sortie_manager_port=9999` in a
  // hand-written .env left the port at 7777 while the operator believed it was
  // set.
  for (const k of ["sortie_manager_port", "Sortie_Manager_Port", "SORTIE_MANAGER_port"]) {
    expect(() => loadConfig({ [k]: "9999" })).toThrow("is not a known configuration variable");
    expect(() => loadConfig({ [k]: "9999" })).toThrow(k);
  }
  // An empty case-variant counts as unset, like every other variable.
  expect(loadConfig({ sortie_manager_port: "  " }).port).toBe(7777);
  expect(loadConfig({ sortie_manager_port: undefined }).port).toBe(7777);
});

test("loadConfig rejects a known key spelled with a Turkish İ", () => {
  // `toUpperCase()` maps ı to I but leaves İ (U+0130), so `SORTİE_MANAGER_PORT=9999`
  // (precomposed or I with U+0307) needs the fold.
  for (const k of ["SORT\u0130E_MANAGER_PORT", "SORTI\u0307E_MANAGER_PORT", "sort\u0131e_manager_port"]) {
    expect(() => loadConfig({ [k]: "9999" })).toThrow("is not a known configuration variable");
  }
  expect(loadConfig({ "SORT\u0130E_MANAGER_PORT": "  " }).port).toBe(7777);
});

test("loadConfig refuses an empty HISTORY_WATCH without HISTORY, like ALERT_ROUTES", () => {
  for (const v of ["", "   ", ","]) {
    expect(() => loadConfig({ SORTIE_MANAGER_HISTORY_WATCH: v }), JSON.stringify(v)).toThrow("SORTIE_MANAGER_HISTORY must be set to configure history collection or alert routes");
  }
  expect(loadConfig({}).history).toBeUndefined();
});

test("loadConfig validates XDG_CONFIG_HOME only when the default profiles dir uses it", () => {
  expect(loadConfig({ XDG_CONFIG_HOME: "relative", SORTIE_MANAGER_PROFILES_DIR: "/abs/profiles" }).profilesDir).toBe("/abs/profiles");
  expect(() => loadConfig({ XDG_CONFIG_HOME: "relative" })).toThrow("XDG_CONFIG_HOME must be an absolute path");
});

test("loadConfig validates HOME only when the default profiles dir falls back to it", () => {
  expect(() => loadConfig({ HOME: "relative/home" })).toThrow("HOME must be an absolute path");
  expect(loadConfig({ HOME: "relative/home", SORTIE_MANAGER_PROFILES_DIR: "/abs/profiles" }).profilesDir).toBe("/abs/profiles");
  expect(loadConfig({ HOME: "relative/home", XDG_CONFIG_HOME: "/xdg" }).profilesDir).toBe("/xdg/sortie-manager/profiles");
  expect(loadConfig({ HOME: "/abs/home" }).profilesDir).toBe(join("/abs/home", ".config", "sortie-manager", "profiles"));
});

test("loadConfig rejects inexact spellings of XDG_CONFIG_HOME and HOME", () => {
  // Both only move the default profiles folder. An inexact spelling with a value would
  // leave the profiles where the operator believes they no longer are. Exact spellings take
  // effect, and their value is not checked when an explicit profiles folder makes them
  // unused.
  for (const k of ["xdg_config_home", " XDG_CONFIG_HOME", "XDG_CONFIG_HOME ", "XDG\u200b_CONFIG_HOME", "xdg_conf\u0131g_home", "home", " HOME", "HOM\u200bE"]) {
    expect(() => loadConfig({ [k]: "/somewhere" }), k).toThrow("is not a known configuration variable");
  }
  expect(loadConfig({ xdg_config_home: "  ", SORTIE_MANAGER_PROFILES_DIR: profilesDir }).profilesDir).toBe(profilesDir);
  expect(loadConfig({ XDG_CONFIG_HOME: "/cfg" }).profilesDir).toBe(join("/cfg", "sortie-manager", "profiles"));
});

test("loadConfig rejects relative directories and a sortie that is neither PATH name nor absolute path", () => {
  expect(() => loadConfig({ XDG_CONFIG_HOME: "relative/path" })).toThrow("XDG_CONFIG_HOME must be an absolute path");
  expect(() => loadConfig({ SORTIE_MANAGER_PROFILES_DIR: "rel/profiles" })).toThrow("SORTIE_MANAGER_PROFILES_DIR must be an absolute path");
  expect(() => loadConfig({ SORTIE_MANAGER_SORTIE: "bin/sortie" })).toThrow("SORTIE_MANAGER_SORTIE must be a PATH name or an absolute path");
  expect(() => loadConfig({ SORTIE_MANAGER_SORTIE: "./sortie" })).toThrow("SORTIE_MANAGER_SORTIE must be a PATH name or an absolute path");
  // `bin\sortie` is a relative path on Windows, so it must not pass as a PATH
  // name on a POSIX host either.
  expect(() => loadConfig({ SORTIE_MANAGER_SORTIE: "bin\\sortie" })).toThrow("SORTIE_MANAGER_SORTIE must be a PATH name or an absolute path");
  expect(() => loadConfig({ SORTIE_MANAGER_SORTIE: "my sortie" })).toThrow("SORTIE_MANAGER_SORTIE");
  expect(loadConfig({ SORTIE_MANAGER_SORTIE: "/opt/my-sortie/bin/sortie" }).sortie).toBe("/opt/my-sortie/bin/sortie");
  // `make demo` in a checkout below such a directory.
  expect(loadConfig({ SORTIE_MANAGER_SORTIE: "/home/me/My Projects/sortie-manager/scripts/demo-sortie" }).sortie).toBe("/home/me/My Projects/sortie-manager/scripts/demo-sortie");
});

test("loadConfig rejects separator-variant known keys and strips them from children", () => {
  // A doubled underscore, a hyphen or a dot (`SORTIE__MANAGER_PORT`,
  // `SORTIE-MANAGER-PORT`) folds onto the canonical key only through the
  // manager fold; foldedKey keeps separators as they are. Otherwise the port
  // would stay at 7777 and the variable would reach spawned children.
  for (const k of ["SORTIE__MANAGER_PORT", "SORTIE-MANAGER-PORT", "SORTIE.MANAGER.PORT", "SORTIE__MANAGER__PORT"]) {
    expect(() => loadConfig({ [k]: "9999", SORTIE_MANAGER_PROFILES_DIR: profilesDir }), k).toThrow("is not a known configuration variable");
    expect(foldedManagerKey(k), k).toBe("SORTIE_MANAGER_PORT");
  }
  for (const k of ["XDG__CONFIG__HOME", "XDG-CONFIG-HOME", "xdg.config.home"]) {
    expect(() => loadConfig({ [k]: "/cfg", SORTIE_MANAGER_PROFILES_DIR: profilesDir }), k).toThrow("is not a known configuration variable");
  }
  expect(foldedKey("SORTIE__MANAGER_PORT")).toBe("SORTIE__MANAGER_PORT");
  expect(foldedKey("MY-VAR")).toBe("MY-VAR");
  expect(loadConfig({ SORTIE__MANAGER_PORT: "  ", SORTIE_MANAGER_PROFILES_DIR: profilesDir }).port).toBe(7777);
  const env = childEnv({ SORTIE__MANAGER_PORT: "9999", "SORTIE-MANAGER-HISTORY": "/tmp/h.db", "MY-VAR": "keep", PATH: "/bin" });
  expect(env).toEqual({ PATH: "/bin", "MY-VAR": "keep" });
  const scrubbed: Record<string, string | undefined> = { "SORTIE--MANAGER--OTLP-TOKEN": "bearer", PATH: "/bin" };
  scrubOtlpEnv(scrubbed);
  expect(scrubbed).toEqual({ PATH: "/bin" });
});

test("loadConfig rejects a known key with a space before it, and sessionEnv strips it", () => {
  // A hand-written .env can have a space before the name (` SORTIE_MANAGER_PORT=9999`).
  expect(() => loadConfig({ " SORTIE_MANAGER_PORT": "9999" })).toThrow("is not a known configuration variable");
  expect(loadConfig({ " SORTIE_MANAGER_PORT": "  " }).port).toBe(7777);
  const env = sessionEnv({ " SORTIE_MANAGER_PORT": "9999", PATH: "/bin" });
  expect(env).toEqual({ PATH: "/bin", TERM: "xterm-256color" });
});

test("sessionEnv strips case and Turkish-İ variants, not only the exact prefix", () => {
  const env = sessionEnv({
    sortie_manager_port: "9999",
    "SORT\u0130E_MANAGER_PORT": "8888",
    PATH: "/bin",
  });
  expect(env).toEqual({ PATH: "/bin", TERM: "xterm-256color" });
  expect(Object.keys(env).some((k) => k.toUpperCase().includes("SORTIE_MANAGER"))).toBe(false);
});

test("loadConfig rejects a profiles dir naming an existing file, naming the variable at startup", () => {
  // With a file in the folder's place, saves failed later with EEXIST and lists came
  // back empty. Startup names it.
  const d = mkdtempSync(join(resolve(tmpdir()), "sortie-config-test-"));
  try {
    const file = join(d, "profiles");
    writeFileSync(file, "not a directory\n");
    expect(() => loadConfig({ SORTIE_MANAGER_PROFILES_DIR: file })).toThrow("SORTIE_MANAGER_PROFILES_DIR is not a directory");
    // A path that does not exist yet is made by the first save and is accepted.
    expect(loadConfig({ SORTIE_MANAGER_PROFILES_DIR: join(d, "not-yet/profiles") }).profilesDir).toBe(join(d, "not-yet/profiles"));
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("loadConfig finds a profiles dir whose name is stored in the other normalization form", () => {
  // Linux compares bytes: an NFD spelling of a folder that is NFC on disk would open a second
  // folder, with empty lists and saves in the wrong place. Launch and doctor folders are tried
  // as given, in NFC and in NFD; both directions must find the one on disk here too.
  const d = mkdtempSync(join(resolve(tmpdir()), "sortie-config-test-"));
  try {
    const nfcDir = join(d, "Café-profiles");
    const nfdDir = join(d, "Café2-profiles").normalize("NFD");
    mkdirSync(nfcDir, { mode: 0o700 });
    mkdirSync(nfdDir, { mode: 0o700 });
    // A filesystem that ignores normalization (APFS) opens the spelling as given, so there is
    // no second folder and the spelling stands, as in launch.test.ts.
    const insensitive = existsSync(nfcDir.normalize("NFD"));
    expect(loadConfig({ SORTIE_MANAGER_PROFILES_DIR: nfcDir.normalize("NFD") }).profilesDir).toBe(insensitive ? nfcDir.normalize("NFD") : nfcDir);
    expect(loadConfig({ SORTIE_MANAGER_PROFILES_DIR: nfdDir.normalize("NFC") }).profilesDir).toBe(insensitive ? nfdDir.normalize("NFC") : nfdDir);
    // With neither spelling on disk, the given one stands for the first save.
    const missing = join(d, "Café-missing").normalize("NFD");
    expect(loadConfig({ SORTIE_MANAGER_PROFILES_DIR: missing }).profilesDir).toBe(missing);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("loadConfig rejects a group/other-traversable profiles dir, naming the variable at startup", () => {
  // In a 0755 folder every local user can read a 0644 profile (hand-made or
  // restored), and in a group-writable one they can replace scripts. Such a
  // folder is refused, like a Nomad token or a history file that others can read.
  const d = mkdtempSync(join(resolve(tmpdir()), "sortie-config-test-"));
  try {
    const loose = join(d, "profiles");
    mkdirSync(loose, { mode: 0o755 });
    chmodSync(loose, 0o755);
    expect(() => loadConfig({ SORTIE_MANAGER_PROFILES_DIR: loose })).toThrow("SORTIE_MANAGER_PROFILES_DIR is not a private directory");
    chmodSync(loose, 0o700);
    expect(loadConfig({ SORTIE_MANAGER_PROFILES_DIR: loose }).profilesDir).toBe(loose);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("loadConfig rejects sortie '.' and '..' and NUL-bearing paths", () => {
  expect(() => loadConfig({ SORTIE_MANAGER_SORTIE: "." })).toThrow("SORTIE_MANAGER_SORTIE");
  expect(() => loadConfig({ SORTIE_MANAGER_SORTIE: ".." })).toThrow("SORTIE_MANAGER_SORTIE");
  expect(() => loadConfig({ SORTIE_MANAGER_SORTIE: "sortie\u0000x" })).toThrow("SORTIE_MANAGER_SORTIE");
  expect(() => loadConfig({ SORTIE_MANAGER_PROFILES_DIR: "/tmp/\u0000x" })).toThrow("SORTIE_MANAGER_PROFILES_DIR");
});

test("loadConfig rejects a key with invisible characters in its name, and children do not get it", () => {
  // A .env that went through a rich-text editor can hold U+200B, U+00AD or a BOM inside
  // a variable name. The fold drops them, so the key is refused by name like every
  // other misspelling, and childEnv and sessionEnv strip it.
  for (const k of ["SORTIE\u200b_MANAGER_PORT", "\ufeffSORTIE_MANAGER_PORT", "SORTIE_MANAGER_PORT\u200b", "SORTIE\u00ad_MANAGER_PORT", "SORTIE\u00a0_MANAGER_PORT", "SORTIE_MANAGER_\tPORT"]) {
    expect(() => loadConfig({ [k]: "9999", SORTIE_MANAGER_PROFILES_DIR: profilesDir })).toThrow("is not a known configuration variable");
    expect(childEnv({ [k]: "9999", PATH: "/bin" })).toEqual({ PATH: "/bin" });
  }
  // XDG_CONFIG_HOME and HOME are config keys too, as sources of the default profiles
  // folder: their inexact spellings are refused even with an explicit folder. An empty
  // or whitespace value counts as unset.
  expect(() => loadConfig({ "XDG\u200b_CONFIG_HOME": "/cfg", SORTIE_MANAGER_PROFILES_DIR: profilesDir })).toThrow("is not a known configuration variable");
  expect(loadConfig({ "XDG\u200b_CONFIG_HOME": "  ", SORTIE_MANAGER_PROFILES_DIR: profilesDir }).profilesDir).toBe(profilesDir);
  for (const k of ["SORTIE\u200b_MANAGER_PORT", "\ufeffsortie_manager_otlp_token"]) {
    expect(sessionEnv({ [k]: "x", PATH: "/bin" })).toEqual({ PATH: "/bin", TERM: "xterm-256color" });
  }
  // Such keys with an empty value count as unset, like every other variable.
  expect(loadConfig({ "SORTIE\u200b_MANAGER_PORT": "  ", SORTIE_MANAGER_PROFILES_DIR: profilesDir }).port).toBe(7777);
  // A name with whitespace in place of the underscore is a near miss and does nothing: the fold
  // drops the space, and no prefix matches.
  expect(loadConfig({ "SORTIE MANAGER PORT": "9999", SORTIE_MANAGER_PROFILES_DIR: profilesDir }).port).toBe(7777);
  // ZWJ and ZWNJ are kept (see hasInvisible): these names are the operator's own
  // variables, neither used nor stripped.
  expect(loadConfig({ "SORTIE\u200d_MANAGER_PORT": "9999", SORTIE_MANAGER_PROFILES_DIR: profilesDir }).port).toBe(7777);
  expect(childEnv({ "SORTIE\u200d_MANAGER_PORT": "9999", PATH: "/bin" })).toEqual({ "SORTIE\u200d_MANAGER_PORT": "9999", PATH: "/bin" });
});

test("loadConfig rejects an invisible character in a path value", () => {
  // A path with U+200B in it is another folder or binary than the one it looks like,
  // and passes the absolute-path check: profiles, history or the sortie executable
  // would be somewhere else while every dump looks right. Integers and the OTLP
  // token fail their own grammar.
  const zwsp = "\u200b";
  for (const [name, e4] of [
    ["SORTIE_MANAGER_PROFILES_DIR", { SORTIE_MANAGER_PROFILES_DIR: `/tmp/x${zwsp}` }],
    ["SORTIE_MANAGER_PROFILES_DIR", { SORTIE_MANAGER_PROFILES_DIR: `${zwsp}/tmp/x` }],
    ["SORTIE_MANAGER_SORTIE", { SORTIE_MANAGER_SORTIE: `sortie${zwsp}` }],
    ["SORTIE_MANAGER_SORTIE", { SORTIE_MANAGER_SORTIE: `${zwsp}sortie` }],
    ["SORTIE_MANAGER_NOMAD", { SORTIE_MANAGER_NOMAD: `/tmp/n${zwsp}.json` }],
    ["SORTIE_MANAGER_HISTORY", { SORTIE_MANAGER_HISTORY: `/tmp/h${zwsp}.db`, SORTIE_MANAGER_PROFILES_DIR: profilesDir }],
    ["XDG_CONFIG_HOME", { XDG_CONFIG_HOME: `/cfg${zwsp}` }],
    ["HOME", { HOME: `/home${zwsp}` }],
  ] as const) {
    expect(() => loadConfig(e4), name).toThrow("contains control or invisible characters");
    expect(() => loadConfig(e4), name).toThrow(name);
  }
  // A control character is refused the same way, by name.
  expect(() => loadConfig({ SORTIE_MANAGER_PROFILES_DIR: "/tmp/x\u0007" })).toThrow("SORTIE_MANAGER_PROFILES_DIR");
  // ZWJ/ZWNJ stay allowed for path names that carry them (hasInvisible keeps them):
  expect(loadConfig({ SORTIE_MANAGER_PROFILES_DIR: "/tmp/x\u200dy" }).profilesDir).toBe("/tmp/x\u200dy");
  expect(loadConfig({ SORTIE_MANAGER_SORTIE: "sortie\u200dz" }).sortie).toBe("sortie\u200dz");
});

test("loadConfig rejects a sortie name that looks like a flag", () => {
  // `-rf` or `--help` passes as a bare name and would fail only at the first
  // spawn, days after the typo. An absolute path never starts with `-`.
  for (const bad of ["-", "-rf", "--help", "-o"]) {
    expect(() => loadConfig({ SORTIE_MANAGER_SORTIE: bad })).toThrow("SORTIE_MANAGER_SORTIE must be a PATH name or an absolute path");
  }
  expect(loadConfig({ SORTIE_MANAGER_SORTIE: "my-sortie" }).sortie).toBe("my-sortie");
});

test("bootClock counts the time a computer sleeps, which the default of monoClock does not", () => {
  expect(bootClock({ now: () => 7 })()).toBe(7);
  // The seconds since the computer started, not since this process did.
  expect(Math.abs(bootClock({})() - uptime() * 1000)).toBeLessThan(5000);
  expect(readFileSync("src/server.ts", "utf8")).toContain("ageOf(sinceBoot(), startedAt) >= SESSION_MAX_MS");
});

test("wallClock and monoClock return the injected clock verbatim, else wall and monotonic defaults", () => {
  const base = { port: 7777, sortie: "sortie", intervalS: 2, profilesDir: "/tmp/profiles", now: undefined };
  const injected = () => 1_234_567;
  expect(wallClock({ ...base, now: injected })).toBe(injected);
  expect(monoClock({ ...base, now: injected })).toBe(injected);
  expect(wallClock({ ...base, now: injected })()).toBe(1_234_567);
  expect(monoClock({ ...base, now: injected })()).toBe(1_234_567);
  const before = Date.now();
  const wall = wallClock(base)();
  expect(wall).toBeGreaterThanOrEqual(before);
  expect(wall).toBeLessThanOrEqual(Date.now());
  const mono = monoClock(base);
  const first = mono();
  expect(Number.isFinite(first)).toBe(true);
  expect(mono()).toBeGreaterThanOrEqual(first);
  expect(wallClock(base)).not.toBe(monoClock(base));
});

test("ageOf and pastMs read a clock that stepped back as no age, never as a negative one", () => {
  // Production runs on a monotonic clock, but an injected wall clock can step
  // back. An age of -90 s must neither expire a TTL early (pastMs) nor count as
  // fresh for ever in an `age < ttl` test: ageOf stops at 0, and both say "not
  // expired".
  expect(ageOf(10_000, 100_000)).toBe(0);
  expect(ageOf(160_001, 100_000)).toBe(60_001);
  expect(ageOf(Number.NaN, 0)).toBe(0);
  expect(pastMs(10_000, 100_000, 60_000)).toBe(false);
  expect(pastMs(159_999, 100_000, 60_000)).toBe(false);
  expect(pastMs(160_000, 100_000, 60_000)).toBe(true);
  expect(pastMs(Number.NaN, 0, 60_000)).toBe(false);
  // `durationMsOf` reads the same clock as 0 ms, never as NaN or a negative number.
  expect(durationMsOf(10_000, 100_000)).toBe(0);
  expect(durationMsOf(Number.NaN, 0)).toBe(0);
  expect(durationMsOf(160_000, 100_000)).toBe(60_000);
});

test("Nomad catalog is optional and rejects ambiguous IDs, path segments and invalid ports", () => {
  const dir = mkdtempSync(join(tmpdir(), "nomad-catalog-"));
  const path = join(dir, "jobs.json");
  const load = () => loadConfig({ SORTIE_MANAGER_NOMAD: path });
  try {
    expect(loadConfig({}).nomad).toBeUndefined();
    const job = { ID: "demo" };
    writeFileSync(path, JSON.stringify({ port: 4646, jobs: [job] }));
    expect(load().nomad?.jobs).toEqual([job]);
    for (const catalog of [
      { port: 4646, jobs: [job, job] },
      { port: 4646, jobs: [{ ID: "../nodes" }] },
      { port: 65536, jobs: [job] },
      { port: 4645, managed: true, jobs: [job] },
      { port: 4646, managed: true, token: "external", jobs: [job] },
      // An empty string is not absent: an empty token would be sent as
      // `X-Nomad-Token: `, and an empty Namespace or Region passed the truthy
      // checks and failed only when Nomad got the job.
      { port: 4646, token: "", jobs: [job] },
      { port: 4646, jobs: [{ ID: "demo", Namespace: "" }] },
      { port: 4646, jobs: [{ ID: "demo", Region: "" }] },
      // An unknown top-level key is a typo: read as absent, `tlsdir` turned HTTPS
      // with pinning into plain HTTP. tests/nomad.test.ts has all the cases.
      { port: 4646, jobs: [job], tlsdir: "/abs/tls" },
      // Nomad's JSON decoder folds the case of keys, so a variant of a guarded
      // job key arrives as that key: `stop` or `STOP` starts a stopped job,
      // `namespace` or `region` submits outside default/global, and a job-level
      // `Token` or `token` carries an undeclared ACL token.
      { port: 4646, jobs: [{ ID: "demo", stop: true }] },
      { port: 4646, jobs: [{ ID: "demo", STOP: true }] },
      // Go's `EqualFold` also folds ſ (U+017F) to s, which `toLowerCase()` does
      // not: `ſtop` reaches Nomad as `stop`.
      { port: 4646, jobs: [{ ID: "demo", "\u017Ftop": true }] },
      { port: 4646, jobs: [{ ID: "demo", "Name\u017Fpace": "prod" }] },
      { port: 4646, jobs: [{ ID: "demo", Token: "x" }] },
      { port: 4646, jobs: [{ ID: "demo", token: "x" }] },
      { port: 4646, jobs: [{ ID: "demo", namespace: "prod" }] },
      { port: 4646, jobs: [{ ID: "demo", NAMESPACE: "default" }] },
      { port: 4646, jobs: [{ ID: "demo", region: "eu" }] },
      // The long s (U+017F) once more, in a guarded key.
      { port: 4646, jobs: [{ ID: "demo", "\u017ftop": true }] },
      { port: 4646, jobs: [{ ID: "demo", "name\u017fpace": "prod" }] },
      { port: 4646, jobs: [null] },
    ]) {
      writeFileSync(path, JSON.stringify(catalog));
      expect(load).toThrow(ConfigError);
    }
    // A relative path, a missing file, bad JSON and an invalid catalog each have
    // their own message, so that nobody debugs JSON because of a mistyped path.
    // No message holds the contents (job IDs, token).
    expect(() => loadConfig({ SORTIE_MANAGER_NOMAD: "relative/jobs.json" })).toThrow("must be an absolute path");
    expect(() => loadConfig({ SORTIE_MANAGER_NOMAD: join(dir, "absent.json") })).toThrow("ENOENT");
    writeFileSync(path, "{bad json");
    expect(load).toThrow("invalid JSON");
    writeFileSync(path, JSON.stringify({ port: 65536, jobs: [job] }));
    expect(load).toThrow("invalid catalog");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

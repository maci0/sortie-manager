import { expect, test } from "bun:test";
import { join } from "node:path";
import { homedir } from "node:os";
import { ConfigError, loadConfig, sessionEnv } from "../src/config.ts";

test("sessionEnv strips the manager's own settings and stamps the session token", () => {
  const env = sessionEnv(
    {
      PATH: "/usr/bin",
      SORTIE_MANAGER_SORTIE: "/opt/other-sortie",
      SORTIE_MANAGER_PORT: "9999",
      SORTIE_MANAGER_INTERVAL: "60",
      SORTIE_MANAGER_PROFILES_DIR: "/elsewhere",
      SORTIE_MANAGER_SESSION_TOKEN: "stale",
      TERM: "dumb",
      EMPTY: undefined,
    },
    "fresh-token",
  );
  expect(env).toEqual({ PATH: "/usr/bin", TERM: "xterm-256color", SORTIE_MANAGER_SESSION_TOKEN: "fresh-token" });
});

test("sessionEnv strips the whole SORTIE_MANAGER_ prefix and XDG_CONFIG_HOME, not a name list", () => {
  const env = sessionEnv(
    { SORTIE_MANAGER_FUTURE_KEY: "x", SORTIE_MANAGER_SESSION_TOKEN: "stale", XDG_CONFIG_HOME: "/cfg", PATH: "/bin", HOME: "/home/u" },
    "fresh-token",
  );
  expect(env).toEqual({ PATH: "/bin", HOME: "/home/u", TERM: "xterm-256color", SORTIE_MANAGER_SESSION_TOKEN: "fresh-token" });
});

test("loadConfig defaults to port 7777, a 2 s interval, PATH sortie and the XDG profiles dir", () => {
  const c = loadConfig({});
  expect(c.port).toBe(7777);
  expect(c.intervalS).toBe(2);
  expect(c.sortie).toBe("sortie");
  expect(c.profilesDir).toBe(join(homedir(), ".config", "sortie-manager", "profiles"));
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
});

test("loadConfig refuses a relative profiles dir, XDG home or sortie path", () => {
  expect(() => loadConfig({ SORTIE_MANAGER_PROFILES_DIR: "relative/profiles" })).toThrow("absolute path");
  expect(() => loadConfig({ XDG_CONFIG_HOME: "relative" })).toThrow("absolute path");
  expect(() => loadConfig({ SORTIE_MANAGER_SORTIE: "./sortie" })).toThrow("PATH name or an absolute path");
  expect(() => loadConfig({ SORTIE_MANAGER_SORTIE: "bin/sortie" })).toThrow("PATH name or an absolute path");
});

test("loadConfig defaults: port 7777, sortie on PATH, 2s interval, profiles under XDG_CONFIG_HOME", () => {
  expect(loadConfig({})).toEqual({
    port: 7777,
    sortie: "sortie",
    intervalS: 2,
    profilesDir: join(homedir(), ".config", "sortie-manager", "profiles"),
  });
  expect(loadConfig({ XDG_CONFIG_HOME: "/cfg" }).profilesDir).toBe("/cfg/sortie-manager/profiles");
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

test("loadConfig rejects relative directories and a sortie that is neither PATH name nor absolute path", () => {
  expect(() => loadConfig({ XDG_CONFIG_HOME: "relative/path" })).toThrow("XDG_CONFIG_HOME must be an absolute path");
  expect(() => loadConfig({ SORTIE_MANAGER_PROFILES_DIR: "rel/profiles" })).toThrow("SORTIE_MANAGER_PROFILES_DIR must be an absolute path");
  expect(() => loadConfig({ SORTIE_MANAGER_SORTIE: "bin/sortie" })).toThrow("SORTIE_MANAGER_SORTIE must be a PATH name or an absolute path");
  expect(() => loadConfig({ SORTIE_MANAGER_SORTIE: "./sortie" })).toThrow("SORTIE_MANAGER_SORTIE must be a PATH name or an absolute path");
  expect(() => loadConfig({ SORTIE_MANAGER_SORTIE: "my sortie" })).toThrow("SORTIE_MANAGER_SORTIE");
  expect(loadConfig({ SORTIE_MANAGER_SORTIE: "/opt/my-sortie/bin/sortie" }).sortie).toBe("/opt/my-sortie/bin/sortie");
});

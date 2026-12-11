import { expect, test } from "bun:test";
import { join } from "node:path";
import { homedir } from "node:os";
import { loadConfig, sessionEnv } from "../src/config.ts";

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
  for (const bad of ["0", "65536", "abc", "1.5", "-1", " 80"]) {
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

import { expect, test } from "bun:test";
import { sessionEnv } from "../src/config.ts";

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

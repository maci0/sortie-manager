import { expect, test } from "bun:test";
import { childEnv, foldedKey, sessionEnv } from "../src/childenv.ts";

// Direct pins for the spawn-env fold (`src/childenv.ts`). `config.test.ts` reaches
// `foldedKey` only through `loadConfig`/`sessionEnv`, so a fold that broke for a
// spelling neither caller happens to feed it in those cases — the dotless-ı form,
// a non-breaking-space pad, the I + combining-dot form — would strip nothing in
// production children while every indirect case still passed. These cases name
// each fold dimension (trim, NFC, İ/ı, upper) on its own, plus the boundary
// spellings that must NOT fold onto the manager prefix.
test("foldedKey folds trim, NFC, Turkish İ/ı and case onto the canonical key", () => {
  expect(foldedKey("SORTIE_MANAGER_PORT")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey(" sortie_manager_port ")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey(" SORTIE_MANAGER_PORT ")).toBe("SORTIE_MANAGER_PORT");
  // Precomposed İ (U+0130) survives toUpperCase() unchanged; only the explicit map folds it.
  expect(foldedKey("SORTİE_MANAGER_PORT")).toBe("SORTIE_MANAGER_PORT");
  // I + combining dot above (U+0307) NFC-composes to İ first, then folds the same way.
  expect(foldedKey("SORTİE_MANAGER_PORT")).toBe("SORTIE_MANAGER_PORT");
  // Dotless ı (U+0131) uppercases to I already, but the fold maps it explicitly too.
  expect(foldedKey("sortıe_manager_port")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("xdg_config_home")).toBe("XDG_CONFIG_HOME");
  expect(foldedKey(" XDG_CONFIG_HOME ")).toBe("XDG_CONFIG_HOME");
  expect(foldedKey("PATH")).toBe("PATH");
  expect(foldedKey("path")).toBe("PATH");
});

test("foldedKey keeps near-miss spellings off the manager prefix", () => {
  // Dropping the trailing underscore (or adding a letter before it) must not
  // fold onto SORTIE_MANAGER_: childEnv strips by folded prefix, so a fold
  // that swallowed this boundary would strip a legitimate operator variable.
  expect(foldedKey("SORTIE_MANAGER")).toBe("SORTIE_MANAGER");
  expect(foldedKey("SORTIE_MANAGER_").startsWith("SORTIE_MANAGER_")).toBe(true);
  expect(foldedKey("SORTIE_MANAGERX_PORT").startsWith("SORTIE_MANAGER_")).toBe(false);
  expect(foldedKey("")).toBe("");
  expect(foldedKey("   ")).toBe("");
});

test("childEnv never inherits a folded manager spelling or XDG_CONFIG_HOME, sessionEnv pins TERM only", () => {
  const env = {
    PATH: "/bin",
    TERM: "dumb",
    SORTIE_MANAGER_OTLP_TOKEN: "bearer",
    "sortıe_manager_port": "9999",
    " SORTİE_MANAGER_HISTORY ": "/tmp/h.db",
    "xdg_config_home": "/cfg",
    EMPTY: undefined,
  } as Record<string, string | undefined>;
  expect(childEnv(env)).toEqual({ PATH: "/bin", TERM: "dumb" });
  expect(sessionEnv(env)).toEqual({ PATH: "/bin", TERM: "xterm-256color" });
  // A near-miss name is the operator's own variable: it rides along untouched.
  expect(childEnv({ SORTIE_MANAGERX_PORT: "1", SORTIE_MANAGER: "2", PATH: "/bin" })).toEqual({ SORTIE_MANAGERX_PORT: "1", SORTIE_MANAGER: "2", PATH: "/bin" });
});

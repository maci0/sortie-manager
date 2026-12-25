import { expect, test } from "bun:test";
import { childEnv, foldedKey, sessionEnv } from "../src/childenv.ts";

// `config.test.ts` reaches `foldedKey` only through `loadConfig` and `sessionEnv`.
// A fold that broke for a spelling those cases do not use (dotless ı, a no-break
// space, I with a combining dot) would strip nothing from production children.
// Each step of the fold (trim, NFC, İ/ı, upper case) has its own case here, and so
// have the spellings that must not fold onto the manager prefix.
test("foldedKey folds trim, NFC, Turkish İ/ı and case onto the canonical key", () => {
  expect(foldedKey("SORTIE_MANAGER_PORT")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey(" sortie_manager_port ")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey(" SORTIE_MANAGER_PORT ")).toBe("SORTIE_MANAGER_PORT");
  // Precomposed İ (U+0130) survives toUpperCase(); only the explicit map folds it.
  expect(foldedKey("SORTİE_MANAGER_PORT")).toBe("SORTIE_MANAGER_PORT");
  // I with combining dot above (U+0307) composes to İ in NFC, then folds the same way.
  expect(foldedKey("SORTİE_MANAGER_PORT")).toBe("SORTIE_MANAGER_PORT");
  // Dotless ı (U+0131) uppercases to I already; the map names it too.
  expect(foldedKey("sortıe_manager_port")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("xdg_config_home")).toBe("XDG_CONFIG_HOME");
  expect(foldedKey(" XDG_CONFIG_HOME ")).toBe("XDG_CONFIG_HOME");
  expect(foldedKey("PATH")).toBe("PATH");
  expect(foldedKey("path")).toBe("PATH");
  // Invisible characters are dropped wherever they are (inside, a leading BOM,
  // controls): a .env that went through a rich-text editor folds onto the canonical key,
  // so startup rejects it as unknown and every spawn strips it.
  expect(foldedKey("SORTIE\u200b_MANAGER_PORT")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("\ufeffSORTIE_MANAGER_PORT")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("SORTIE_MANAGER_PORT\u200b")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("SORTIE\u00ad_MANAGER_PORT")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("SORTIE_MANAGER_\u202ePORT")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("SORTIE\u200e_MANAGER_PORT")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("SORTIE_MANAGER_PORT\u0007")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("XDG\u200b_CONFIG_HOME")).toBe("XDG_CONFIG_HOME");
  // Whitespace inside is dropped too (NBSP, tab): no environment name
  // legitimately has any.
  expect(foldedKey("SORTIE\u00a0_MANAGER_PORT")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("SORTIE_MANAGER_\tPORT")).toBe("SORTIE_MANAGER_PORT");
  // Whitespace in place of the underscore folds to a name off the prefix, which does nothing.
  expect(foldedKey("SORTIE_MANAGER\u00a0PORT")).toBe("SORTIE_MANAGERPORT");
  expect(foldedKey("SORTIE MANAGER PORT")).toBe("SORTIEMANAGERPORT");
  // ZWJ and ZWNJ stay (hasInvisible keeps them for scripts that need them inside
  // a word), so they keep the key off the prefix.
  expect(foldedKey("SORTIE\u200d_MANAGER_PORT")).toBe("SORTIE\u200d_MANAGER_PORT");
  expect(foldedKey("SORTIE\u200c_MANAGER_PORT")).toBe("SORTIE\u200c_MANAGER_PORT");
});

test("foldedKey keeps near-miss spellings off the manager prefix", () => {
  // childEnv strips by the folded prefix: a fold that swallowed the trailing
  // underscore, or a letter before the name, would strip a variable of the
  // operator.
  expect(foldedKey("SORTIE_MANAGER")).toBe("SORTIE_MANAGER");
  expect(foldedKey("SORTIE_MANAGER_").startsWith("SORTIE_MANAGER_")).toBe(true);
  expect(foldedKey("SORTIE_MANAGERX_PORT").startsWith("SORTIE_MANAGER_")).toBe(false);
  expect(foldedKey("")).toBe("");
  expect(foldedKey("   ")).toBe("");
});

test("childEnv never inherits a folded manager spelling, sessionEnv pins TERM only", () => {
  const env = {
    PATH: "/bin",
    TERM: "dumb",
    SORTIE_MANAGER_OTLP_TOKEN: "bearer",
    "sortıe_manager_port": "9999",
    " SORTİE_MANAGER_HISTORY ": "/tmp/h.db",
    XDG_CONFIG_HOME: "/cfg",
    EMPTY: undefined,
  } as Record<string, string | undefined>;
  expect(childEnv(env)).toEqual({ PATH: "/bin", TERM: "dumb", XDG_CONFIG_HOME: "/cfg" });
  expect(sessionEnv(env)).toEqual({ PATH: "/bin", TERM: "xterm-256color", XDG_CONFIG_HOME: "/cfg" });
  // A near miss is the operator's own variable and passes untouched, ZWJ and ZWNJ
  // spellings included.
  expect(childEnv({ SORTIE_MANAGERX_PORT: "1", SORTIE_MANAGER: "2", PATH: "/bin" })).toEqual({ SORTIE_MANAGERX_PORT: "1", SORTIE_MANAGER: "2", PATH: "/bin" });
  expect(childEnv({ "SORTIE\u200d_MANAGER_PORT": "1", PATH: "/bin" })).toEqual({ "SORTIE\u200d_MANAGER_PORT": "1", PATH: "/bin" });
});

test("childEnv stores a __proto__ name as data, not a prototype mutation", () => {
  const env: Record<string, string | undefined> = { PATH: "/bin" };
  Object.defineProperty(env, "__proto__", { value: "polluted", enumerable: true, configurable: true });
  const out = childEnv(env);
  expect(Object.keys(out).sort()).toEqual(["PATH", "__proto__"]);
  expect(Object.getOwnPropertyDescriptor(out, "__proto__")?.value).toBe("polluted");
  expect(Object.getPrototypeOf(out)).toBe(null);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

test("childEnv returns the same object until the number of variables changes", () => {
  const env: Record<string, string | undefined> = { PATH: "/bin", SORTIE_MANAGER_PORT: "7777" };
  const first = childEnv(env);
  expect(childEnv(env)).toBe(first);
  env.NEW_VAR = "v";
  const added = childEnv(env);
  expect(added).not.toBe(first);
  expect(added.NEW_VAR).toBe("v");
  delete env.PATH;
  const removed = childEnv(env);
  expect(removed.PATH).toBeUndefined();
  expect(Object.keys(removed)).toEqual(["NEW_VAR"]);
  expect(childEnv({ PATH: "/bin" })).toEqual({ PATH: "/bin" });
});

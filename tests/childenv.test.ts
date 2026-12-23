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
  // Invisible characters are dropped wherever they sit (interior, leading BOM, control):
  // a hand-written .env pasted through a rich-text editor folds onto the canonical key,
  // so startup rejects it as unknown and every spawn strip removes it.
  expect(foldedKey("SORTIE\u200b_MANAGER_PORT")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("\ufeffSORTIE_MANAGER_PORT")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("SORTIE_MANAGER_PORT\u200b")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("SORTIE\u00ad_MANAGER_PORT")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("SORTIE_MANAGER_\u202ePORT")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("SORTIE\u200e_MANAGER_PORT")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("SORTIE_MANAGER_PORT\u0007")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("XDG\u200b_CONFIG_HOME")).toBe("XDG_CONFIG_HOME");
  // Interior whitespace (NBSP, tab) is dropped too: env names never legitimately
  // carry whitespace, so a tab inside the name folds onto the canonical key.
  expect(foldedKey("SORTIE\u00a0_MANAGER_PORT")).toBe("SORTIE_MANAGER_PORT");
  expect(foldedKey("SORTIE_MANAGER_\tPORT")).toBe("SORTIE_MANAGER_PORT");
  // Whitespace replacing the underscore folds off-prefix (inert), like any near-miss.
  expect(foldedKey("SORTIE_MANAGER\u00a0PORT")).toBe("SORTIE_MANAGERPORT");
  expect(foldedKey("SORTIE MANAGER PORT")).toBe("SORTIEMANAGERPORT");
  // ZWJ/ZWNJ stay (hasInvisible keeps them for scripts that need them in a word):
  // they keep the key off the manager prefix, like any other near-miss spelling.
  expect(foldedKey("SORTIE\u200d_MANAGER_PORT")).toBe("SORTIE\u200d_MANAGER_PORT");
  expect(foldedKey("SORTIE\u200c_MANAGER_PORT")).toBe("SORTIE\u200c_MANAGER_PORT");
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
  // A near-miss name is the operator's own variable: it rides along untouched.
  // ZWJ/ZWNJ spellings are near-misses too (kept by the fold, never on the prefix).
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

test("childEnv memo serves the same env object by reference and busts on a key-count change", () => {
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

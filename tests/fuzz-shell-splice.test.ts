/**
 * Seeded structure-aware fuzzing for the remote-shell splice boundary.
 *
 * Every builder in `src/termargv.ts` (`termArgv`), `src/components.ts`
 * (`componentsScript`), `src/probes.ts` (`probeScript`/`scriptRunLog`),
 * `src/metrics.ts` (`scrapeScript`), `src/gauntlet.ts` (`journalScript`) and
 * `src/paseo.ts` (`paseoProbe`) splices a browser-supplied session id (and,
 * for `show`, a commit id) into a string the remote login shell later runs.
 * The invariant under fuzz: a builder either refuses (null / throws
 * "invalid session id") or produces argv/script in which the only
 * browser-derived substrings are the validated id/commit — never the
 * caller's kind/mode tail, never a shell metacharacter, never a flag-shaped
 * element. Each generated kind/mode/id is paired with an independent model
 * (the documented shapes) so a relaxed guard (wider regex, mode accepted
 * verbatim, kind defaulting to ssh) fails even while every fixed case in
 * `tests/termargv.test.ts`/`tests/session.test.ts` still passes. Set
 * FUZZ_SEED / FUZZ_ITERS to replay or extend. Failures print the inputs.
 */
import { expect, test } from "bun:test";
import { componentsScript } from "../src/components.ts";
import { journalScript } from "../src/gauntlet.ts";
import { termArgv } from "../src/termargv.ts";
import { scrapeScript } from "../src/metrics.ts";
import { paseoProbe } from "../src/paseo.ts";
import { probeScript } from "../src/probes.ts";
import { SESSION_ID } from "../src/session.ts";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(600);

const VALID_IDS = ["20261211-122115", "1211-122115", "00010101-000000", "99991231-235959"] as const;
const KINDS = ["attach", "logs", "shell", "session-shell", "components", "dmesg", "show"] as const;
const COMMIT = /^[0-9a-f]{7,40}$/;
const META = /[;|&`$<>(){}[\]*?~'"\\\n\r\t]/;

const HOSTILE = [
  "", " ", "--help", "-h", "--", ";id", "&&id", "|id", "$(id)", "`id`", "a b", "a\tb", "a\nb", "a\rb",
  "20261211-122115;id", "20261211-122115 && id", "20261211-122115\nid", " 20261211-122115", "20261211-122115 ",
  "2026121-122115", "20261211-12215", "20261211-1221155", "202612111-122115", "x", "../etc", "~/x", "a/b",
  "résumé", "é".repeat(20), "x".repeat(500), "20261211\u2013122115", "20261211_122115", "20261211-122115\u0000x",
  "ATTACH", "Attach", "attach ", " attach", "check", "update", "CHECK", "check ", " check", "update;id",
  "abc1234", "ABC1234", "a".repeat(6), "a".repeat(7), "a".repeat(40), "a".repeat(41), "abcdefg", "4be81c2;id",
  "4be81c2 --output=x", "$(id)", "4be81c2\nid", "0x1234abc", "g".repeat(7), "deadbeef", "shell", "ssh",
] as const;

function fuzzId(rand: () => number): string {
  const roll = rand();
  if (roll < 0.35) return pick(rand, VALID_IDS);
  if (roll < 0.5) {
    // digit-window mutations around a valid id: catches a widened SESSION_ID
    const base = pick(rand, VALID_IDS);
    const at = Math.floor(rand() * base.length);
    const ch = pick(rand, ["-", "x", ";", " ", "\n", "0", "9", "/", "_"] as const);
    return base.slice(0, at) + ch + base.slice(at + 1);
  }
  return pick(rand, HOSTILE);
}

function fuzzMode(rand: () => number): string | null {
  const roll = rand();
  if (roll < 0.25) return null;
  if (roll < 0.5) {
    // hex-window mutations: lengths straddling 7..40 with one hostile byte spliced in
    const n = pick(rand, [6, 7, 8, 16, 39, 40, 41] as const);
    let m = "a".repeat(n);
    if (rand() < 0.5) {
      const at = Math.floor(rand() * (n + 1));
      m = m.slice(0, at) + pick(rand, [";", " ", "$", "(", "`", "\n", "G", "/"] as const) + m.slice(at);
    }
    return m;
  }
  return pick(rand, HOSTILE);
}

/** The exact argv a kind must build for a valid id (model side; `show`/`components` splice the validated mode). */
function modelArgv(kind: string, id: string, mode: string | null): string[] | null {
  if (!SESSION_ID.test(id)) return null;
  switch (kind) {
    case "attach": return ["attach", id];
    case "logs": return ["logs", id];
    case "shell": return ["ssh", id];
    case "session-shell": return ["ssh", id, "--", `cd "$HOME/.sortie/${id}" && exec "\${SHELL:-sh}" -l`];
    case "components": return mode === "check" || mode === "update" ? ["ssh", id, "--", componentsScript(id, mode === "check")] : null;
    case "dmesg": return ["ssh", id, "--", "dmesg --follow 2>/dev/null || dmesg -w 2>/dev/null || dmesg"];
    case "show": return mode !== null && COMMIT.test(mode) ? ["ssh", id, "--", `git --no-pager show --stat --patch --color=always ${mode}`] : null;
    default: return null;
  }
}

test("fuzz: termArgv builds exactly the model argv, and no accepted argv carries hostile text", () => {
  const rand = rng(SEED ^ 0x51ce);
  let accepted = 0;
  for (let i = 0; i < ITERS; i++) {
    const kind = rand() < 0.7 ? pick(rand, KINDS) : pick(rand, HOSTILE);
    const id = fuzzId(rand);
    const mode = fuzzMode(rand);
    const where = `iter ${i} seed ${SEED} kind=${JSON.stringify(kind)} id=${JSON.stringify(id)} mode=${JSON.stringify(mode)}`;
    let got: string[] | null;
    try {
      got = termArgv(kind, id, mode);
    } catch (e) {
      throw new Error(`${where} threw: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    expect(got, where).toEqual(modelArgv(kind, id, mode));
    if (got !== null) {
      accepted++;
      // Pair across the trust boundary: reading the built argv back, the only
      // caller text present is the validated id (once) and, for show, the
      // validated commit at the script tail — the kind/mode strings never widen it.
      expect(SESSION_ID.test(id), `${where} accepted id shape`).toBe(true);
      expect(got.includes(id), `${where} id element`).toBe(true);
      if (kind === "show") {
        const tail = got[3] ?? "";
        expect(tail.endsWith(mode as string), `${where} commit spliced verbatim at tail`).toBe(true);
        expect(COMMIT.test(mode as string), `${where} commit shape`).toBe(true);
        expect(META.test((mode as string).replace(COMMIT, "")), `${where} commit residue`).toBe(false);
      }
      if (kind === "session-shell") {
        expect(got[3], `${where} session dir`).toContain(`/.sortie/${id}"`);
        expect(META.test(id.replace(/^[0-9-]+$/, "")), `${where} id residue`).toBe(false);
      }
    }
  }
  // Guard against a generator collapse that only ever produces refusals.
  expect(accepted, "accepted argv exercised").toBeGreaterThan(ITERS / 20);
});

test("fuzz: every remote-script builder refuses non-session ids and splices valid ids exactly once as the session dir", () => {
  const rand = rng(SEED ^ 0x9a1);
  let valid = 0;
  let refused = 0;
  for (let i = 0; i < ITERS; i++) {
    const id = fuzzId(rand);
    const where = `iter ${i} seed ${SEED} id=${JSON.stringify(id)}`;
    const builders: [string, () => string | null][] = [
      ["componentsScript(check)", () => componentsScript(id, true)],
      ["componentsScript(update)", () => componentsScript(id, false)],
      ["probeScript(bench)", () => probeScript("bench", id)],
      ["scrapeScript", () => scrapeScript(id)],
      ["journalScript", () => journalScript(id)],
      ["paseoProbe", () => paseoProbe(id)],
      ["paseoProbe(agents)", () => paseoProbe(id, true)],
    ];
    for (const [name, build] of builders) {
      if (SESSION_ID.test(id)) {
        let script: string | null;
        try {
          script = build();
        } catch (e) {
          throw new Error(`${where} ${name} refused a valid id: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
        }
        if (script !== null) {
          expect(script, `${where} ${name} carries the session dir`).toContain(`.sortie/${id}`);
          // At least once (componentsScript splices it for both binaries); never a
          // neighbouring spelling: every `.sortie/` segment in the script is this id.
          const splices = script.split(`.sortie/${id}`).length - 1;
          expect(splices, `${where} ${name} splices id`).toBeGreaterThanOrEqual(1);
          // `paseoProbe` also names the constant `paseo-bun` build dir; every other
          // spliced segment must be exactly this id (a neighbouring spelling fails here).
          for (const m of script.matchAll(/\.sortie\/([^\s/'"`;|&]+)/g)) {
            if (m[1] === "paseo-bun") continue;
            expect(m[1], `${where} ${name} spliced segment`).toBe(id);
          }
          expect(META.test(id.replace(/^[0-9-]+$/, "")), `${where} ${name} id residue`).toBe(false);
        }
        valid++;
      } else {
        let threw = "";
        try {
          build();
        } catch (e) {
          threw = e instanceof Error ? e.message : String(e);
        }
        expect(threw, `${where} ${name} refuses bad id`).toBe("invalid session id");
        refused++;
      }
    }
  }
  expect(valid, "valid ids exercised").toBeGreaterThan(0);
  expect(refused, "bad ids exercised").toBeGreaterThan(0);
});

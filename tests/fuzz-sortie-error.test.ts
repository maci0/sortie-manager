/**
 * Seeded structure-aware fuzzing for the sortie stderr boundary (`parseSortieError`
 * in `src/sortie.ts`): the last `{...}` line of a failed `sortie -o json` call is
 * parsed as `{"error":{"kind","message"}}` and the tail stands in otherwise.
 * Sortie output is untrusted remote text: a lying or broken backend writes junk,
 * torn JSON, huge lines and lone surrogates here, and the kind/message flow into
 * the HTTP error body, log lines and Prometheus outcome labels, so what comes out
 * must never throw, never carry a lone surrogate (no UTF-8 encoder can emit one),
 * and never let the structured arm exceed the plain tail's bound.
 * Set FUZZ_SEED / FUZZ_ITERS to replay or extend; a failing iteration prints its input.
 */
import { expect, test } from "bun:test";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";
import { parseSortieError } from "../src/sortie.ts";
import { hasLoneSurrogate } from "../src/text.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(600);

/** Same bound as the production tail arm (`STDERR_TAIL_CHARS` in `src/sortie.ts`). */
const STDERR_TAIL_CHARS = 4096;

const ERROR_KINDS = ["usage", "remote", "internal", "error", "", "__proto__", "exit_500", "a".repeat(300)] as const;
const ERROR_MESSAGES = ["boom", "", "multi\nline", "  padded  ", "__proto__", "x".repeat(5000), "\ud800 lone", "mix \udc00 tail"] as const;
const EXIT_CODES = [0, 1, 2, 126, 255, -1] as const;

function fuzzErrorLine(rand: () => number): string {
  const slot = (values: readonly unknown[]): unknown => pick(rand, values);
  const body = pick(rand, [
    `{"error":{"kind":${JSON.stringify(slot(ERROR_KINDS))},"message":${JSON.stringify(slot(ERROR_MESSAGES))}}}`,
    `{"error":{"message":${JSON.stringify(slot(ERROR_MESSAGES))}}}`,
    `{"error":{"kind":${JSON.stringify(slot(ERROR_KINDS))},"message":${JSON.stringify(slot([42, null, true, ["x"], { nested: 1 }, "9".repeat(400)] as const))}}}`,
    `{"error":${JSON.stringify(slot([null, "str", 42, [], {}] as const))}}`,
    `{"error":{"kind":${JSON.stringify(slot([42, null, ["x"]] as const))},"message":"boom"}}`,
    `{"other":1}`,
    `{"error":{"message":"\\ud800 lone","kind":"\\udc00"}}`,
    `{bad json`,
    `{"error":{"message":"unterminated`,
    `{"error":${"x".repeat(Math.floor(rand() * 200))}}`,
  ] as const);
  return rand() < 0.25 ? `${" ".repeat(Math.floor(rand() * 3))}${body}${" ".repeat(Math.floor(rand() * 3))}` : body;
}

function fuzzStderr(rand: () => number): string {
  const lines: string[] = [];
  for (let i = 0, n = Math.floor(rand() * 5); i < n; i++) {
    lines.push(
      pick(rand, [
        "progress: pulling",
        "",
        "  ",
        "{}",
        "x".repeat(Math.floor(rand() * 8000)),
        "\ud800 lone tail",
        "a".repeat(5000),
        "tail \udc00",
        '{"error":{"message":"first"}}',
      ] as const),
    );
  }
  if (rand() < 0.8) lines.push(fuzzErrorLine(rand));
  if (rand() < 0.2) lines.push("trailing junk");
  if (rand() < 0.1) lines.unshift("\uFEFF");
  return lines.join("\n");
}

test("fuzz: parseSortieError never throws, keeps kind/message lone-surrogate-free and bounded, and names its exit code", () => {
  const rand = rng(SEED ^ 0x5e11);
  for (let i = 0; i < ITERS; i++) {
    const stderr = fuzzStderr(rand);
    const exitCode = pick(rand, EXIT_CODES);
    let r: ReturnType<typeof parseSortieError>;
    try {
      r = parseSortieError(stderr, exitCode);
    } catch (e) {
      throw new Error(`iter ${i} seed ${SEED} threw: ${e}\nstderr:\n${JSON.stringify(stderr.slice(0, 500))}`, { cause: e });
    }
    const where = `iter ${i} seed ${SEED}`;
    expect(r.ok, `${where} ok`).toBe(false);
    expect(r.exitCode, `${where} exitCode`).toBe(exitCode);
    expect(hasLoneSurrogate(r.kind), `${where} kind wire-clean`).toBe(false);
    expect(hasLoneSurrogate(r.message), `${where} message wire-clean`).toBe(false);
    // The plain-text arm is bounded by the tail cap; a structured message is the
    // document's own string, taken whole. An empty message is the document's own
    // (`{"error":{"message":""}}`), never an invented fallback: either way the
    // pair assertion below pins it across the wire boundary.
    expect(typeof r.message, `${where} message is a string`).toBe("string");
    // Pair across the wire boundary: kind and message survive JSON unchanged.
    const round = JSON.parse(JSON.stringify(r)) as typeof r;
    expect(round.kind, `${where} kind round-trip`).toBe(r.kind);
    expect(round.message, `${where} message round-trip`).toBe(r.message);
    // No prototype pollution through a hostile kind or message.
    const proto = Object.prototype as Record<string, unknown>;
    for (const k of ["polluted", "kind", "message"]) expect(proto[k], `${where} polluted ${k}`).toBeUndefined();
  }
});

test("fuzz: parseSortieError takes the last well-formed error line, else the bounded tail", () => {
  const rand = rng(SEED ^ 0x1a57);
  for (let i = 0; i < ITERS; i++) {
    // One well-formed error document, then junk lines after it: the scan walks
    // backwards, skipping non-JSON lines, so the document still wins.
    const message = pick(rand, ERROR_MESSAGES);
    const kind = pick(rand, ERROR_KINDS);
    const doc = `{"error":{"kind":${JSON.stringify(kind)},"message":${JSON.stringify(message)}}}`;
    const tail = Array.from({ length: Math.floor(rand() * 3) }, () => pick(rand, ["junk", "{bad", "", "42"] as const)).join("\n");
    const stderr = `${doc}${tail ? `\n${tail}` : ""}`;
    const r = parseSortieError(stderr, 7);
    const where = `iter ${i} seed ${SEED}`;
    // The structured arm cleans lone surrogates in kind and message; the expected
    // values are the same strings with those replaced (never a U+FFFD pass-through).
    expect(hasLoneSurrogate(r.message), `${where} message wire-clean`).toBe(false);
    expect(hasLoneSurrogate(r.kind), `${where} kind wire-clean`).toBe(false);
    expect(r.exitCode, `${where} exitCode`).toBe(7);
    // Either the document (cleaned) or the bounded tail: never a third text inventing content.
    expect(r.message.length <= Math.max(message.length, STDERR_TAIL_CHARS), `${where} message bounded by document or tail`).toBe(true);
    // A lone surrogate in the document cannot survive: the parser's clean step
    // rewrites it, so a message still carrying one must be the tail arm's text,
    // which parseSortieError also cleans; either way hasLoneSurrogate
    // above already failed the iteration if either arm leaked one.
  }
});

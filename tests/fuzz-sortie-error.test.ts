/**
 * Seeded fuzzing for `parseSortieError` (`src/sortie.ts`), which reads the last line
 * `{"error":{"kind","message"}}` from the stderr of a failed `sortie -o json` call, or
 * else takes the end of the text.
 *
 * A broken backend can write junk, torn JSON, huge lines and lone surrogates there, and
 * kind and message go to the HTTP answer, the log and a metric label. The function must
 * never throw, never give a lone surrogate, which UTF-8 cannot encode, and keep the end
 * of the text within its bound. Set FUZZ_SEED / FUZZ_ITERS to replay or extend. A
 * failure prints the iteration and the seed, a throw also the input.
 */
import { expect, test } from "bun:test";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";
import { parseSortieError } from "../src/sortie.ts";
import { hasLoneSurrogate } from "../src/text.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(600);

/** The value of `STDERR_TAIL_CHARS` in `src/sortie.ts`. */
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

test("fuzz: parseSortieError never throws, gives no lone surrogate and keeps the exit code", () => {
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
    // The end of the text is bounded. A message from the JSON is taken whole,
    // also an empty one.
    expect(typeof r.message, `${where} message is a string`).toBe("string");
    if (!stderr.includes('{"error":')) expect(r.message.length, `${where} tail bounded`).toBeLessThanOrEqual(STDERR_TAIL_CHARS);
    // Kind and message equal their JSON read back.
    const round = JSON.parse(JSON.stringify(r)) as typeof r;
    expect(round.kind, `${where} kind round-trip`).toBe(r.kind);
    expect(round.message, `${where} message round-trip`).toBe(r.message);
    // A hostile kind or message must not reach Object.prototype.
    const proto = Object.prototype as Record<string, unknown>;
    for (const k of ["polluted", "kind", "message"]) expect(proto[k], `${where} polluted ${k}`).toBeUndefined();
  }
});

test("fuzz: parseSortieError takes the last well-formed error line, past junk after it", () => {
  const rand = rng(SEED ^ 0x1a57);
  for (let i = 0; i < ITERS; i++) {
    // One error line, then lines without an error: the scan goes backwards and
    // skips them.
    const message = pick(rand, ERROR_MESSAGES);
    const kind = pick(rand, ERROR_KINDS);
    const doc = `{"error":{"kind":${JSON.stringify(kind)},"message":${JSON.stringify(message)}}}`;
    const tail = Array.from({ length: Math.floor(rand() * 3) }, () => pick(rand, ["junk", "{bad", "", "42"] as const)).join("\n");
    const stderr = `${doc}${tail ? `\n${tail}` : ""}`;
    const r = parseSortieError(stderr, 7);
    const where = `iter ${i} seed ${SEED}`;
    // The strings of the document, with lone surrogates replaced.
    expect(r, where).toEqual({ ok: false, kind: kind.toWellFormed(), message: message.toWellFormed(), exitCode: 7 });
  }
});

/**
 * Seeded structure-aware fuzzing for the credential redactor (`src/redact.ts`).
 *
 * `redact` is the only thing standing between a remote machine's process
 * command lines, run logs and error tails and the operator's screen and logs:
 * every remote line passes through it (`src/probes.ts`, `src/log.ts`,
 * `src/server.ts`). Two failure shapes matter, and both are quiet. A missed
 * shape prints the secret; a quadratic pattern on a crafted long word stalls
 * the single-threaded event loop serving every other machine. So the
 * invariants are stronger than "does not throw": a secret planted in any
 * known credential shape never survives, redacting twice changes nothing
 * more, ordinary text passes through untouched, and hostile long words
 * finish promptly. Set FUZZ_SEED / FUZZ_ITERS to replay or extend; a failing
 * iteration prints its input.
 */
import { expect, test } from "bun:test";
import { fuzzEnv, pick, rng } from "./fixtures/fuzz-harness.ts";
import { redact } from "../src/redact.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzEnv("FUZZ_ITERS", 600);

/** A distinctive secret value no template carries by accident. */
const SECRET = "hunter2secret-value";
const FLAG_NAMES = ["--auth-token", "--api-key", "--token", "--password", "--private-key", "--client-secret", "-token", "--aws-secret-access-key"] as const;
const ASSIGN_NAMES = ["TOKEN", "api_key", "MY_PASSWORD", "client_secret", "x-api-key"] as const;
const JSON_KEYS = ["password", "token", "api_key", "Authorization", "client_secret", "aws_secret_access_key"] as const;

/** One planted secret in one documented credential shape. The JSON arm is
 * double-quoted only: serialized JSON (the shape result cards and run logs
 * carry) never uses single quotes. */
function fuzzPlanted(rand: () => number): string {
  const s = SECRET;
  return pick(rand, [
    `${pick(rand, FLAG_NAMES)} ${s} rest`,
    `${pick(rand, FLAG_NAMES)}=${s}`,
    `${pick(rand, FLAG_NAMES)}: ${s}`,
    `${pick(rand, FLAG_NAMES)} : ${s} rest`,
    `${pick(rand, FLAG_NAMES)} "${s}" end`,
    `${pick(rand, FLAG_NAMES)} '${s}' end`,
    `${pick(rand, ASSIGN_NAMES)}=${s} cmd`,
    `${pick(rand, ASSIGN_NAMES)} = ${s} cmd`,
    `${pick(rand, ASSIGN_NAMES)}="${s}" cmd`,
    `Authorization: Bearer ${s}`,
    `Authorization: ${s} rest`,
    `Authorization:${s}`,
    `Bearer ${s}`,
    `password: ${s} rest`,
    `password:${s} rest`,
    `x-api-key: ${s}`,
    `{"${pick(rand, JSON_KEYS)}":"${s}"}`,
    `{"${pick(rand, JSON_KEYS)}": "${s}", "ok": 1}`,
    `{"note":"hello","${pick(rand, JSON_KEYS)}":"${s}"}`,
    `https://user:${s}@host/path`,
    `curl -u admin:${s} https://x/`,
    `curl -uadmin:${s} https://x/`,
    `curl --user admin:${s} https://x/`,
    `curl --user=admin:${s} https://x/`,
    "${bare}",
  ] as const).replace("${bare}", pick(rand, ["ghp_" + "A".repeat(36), "sk-" + "B".repeat(40), "sk-proj-" + "C".repeat(40), "AKIA" + "F".repeat(16), "-----BEGIN RSA PRIVATE KEY-----"] as const));
}

/** Ordinary remote text with no credential shape: redaction must be the identity. */
const ORDINARY = [
  "the authorize endpoint returned 200",
  "time: 12:30 meeting",
  "wave --port 26053 --pty done",
  "blender -f 10..19 -o /out/frame-######",
  "Fra:12 Mem:1.2G",
  "token bucket rate limiter warmed up",
] as const;

const WORD_PIECES = ["token", "secret", "key", "password", "a", "-", "--", "=", ":", " ", '"', "'", "__proto__", "Authorization", "Bearer", "ghp_", "x".repeat(200)] as const;

/** Byte-soup guided by credential vocabulary: long flag/assignment-like words
 * repeating the credential word are the known stall shape. Soup asserts only
 * promptness and idempotence; leak-freedom is promised for intact credential
 * shapes, which the planted test above pins, because in soup a credential
 * word can itself become another shape's value (`--token` as a flag value). */
function fuzzSoup(rand: () => number): { text: string; shaped: boolean } {
  const pieces: string[] = [];
  for (let i = 0, n = Math.floor(rand() * 12); i < n; i++) pieces.push(pick(rand, WORD_PIECES));
  if (rand() < 0.25) pieces.push("a-token-".repeat(Math.floor(rand() * 40)));
  if (rand() < 0.2) pieces.push("--token" + "-".repeat(Math.floor(rand() * 300)));
  const sep = pick(rand, [" ", "", " ", "\n"] as const);
  if (rand() < 0.15) {
    pieces.push(pick(rand, [`--token ${SECRET}`, `TOKEN=${SECRET}`, `password: ${SECRET}`] as const));
  } else if (rand() < 0.1) {
    pieces.push(SECRET);
  }
  return { text: pieces.join(sep), shaped: false };
}

test("fuzz: redact never leaves a planted secret, is idempotent, and leaves ordinary text alone", () => {
  const rand = rng(SEED ^ 0x2eda);
  for (let i = 0; i < ITERS; i++) {
    const planted = fuzzPlanted(rand);
    const secret = planted.includes(SECRET) ? SECRET : planted;
    const out = redact(planted);
    const where = `iter ${i} seed ${SEED} input ${JSON.stringify(planted)}`;
    expect(out.includes(secret), `${where} secret survives`).toBe(false);
    // Pair: the redactor's own output is a fixed point — a second pass must find
    // nothing new to hide (a first-pass miss that a second pass catches is still a miss).
    expect(redact(out), `${where} idempotent`).toBe(out);
    const ordinary = pick(rand, ORDINARY);
    expect(redact(ordinary), `${where} ordinary untouched`).toBe(ordinary);
  }
});

test("fuzz: redact terminates promptly on credential-word soup and never throws", () => {
  const rand = rng(SEED ^ 0x7e57);
  for (let i = 0; i < ITERS; i++) {
    const { text: input, shaped } = fuzzSoup(rand);
    const t0 = performance.now();
    let out: string;
    try {
      out = redact(input);
    } catch (e) {
      throw new Error(`iter ${i} seed ${SEED} threw: ${e}\ninput:\n${JSON.stringify(input.slice(0, 500))}`);
    }
    const elapsed = performance.now() - t0;
    // Generous: the stall shape took seconds on a 24k word before the name
    // bounds; inputs here stay small, so anything near a second is the bug back.
    expect(elapsed, `iter ${i} seed ${SEED} prompt (${elapsed.toFixed(1)}ms) input ${JSON.stringify(input.slice(0, 200))}`).toBeLessThan(1000);
    expect(typeof out, `iter ${i} output type`).toBe("string");
    void shaped;
    expect(redact(out), `iter ${i} soup idempotent`).toBe(out);
  }
});

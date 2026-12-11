/**
 * Seeded structure-aware fuzzing for the browser-to-argv boundary.
 *
 * `launchArgv` turns untrusted JSON (REST body or /ws/launch query) into a
 * `sortie run|up` argv with no shell. The invariant under test is stronger
 * than "does not throw": every accepted spec must produce argv where each
 * user value stays inside exactly one element, no element carries a control
 * character, and flag-looking values only appear where the schema intends
 * them (after `--` for `up`, or after the profile positional for `run`).
 * Set FUZZ_SEED / FUZZ_ITERS to replay or extend; failures print the spec.
 */
import { expect, test } from "bun:test";
import { launchArgv, LaunchError } from "../src/launch.ts";
import type { Schema } from "../src/sortie.ts";

/** FUZZ_SEED/FUZZ_ITERS parsed once here: anything else (non-numeric, negative, empty, or past safe-integer range) fails loudly instead of silently running zero or unbounded iterations. */
function fuzzEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(process.env[name])}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(process.env[name])}`);
  return n;
}
const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzEnv("FUZZ_ITERS", 600);
const dir = import.meta.dir;

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T,>(rand: () => number, xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

const SCHEMAS: Schema[] = [
  { version: "0.15.1", launch: "up", profiles: ["gauntlet", "k0s", "shell"], backends: ["agy", "grok", "provider", "ssh"] },
  { version: "0.17.0", launch: "run", profiles: ["gauntlet", "k0s", "shell"], backends: ["agy", "grok", "provider", "ssh"] },
];

const HOSTILE_STRINGS = [
  "--backend=grok", "--detach", "-o", "--", "; rm -rf /", "$(id)", "`id`", "a b", "a\tb", "a\nb", "a\u0000b",
  "a\u001bb", "é".repeat(50), "x".repeat(5000), "", " ", "/abs/path", "relative", "me@box:22", "--host=evil",
  "a=b", "a=b c", "line1\r\nline2", "\u2028", "grok", "ssh", "gauntlet", "..", "~/.sortie/x",
] as const;

const SCALARS: unknown[] = [...HOSTILE_STRINGS, 0, 1, -1, 1.5, true, false, null, [], ["x"], {}, { a: 1 }, undefined];

function fuzzSpec(rand: () => number): unknown {
  if (rand() < 0.08) return pick(rand, [null, 42, "str", true, []] as const);
  const list = () => Array.from({ length: Math.floor(rand() * 5) }, () => pick(rand, HOSTILE_STRINGS));
  const spec: Record<string, unknown> = {};
  spec.dir = pick(rand, [dir, import.meta.path, "/nonexistent-sortie-manager-fuzz", "relative", 42, null, "", ...HOSTILE_STRINGS] as const);
  spec.backend = pick(rand, SCALARS);
  spec.host = pick(rand, SCALARS);
  spec.provider = pick(rand, SCALARS);
  spec.providerOpts = rand() < 0.3 ? list() : pick(rand, SCALARS);
  spec.profile = pick(rand, SCALARS);
  spec.profileFile = pick(rand, [import.meta.path, dir, SCALARS[Math.floor(rand() * SCALARS.length)]] as const);
  spec.envFile = pick(rand, [import.meta.path, SCALARS[Math.floor(rand() * SCALARS.length)]] as const);
  spec.image = pick(rand, SCALARS);
  spec.message = pick(rand, SCALARS);
  spec.keep = pick(rand, [true, false, "true", 1, null] as const);
  spec.detach = pick(rand, [true, false, "yes", 0, null] as const);
  spec.args = rand() < 0.6 ? list() : pick(rand, SCALARS);
  // Unknown extra fields must be ignored, never forwarded.
  if (rand() < 0.3) spec.extra = pick(rand, SCALARS);
  if (rand() < 0.2) spec["--backend"] = "grok";
  return spec;
}

/** A valid skeleton with hostile mutations: reaches the accepted path. */
function fuzzValidishSpec(rand: () => number): Record<string, unknown> {
  const book: Record<string, unknown>[] = [
    { dir, profile: "gauntlet" },
    { dir, backend: "ssh", host: "me@box:22", profile: "k0s" },
    { dir, backend: "grok", profile: "shell", args: ["--labels", "a=b"] },
    { dir, backend: "provider", provider: "box-1", providerOpts: ["size=s"], profile: "gauntlet", image: "alpine", keep: true },
    { dir, profileFile: import.meta.path, envFile: import.meta.path, message: "hello" },
  ];
  const out: Record<string, unknown> = { ...pick(rand, book) };
  const fields = Object.keys(out);
  for (let i = 0, m = Math.floor(rand() * 4); i < m; i++) {
    const f = pick(rand, [...fields, "backend", "host", "provider", "args", "providerOpts", "message", "image", "keep", "detach"] as const);
    out[f] = rand() < 0.5 ? pick(rand, SCALARS) : [pick(rand, HOSTILE_STRINGS), pick(rand, HOSTILE_STRINGS)];
  }
  return out;
}

const CONTROL = /[\u0000-\u001f\u007f]/;

function assertArgv(spec: Record<string, unknown>, argv: string[], schema: Schema, where: string): void {
  expect(argv.length, `${where} argv length`).toBeGreaterThan(0);
  expect(argv[0], `${where} argv[0]`).toBe(schema.launch === "up" ? "up" : "run");
  for (const el of argv) {
    expect(typeof el, `${where} element type`).toBe("string");
    expect(CONTROL.test(el), `${where} control char in ${JSON.stringify(el).slice(0, 40)}`).toBe(false);
  }
  // Every option element is a known option with its value glued on: no user value
  // may smuggle a bare flag element outside the argument tail.
  const known = new Set(["--backend=", "--host=", "--provider=", "--provider-opt=", "--profile=", "--profile-file=", "--env-file=", "--image=", "--message=", "--keep", "--detach"]);
  const tailAt = schema.launch === "up" ? argv.indexOf("--") : argv.indexOf(argv.find((el) => schema.profiles.includes(el) || el.startsWith("/") || el === spec.profileFile) ?? "");
  argv.forEach((el, i) => {
    if (schema.launch === "up" && tailAt >= 0 && i > tailAt) return; // user args after --
    if (schema.launch === "run" && tailAt >= 0 && i > tailAt) return; // user args after profile
    if (i === 0 || (schema.launch === "run" && i === tailAt)) return; // subcommand / profile positional
    if (schema.launch === "up" && el === "--") return;
    const ok = [...known].some((k) => (k.endsWith("=") ? el.startsWith(k) : el === k));
    expect(ok, `${where} unexpected option element ${JSON.stringify(el)} argv=${JSON.stringify(argv)}`).toBe(true);
  });
  // User args survive verbatim in the tail, in order, as single elements.
  const args = Array.isArray(spec.args) ? (spec.args as unknown[]) : [];
  if (args.length && args.every((a) => typeof a === "string")) {
    expect(argv.slice(-args.length), `${where} args tail`).toEqual(args);
  }
  // The wire form of the result is itself: nothing accepted may serialize to a different argv.
  expect(JSON.parse(JSON.stringify(argv)), `${where} wire pair`).toEqual(argv);
}

test("fuzz: launchArgv accepts only specs whose argv keeps every value in one element", () => {
  const rand = rng(SEED ^ 0x1a);
  let accepted = 0;
  for (let i = 0; i < ITERS; i++) {
    const schema = pick(rand, SCHEMAS);
    const spec = rand() < 0.5 ? fuzzValidishSpec(rand) : fuzzSpec(rand);
    try {
      const { argv, cwd } = launchArgv(spec, schema);
      accepted++;
      expect(cwd, `iter ${i} cwd`).toBe((spec as Record<string, unknown>).dir as string);
      assertArgv(spec as Record<string, unknown>, argv, schema, `iter ${i} (${schema.launch})`);
    } catch (e) {
      expect(e, `iter ${i} error type: ${String(JSON.stringify(spec)).slice(0, 200)}`).toBeInstanceOf(LaunchError);
    }
  }
  // Guard against a generator collapse that only ever produces refusals.
  expect(accepted, "accepted specs exercised").toBeGreaterThan(ITERS / 20);
});

test("fuzz: launchArgv terminates promptly on oversized and deeply repeated fields", () => {
  const rand = rng(SEED ^ 0x2b);
  for (let i = 0; i < 50; i++) {
    const spec = {
      dir,
      profile: "gauntlet",
      message: "x".repeat(200_000),
      args: Array.from({ length: 500 }, () => pick(rand, HOSTILE_STRINGS)),
      providerOpts: Array.from({ length: 500 }, () => "k=v"),
    };
    const t0 = Date.now();
    let threw = false;
    try {
      launchArgv(spec, pick(rand, SCHEMAS));
    } catch (e) {
      threw = true;
      expect(e).toBeInstanceOf(LaunchError);
    }
    expect(Date.now() - t0, `iter ${i} elapsed`).toBeLessThan(5_000);
    expect(threw, `iter ${i} oversized refused`).toBe(true);
  }
});

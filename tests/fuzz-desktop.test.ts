import { defined } from "../defined.ts";
/**
 * Seeded structure-aware fuzzing for the view-only RFB filter (`src/desktop.ts`).
 *
 * Prevent thumbnail clients from injecting keys, pointer, clipboard or control messages into
 * VNC. WebSocket chunks can split anywhere. Server framing must match whole input, forward
 * only complete display messages and never expose payload bytes as message boundaries. Set
 * FUZZ_SEED / FUZZ_ITERS to replay or extend. Failures print seed and input hex.
 */
import { expect, test } from "bun:test";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";
import { viewOnlyFilter, viewOnlyMessageLen } from "../src/desktop.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(600);
/** Mirrors VIEW_ONLY_MAX_MESSAGE_BYTES in src/desktop.ts (not exported). */
const MAX_MESSAGE_BYTES = 8 + 255 * 16 + 8;
/** The display messages a view-only socket may forward (src/desktop.ts). */
const ALLOWED = new Set([0, 2, 3, 248, 150, 251]);

/** One RFB client message (often truncated or byte-mutated), as the wire would carry it. */
function fuzzMessage(rand: () => number): number[] {
  const type = pick(rand, [0, 2, 3, 4, 5, 6, 248, 250, 251, 150, 255, 1, 7, 99, 200] as const);
  const rnd = () => Math.floor(rand() * 256);
  let m: number[];
  switch (type) {
    case 0:
      m = [0, ...Array.from({ length: 19 }, rnd)];
      break;
    case 3:
      m = [3, ...Array.from({ length: 9 }, rnd)];
      break;
    case 4:
      m = [4, 1, 0, 0, 0, 0, 0, 0x61];
      break;
    case 5:
      m = rand() < 0.5 ? [5, 0x81, 0, 1, 0, 1, 0] : [5, 1, 0, 5, 0, 5];
      break;
    case 2: {
      const n = pick(rand, [0, 1, 2, 5, 0xffff] as const);
      m = [2, 0, n >> 8, n & 255, ...Array.from({ length: Math.min(n * 4, 20) }, rnd)];
      break;
    }
    case 6: {
      // Signed length: negative values name the extended-clipboard form.
      const len = pick(rand, [0, 2, 5, -1, -2, 0x7fffffff, -2147483648, 100, 5000] as const);
      const u = len >>> 0;
      m = [6, 0, 0, 0, (u >>> 24) & 255, (u >>> 16) & 255, (u >>> 8) & 255, u & 255];
      for (let i = 0; i < Math.min(len < 0 ? -len : len, 20); i++) m.push(65 + i);
      break;
    }
    case 248: {
      const n = Math.floor(rand() * 10);
      m = [248, 0, 0, 0, 0, 0, 0, 2, n, ...Array.from({ length: n }, () => 65)];
      break;
    }
    case 251: {
      const n = pick(rand, [0, 1, 2, 255] as const);
      m = [251, 0, 0, 100, 0, 100, n, 0, ...Array.from({ length: Math.min(n * 16, 40) }, () => 7)];
      break;
    }
    case 150:
      m = [150, ...Array.from({ length: 9 }, rnd)];
      break;
    case 255:
      m = [255, ...Array.from({ length: 11 }, rnd)];
      break;
    case 250:
      m = [250, 0, 0, 1];
      break;
    default:
      m = [type, ...Array.from({ length: Math.floor(rand() * 20) }, rnd)];
      break;
  }
  if (rand() < 0.3 && m.length) m[Math.floor(rand() * m.length)] = rnd();
  return m;
}

function fuzzStream(rand: () => number): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0, n = Math.floor(rand() * 6); i < n; i++) bytes.push(...fuzzMessage(rand));
  if (rand() < 0.3) bytes.push(...Array.from({ length: Math.floor(rand() * 50) }, () => Math.floor(rand() * 256)));
  return Uint8Array.from(bytes);
}

/** Feeds `data` through the filter in random chunkings; the final carry is returned too. */
function runChunked(data: Uint8Array, rand: () => number): { fwd: Uint8Array; carry: Uint8Array } {
  let carry: Uint8Array = new Uint8Array(0);
  const parts: Uint8Array[] = [];
  for (let off = 0; off < data.length;) {
    const size = 1 + Math.floor(rand() * Math.max(1, data.length));
    const r = viewOnlyFilter(data.subarray(off, off + size), carry);
    expect(r.carry.length, "carry bounded").toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    parts.push(r.fwd);
    carry = r.carry;
    off += size;
  }
  const fwd = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    fwd.set(p, at);
    at += p.length;
  }
  return { fwd, carry };
}

/** Parses forwarded bytes as the VNC server would: every message framed, every type allowed. */
function assertForwardIsDisplayOnly(fwd: Uint8Array, where: string): void {
  let off = 0;
  while (off < fwd.length) {
    const type = defined(fwd[off]);
    const len = viewOnlyMessageLen(fwd.subarray(off), type);
    expect(len, `${where} forwarded message at ${off} frames (type ${type})`).toBeGreaterThan(0);
    expect(ALLOWED.has(type), `${where} forwarded type ${type} is display-only`).toBe(true);
    off += len;
  }
  expect(off, `${where} forwarded bytes end on a message boundary`).toBe(fwd.length);
}

test("fuzz: view-only filter frames identically whole or chunked and forwards only whole display messages", () => {
  const rand = rng(SEED);
  for (let i = 0; i < ITERS; i++) {
    const data = fuzzStream(rand);
    const where = `iter ${i} seed ${SEED} data ${Buffer.from(data).toString("hex")}`;
    try {
      const whole = viewOnlyFilter(data, new Uint8Array(0));
      expect(whole.carry.length, `${where} carry bounded`).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
      const chunked = runChunked(data, rand);
      // Pair assertion across the chunking boundary: reassembly must not change framing,
      // forward payload bytes, or turn held payload into a new message at the server.
      expect([...chunked.fwd], `${where} chunked forwards what whole forwards`).toEqual([...whole.fwd]);
      expect([...chunked.carry], `${where} chunked holds what whole holds`).toEqual([...whole.carry]);
      assertForwardIsDisplayOnly(whole.fwd, where);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("expect")) throw e;
      throw new Error(`${where} threw: ${e instanceof Error ? e.stack ?? e.message : String(e)}`, { cause: e });
    }
  }
});

test("fuzz: a handshake passes once at any chunking and leaves the filtering behind it unchanged", () => {
  const rand = rng(SEED ^ 0x4fb);
  const greet = (v: string, ...rest: number[]) => Uint8Array.from([...new TextEncoder().encode(v), ...rest]);
  const greetings = [greet("RFB 003.003\n", 1), greet("RFB 003.007\n", 1, 0), greet("RFB 003.008\n", 1, 1)] as const;
  for (let i = 0; i < ITERS; i++) {
    const opening = pick(rand, greetings);
    const data = fuzzStream(rand);
    if (data[0] === 0x52) continue; // alone, this stream would open a handshake of its own
    const where = `iter ${i} seed ${SEED} data ${Buffer.from(data).toString("hex")}`;
    const alone = viewOnlyFilter(data, new Uint8Array(0));
    const joined = runChunked(Uint8Array.from([...opening, ...data]), rand);
    expect([...joined.fwd], `${where} forwards the handshake, then the filtered stream`).toEqual([...opening, ...alone.fwd]);
    expect([...joined.carry], `${where} holds what the stream alone holds`).toEqual([...alone.carry]);
  }
});

test("fuzz: viewOnlyMessageLen is 0 until the whole message is present, at every prefix", () => {
  const rand = rng(SEED ^ 0xd35);
  for (let i = 0; i < ITERS; i++) {
    const m = Uint8Array.from(fuzzMessage(rand));
    const type = defined(m[0]);
    const full = viewOnlyMessageLen(m, type);
    // Every proper prefix must ask for more bytes (never a shorter framing that
    // would let the tail bytes be read as the next message type by the server).
    for (let n = 0; n < m.length; n++) {
      if (full > 0 && n < full) expect(viewOnlyMessageLen(m.subarray(0, n), type), `iter ${i} prefix ${n} type ${type}`).toBe(0);
    }
    if (full > 0) {
      expect(viewOnlyMessageLen(m, type), `iter ${i} full type ${type}`).toBeLessThanOrEqual(m.length);
      expect(full, `iter ${i} full type ${type}`).toBeGreaterThan(0);
    }
  }
});

test("fuzz: view-only filter terminates promptly and holds at most the cap on hostile heads", () => {
  const rand = rng(SEED ^ 0xf17);
  for (let i = 0; i < 50; i++) {
    const head = Uint8Array.from([
      6, 0, 0, 0, 0x7f, 0xff, 0xff, 0xff, // ClientCutText claiming ~2 GB
      ...Array.from({ length: 200 }, () => Math.floor(rand() * 256)),
    ]);
    const t0 = Date.now();
    let carry = viewOnlyFilter(head, new Uint8Array(0)).carry;
    for (let j = 0; j < 200; j++) carry = viewOnlyFilter(Uint8Array.from([pick(rand, [0, 3, 4, 65] as const)]), carry).carry;
    expect(Date.now() - t0, `iter ${i} elapsed`).toBeLessThan(5_000);
    expect(carry.length, `iter ${i} held`).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
  }
});

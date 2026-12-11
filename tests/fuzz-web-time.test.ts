/**
 * Seeded differential fuzzing for the browser time twin (`web/time.ts`).
 *
 * `src/time.ts` `parseInstantMs` is fuzzed in fuzz-remote-parsers.test.ts;
 * the browser copy must agree with it on every stamp (the journal ages on
 * whichever side parses it, so a divergence is a wrong age, not a crash).
 * `ServerClock` is the unanchored half of that copy: it anchors remote ages
 * to a reply's HTTP `Date` header plus monotonic elapsed, and its inputs
 * (header value, monotonic readings, wall readings) are the hostile ones —
 * a skewed or stepped browser clock must never move an age backwards or
 * poison it with a non-finite sum. The overflow edge is pinned: anchoring
 * near 1e308 must fall back, never yield `Infinity`, and a finite sum past
 * the last instant a `Date` can hold (±8.64e15 ms) falls back the same way.
 * Set FUZZ_SEED /
 * FUZZ_ITERS to replay or extend; a failing iteration prints its seed.
 */
import { expect, test } from "bun:test";
import { fuzzEnv, pick, rng } from "./fixtures/fuzz-harness.ts";
import { parseInstantMs as serverInstantMs } from "../src/time.ts";
import { parseInstantMs as webInstantMs, ServerClock } from "../web/time.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzEnv("FUZZ_ITERS", 600);

const YEARS = ["2026", "2024", "0001", "9999", "1900", "2099", "0000", "abcd", "202", "20266"] as const;
const MONTHS = ["01", "02", "12", "13", "00", "1", ""] as const;
const DAYS = ["01", "29", "30", "31", "32", "00", ""] as const;
const SEPS = ["T", "t", " ", ""] as const;
const HOURS = ["00", "13", "24", "25", "99", "0"] as const;
const MINS = ["00", "59", "60", "99"] as const;
const SECS = ["00", "59", "60", "99", "5"] as const;
const FRACS = ["", ".1", ".123", ".123456", ".999999999999", ".", ".abc"] as const;
const ZONES = ["Z", "z", "+01:00", "+0100", "-05:00", "+24:00", "+01:60", "+99:99", "+23:59", "-23:59", ""] as const;

function fuzzStamp(rand: () => number): string | unknown {
  if (rand() < 0.08) return pick(rand, [42, null, {}, [], true] as unknown[]);
  const parts = pick(rand, YEARS) + "-" + pick(rand, MONTHS) + "-" + pick(rand, DAYS) + pick(rand, SEPS) + pick(rand, HOURS) + ":" + pick(rand, MINS) + ":" + pick(rand, SECS) + pick(rand, FRACS) + pick(rand, ZONES);
  const r = rand();
  if (r < 0.1) return " " + parts + " ";
  if (r < 0.15) return parts + "X";
  return parts;
}

test("fuzz: browser parseInstantMs agrees with the server twin on every generated stamp", () => {
  const rand = rng(SEED);
  for (let i = 0; i < ITERS; i++) {
    const stamp = fuzzStamp(rand);
    const where = `iter ${i} seed ${SEED} stamp ${JSON.stringify(stamp)}`;
    const web = webInstantMs(stamp);
    const server = serverInstantMs(stamp);
    expect(web, `${where} twins agree`).toBe(server);
    if (web !== null) expect(Number.isFinite(web), `${where} finite`).toBe(true);
  }
});

// ServerClock fuzz

const CLOCK_VALUES = [0, 1, -1, 5_000, 1e12, -1e12, 1e308, -1e308, Number.MAX_SAFE_INTEGER, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY] as const;

test("fuzz: ServerClock never yields non-finite when anchored, and a valid anchor re-anchors exactly", () => {
  const rand = rng(SEED ^ 0x51c1);
  for (let i = 0; i < ITERS; i++) {
    const clock = new ServerClock();
    const where = `iter ${i} seed ${SEED}`;
    // Random observe inputs: only a finite header at a finite mono reading anchors.
    const header = rand() < 0.3 ? pick(rand, CLOCK_VALUES) : Math.floor(rand() * 2e12) * (rand() < 0.5 ? 1 : -1);
    const anchorMono = rand() < 0.3 ? pick(rand, CLOCK_VALUES) : rand() * 1e6;
    clock.observe(header, anchorMono);
    const anchored = Number.isFinite(header) && Number.isFinite(anchorMono);
    // now() over random readings: an anchored finite sum, else the wall
    // fallback verbatim (which a hostile wall reading may make non-finite —
    // the caller's Date.now()/performance.now() never supply one, and the
    // clock must not launder it). Overflow of anchor+elapsed falls back too.
    for (let j = 0; j < 4; j++) {
      const wall = rand() < 0.3 ? pick(rand, CLOCK_VALUES) : Math.floor(rand() * 2e12);
      const mono = rand() < 0.3 ? pick(rand, CLOCK_VALUES) : anchorMono + rand() * 1e6;
      const v = clock.now(wall, mono);
      expect(typeof v, `${where} now type`).toBe("number");
      const elapsed = mono - anchorMono;
      const sum = anchored && Number.isFinite(mono) && Number.isFinite(elapsed) && elapsed >= 0 ? header + elapsed : Number.NaN;
      if (Number.isFinite(sum) && Math.abs(sum) <= 8640000000000000) {
        expect(v, `${where} anchored elapsed (wall ${wall} mono ${mono} header ${header} anchorMono ${anchorMono})`).toBe(sum);
      } else {
        expect(v, `${where} fallback is the wall reading (wall ${wall} mono ${mono} header ${header} anchorMono ${anchorMono})`).toBe(wall);
      }
    }
    // A null/non-finite observe must not move an existing anchor.
    clock.observe(pick(rand, [null, Number.NaN, Number.POSITIVE_INFINITY] as const), rand() * 1e6);
    expect(clock.now(0, anchorMono), `${where} anchor survives a null observe`).toBe(anchored && Math.abs(header) <= 8640000000000000 ? header : 0);
  }
});

test("fuzz: ServerClock stays monotonic under a stepped or rewritten browser wall clock", () => {
  const rand = rng(SEED ^ 0x51c2);
  for (let i = 0; i < ITERS; i++) {
    const clock = new ServerClock();
    const header = Math.floor(rand() * 2e12);
    const mono0 = rand() * 1e6;
    clock.observe(header, mono0);
    let prev = -Infinity;
    let mono = mono0;
    for (let j = 0; j < 6; j++) {
      mono += rand() * 2e6; // a monotonic source never steps back
      const wall = pick(rand, CLOCK_VALUES); // wall steps arbitrarily, incl. non-finite
      const v = clock.now(wall, mono);
      expect(Number.isFinite(v), `iter ${i} finite`).toBe(true);
      expect(v, `iter ${i} anchored, wall-independent`).toBe(header + (mono - mono0));
      expect(v, `iter ${i} non-decreasing`).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
  }
});

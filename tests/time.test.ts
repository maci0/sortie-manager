import { defined } from "../defined.ts";
import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { parseInstantMs } from "../instant.ts";
import { dateOf, when, whenShort } from "../web/time.ts";
import { parseJournal, RATE_WINDOW_S, type RunStats } from "../src/gauntlet.ts";

test("parseInstantMs accepts zone-bearing stamps at their instant", () => {
  expect(parseInstantMs("2026-12-11T13:39:00Z")).toBe(Date.parse("2026-12-11T13:39:00Z"));
  expect(parseInstantMs("2026-12-11T13:39:00.123456Z")).toBe(Date.parse("2026-12-11T13:39:00.123Z"));
  expect(parseInstantMs("2026-12-11T14:39:00+01:00")).toBe(Date.parse("2026-12-11T13:39:00Z"));
  expect(parseInstantMs("2026-12-11T13:39:00+0100")).toBe(Date.parse("2026-12-11T12:39:00Z"));
  // 01:30 on the US fall-back day exists twice; with an offset it is one instant.
  expect(parseInstantMs("2026-11-01T01:30:00-04:00")).toBe(Date.parse("2026-11-01T05:30:00Z"));
  expect(parseInstantMs("2026-11-01T01:30:00-05:00")).toBe(Date.parse("2026-11-01T06:30:00Z"));
  // Leap day is a real date in a leap year.
  expect(parseInstantMs("2024-02-29T00:00:00Z")).toBe(Date.parse("2024-02-29T00:00:00Z"));
  // Forms ECMAScript leaves implementation-defined for Date.parse (space separator,
  // lowercase t/z, >3 fraction digits) must still parse: the server (Bun) and the
  // browser may disagree, so the instant is computed from the fields instead.
  expect(parseInstantMs("2026-12-11 13:39:00Z")).toBe(Date.parse("2026-12-11T13:39:00Z"));
  expect(parseInstantMs("2026-12-11t13:39:00z")).toBe(Date.parse("2026-12-11T13:39:00Z"));
  expect(parseInstantMs("2026-12-11T13:39:00.123456789Z")).toBe(Date.parse("2026-12-11T13:39:00.123Z"));
  expect(parseInstantMs("2026-12-11T13:39:00.1Z")).toBe(Date.parse("2026-12-11T13:39:00.100Z"));
  // Years 0-99 are themselves, not 1900+y.
  expect(parseInstantMs("0001-01-01T00:00:00Z")).toBe(Date.parse("0001-01-01T00:00:00Z"));
  expect(parseInstantMs("0099-06-15T12:00:00Z")).toBe(Date.parse("0099-06-15T12:00:00Z"));
});

test("parseInstantMs rejects stamps that name no instant in any zone", () => {
  // Naive: Date.parse would read these in the host/browser zone, so the answer would move with TZ.
  for (const s of ["2026-12-11T13:39:00", "2026-12-11", "2026-11-01T01:30:00", "not-a-date", ""]) {
    expect(parseInstantMs(s), s).toBeNull();
  }
  // Date.parse rolls these over (Feb 29 in a non-leap year becomes Mar 1); they must not become instants.
  for (const s of ["2026-02-29T00:00:00Z", "2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z", "2026-12-11T25:00:00Z", "2026-12-11T13:39:00+24:00", "2026-12-11T13:39:00+01:60"]) {
    expect(parseInstantMs(s), s).toBeNull();
  }
  for (const v of [42, null, undefined, {}, []] as unknown[]) expect(parseInstantMs(v)).toBeNull();
});

const NOW = Date.parse("2026-12-11T13:40:00Z") / 1000;
const ev = (o: Record<string, unknown>) => JSON.stringify({ dir: "/workspace", loop: 1, ...o });
const journal = (lines: string[]) => parseJournal(`@@now\n${NOW}\n@@journal\n${lines.join("\n")}\n@@end\n`) as RunStats;
const end = (ts: string, tokens: number) => ev({ ev: "review_end", ts, review: "r", agent: "a", attempt: 1, status: "ok", tokens });

test("journal rate window counts only aware stamps in the past window", () => {
  const at = (s: number) => new Date((NOW - s) * 1000).toISOString();
  // Inside the window, at its edge, and one second beyond it.
  expect(journal([end(at(60), 600)]).tokPerS).toBeCloseTo(600 / RATE_WINDOW_S);
  expect(journal([end(at(RATE_WINDOW_S), 600)]).tokPerS).toBeCloseTo(600 / RATE_WINDOW_S);
  expect(journal([end(at(RATE_WINDOW_S + 1), 600)]).tokPerS).toBe(0);
  // A naive stamp is in no zone: excluded here whatever zone this process runs in.
  expect(journal([end("2026-12-11T13:39:00", 600)]).tokPerS).toBe(0);
  // A stamp ahead of remote now (machine clock skewed, or a fall-back reading) is not recent.
  const future = new Date((NOW + 3600) * 1000).toISOString();
  expect(journal([end(future, 600)]).tokPerS).toBe(0);
  // An offset stamp naming the same instant counts.
  expect(journal([end("2026-12-11T14:39:00+01:00", 600)]).tokPerS).toBeCloseTo(600 / RATE_WINDOW_S);
});

test("journal started keeps only stamps that name an instant", () => {
  const start = (ts: unknown) => journal([ev({ ev: "run_start", ts })]).started;
  expect(start("2026-12-11T12:40:00Z")).toBe("2026-12-11T12:40:00Z");
  expect(start("2026-12-11T12:40:00")).toBeNull();
  expect(start("2026-02-29T12:40:00Z")).toBeNull();
  expect(start(42)).toBeNull();
});

test("fleet order by instant, not by string (offsets and fractional seconds differ)", () => {
  const a = "2026-12-11T11:00:00Z";
  const b = "2026-12-11T12:21:15.500Z";
  const c = "2026-12-11T12:21:15+02:00"; // 10:21:15Z, the earliest instant
  const byInstant = [b, a, c].sort((x, y) => (parseInstantMs(x) ?? Infinity) - (parseInstantMs(y) ?? Infinity));
  expect(byInstant).toEqual([c, a, b]);
  expect(defined(parseInstantMs(b))).toBeGreaterThan(defined(parseInstantMs("2026-12-11T12:21:15Z")));
  expect(defined(parseInstantMs(c))).toBeLessThan(defined(parseInstantMs("2026-12-11T12:21:15Z")));
  expect(b.localeCompare("2026-12-11T12:21:15Z")).toBeLessThan(0);
});

import { parseInstantMs as parseWebInstantMs, parseHttpDateMs, ServerClock } from "../web/time.ts";

test("browser time twin computes instants from fields, not Date.parse", () => {
  // Forms Date.parse leaves implementation-defined (space, lowercase, +0100, >3 frac digits) and years 0-99 must agree with the server twin.
  for (const s of ["2026-12-11T13:39:00Z", "2026-12-11 13:39:00Z", "2026-12-11t13:39:00z", "2026-12-11T13:39:00+0100", "2026-12-11T13:39:00.123456789Z", "0001-01-01T00:00:00Z", "0099-06-15T12:00:00Z", "2026-12-11T14:39:00+01:00"]) {
    expect(parseWebInstantMs(s), s).toBe(parseInstantMs(s));
  }
  for (const s of ["2026-02-29T00:00:00Z", "2026-12-11T25:00:00Z", "2026-12-11T13:39:00", "2026-12-11T13:39:00+24:00"]) {
    expect(parseWebInstantMs(s), s).toBeNull();
  }
});

test("parseHttpDateMs reads only GMT HTTP-date forms, as UTC in any browser zone", () => {
  const at = Date.parse("2026-12-11T13:40:00Z");
  expect(parseHttpDateMs("Fri, 11 Dec 2026 13:40:00 GMT")).toBe(at); // IMF-fixdate (what Bun emits)
  expect(parseHttpDateMs("Friday, 11-Dec-26 13:40:00 GMT")).toBe(at); // RFC 850
  expect(parseHttpDateMs("Fri Dec 11 13:40:00 2026")).toBe(at); // asctime
  expect(parseHttpDateMs("Thu, 01 Jan 1970 00:00:00 GMT")).toBe(0); // epoch 0 anchors; no falsy drop
  expect(parseHttpDateMs("Sat, 29 Feb 2024 00:00:00 GMT")).toBe(Date.parse("2024-02-29T00:00:00Z"));
  // Zone-less / ISO spellings `Date.parse` would read in the browser zone (off by its offset,
  // ambiguous on a fall-back): never an anchor. Rollovers and garbage name no instant either.
  for (const s of ["Fri, 11 Dec 2026 13:40:00", "2026-12-11T13:40:00Z", "Fri, 30 Feb 2026 13:40:00 GMT", "Mon, 29 Feb 2026 00:00:00 GMT", "Fri, 11 Dec 2026 24:00:00 GMT", "garbage", ""]) {
    expect(parseHttpDateMs(s), s).toBeNull();
  }
  expect(parseHttpDateMs(null)).toBeNull();
});

test("ServerClock ages remote stamps by the server clock, not the skewed browser wall clock", () => {
  const clock = new ServerClock();
  const wall = Date.parse("2026-12-11T10:40:00Z"); // browser clock 3 h behind the server
  const header = Date.parse("2026-12-11T13:40:00Z"); // HTTP Date (whole seconds) at monotonic 5_000
  // Unanchored: the wall clock, as before.
  expect(clock.now(wall, 5_000)).toBe(wall);
  clock.observe(null, 5_000); // a reply without a Date header must not anchor
  expect(clock.now(wall, 6_000)).toBe(wall);
  clock.observe(header, 5_000);
  // The browser wall clock's 3 h skew is invisible; only monotonic elapsed advances the age.
  expect(clock.now(wall, 5_000)).toBe(header);
  expect(clock.now(wall - 3_600_000, 65_000)).toBe(header + 60_000); // browser clock stepped back 1 h: age still advances 60 s
  // A monotonic reading before the anchor (or non-finite input) falls back rather than aging backwards.
  expect(clock.now(wall, 4_000)).toBe(wall);
  expect(clock.now(wall, Number.NaN)).toBe(wall);
  clock.observe(null, 9_000);
  expect(clock.now(wall, 70_000)).toBe(header + 65_000);
});

test("dateOf names only instants a Date can hold, so a broken clock reading degrades instead of throwing", () => {
  // `new Date(NaN).toISOString()` throws RangeError; a stepped/skewed clock must not crash a render.
  expect(dateOf(Number.NaN)).toBeNull();
  expect(dateOf(Number.POSITIVE_INFINITY)).toBeNull();
  expect(dateOf(8640000000000001)).toBeNull();
  expect(dateOf(0)?.toISOString()).toBe("1970-01-01T00:00:00.000Z");
  expect(dateOf(8640000000000000)).not.toBeNull();
});

test("the page names a time by its hour today, by its date too on another day, and by its zone only where the clock was moved", () => {
  const zone = process.env.TZ;
  // As the reader's own locale writes it, whatever that is where the test runs.
  const as = (at: Date, options: Intl.DateTimeFormatOptions) => at.toLocaleString([], { hour: "numeric", minute: "2-digit", ...options });
  try {
    process.env.TZ = "America/New_York";
    const now = Date.parse("2026-11-01T20:30:00Z"); // 3:30 PM, on the day the clocks went back
    const at = (iso: string) => new Date(iso);
    const told = (iso: string, seconds = false) => when(Date.parse(iso), now, seconds);
    expect(told("2026-11-01T17:05:09Z")).toBe(as(at("2026-11-01T17:05:09Z"), {}));
    expect(told("2026-11-01T17:05:09Z", true)).toBe(as(at("2026-11-01T17:05:09Z"), { second: "2-digit" }));
    expect(told("2026-11-02T17:05:00Z")).toBe(as(at("2026-11-02T17:05:00Z"), { month: "short", day: "numeric" }));
    expect(told("2025-11-20T17:05:00Z")).toBe(as(at("2025-11-20T17:05:00Z"), { month: "short", day: "numeric", year: "numeric" }));
    // 1:30 came twice that night. Only the first is an hour off the clock on the wall now.
    const [first, second] = [told("2026-11-01T05:30:00Z"), told("2026-11-01T06:30:00Z")];
    expect(first).toBe(as(at("2026-11-01T05:30:00Z"), { timeZoneName: "short" }));
    expect(second).toBe(as(at("2026-11-01T06:30:00Z"), {}));
    expect(first).not.toBe(second);
    expect(whenShort(Date.parse("2026-11-01T17:05:09Z"), now)).toBe(told("2026-11-01T17:05:09Z"));
    expect(whenShort(Date.parse("2026-10-31T17:05:09Z"), now)).toBe(at("2026-10-31T17:05:09Z").toLocaleDateString([], { month: "short", day: "numeric" }));
    expect(whenShort(Date.parse("2025-10-31T17:05:09Z"), now)).toBe(at("2025-10-31T17:05:09Z").toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" }));
    expect(whenShort(Number.NaN, now)).toBe("n/a");
    expect(when(Number.NaN, now)).toBe("n/a");
    expect(when(now, Number.NaN)).toBe("n/a");
  } finally {
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  }
});

test("every time the page shows as words goes through that one rule", () => {
  for (const file of new Bun.Glob("**/*.ts").scanSync("web")) {
    const source = readFileSync(`web/${file}`, "utf8");
    // The marks of an axis give the date at midnight and the hour elsewhere.
    if (file !== "time.ts" && file !== "instrument.ts") expect([file, [...source.matchAll(/\.toLocale(Time|Date)?String\([^)]*/g)].map((m) => m[0]).filter((call) => /hour|minute|dateStyle|timeStyle|toLocale(Time|Date)/.test(call))]).toEqual([file, []]);
  }
});

test("ServerClock falls back to the wall reading when anchor plus elapsed overflows", () => {
  // A hostile header near the double limit: anchor+elapsed is Infinity, which
  // names no instant, so the reading falls back like every other unusable one.
  const clock = new ServerClock();
  clock.observe(1e308, 0);
  expect(clock.now(42, 1e308)).toBe(42);
  // Finite but past the last instant a Date can hold is no instant either:
  // `new Date(it).toISOString()` throws RangeError there, so the reading falls
  // back instead of handing callers an Invalid Date.
  expect(clock.now(42, 1)).toBe(42);
  const edge = new ServerClock();
  edge.observe(8640000000000000 - 1000, 0);
  expect(edge.now(42, 500)).toBe(8640000000000000 - 500);
  expect(edge.now(42, 5000)).toBe(42);
});

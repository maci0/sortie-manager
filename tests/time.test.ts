import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { parseInstantMs } from "../instant.ts";
import { compareCreated } from "../web/dashboard.ts";
import { dateOf, parseHttpDateMs, parseInstantMs as parseWebInstantMs, ServerClock, when, whenShort } from "../web/time.ts";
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
  // ECMAScript leaves these forms to the engine (a space, a small t or z, more than 3 digits of a second), and Bun
  // and the browser may differ. So the instant is worked out from the fields, not by Date.parse.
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

test("the fleet is in the order of the instants, not of the strings", () => {
  const first = "2026-12-11T12:21:15+02:00"; // 10:21:15Z
  const second = "2026-12-11T11:00:00Z";
  const third = "2026-12-11T12:21:15Z";
  const last = "2026-12-11T12:21:15.500Z";
  expect([last, third, second, first].sort(compareCreated)).toEqual([first, second, third, last]);
});

test("the page and the server read a time stamp with the same function", () => {
  expect(parseWebInstantMs).toBe(parseInstantMs);
});

test("parseHttpDateMs reads the three forms of an HTTP date, all in GMT, and nothing else", () => {
  const at = Date.parse("2026-12-11T13:40:00Z");
  expect(parseHttpDateMs("Fri, 11 Dec 2026 13:40:00 GMT")).toBe(at); // IMF-fixdate (what Bun emits)
  expect(parseHttpDateMs("Friday, 11-Dec-26 13:40:00 GMT")).toBe(at); // RFC 850
  expect(parseHttpDateMs("Fri Dec 11 13:40:00 2026")).toBe(at); // asctime
  expect(parseHttpDateMs("Thu, 01 Jan 1970 00:00:00 GMT")).toBe(0); // zero is an instant
  expect(parseHttpDateMs("Sat, 29 Feb 2024 00:00:00 GMT")).toBe(Date.parse("2024-02-29T00:00:00Z"));
  // `Date.parse` reads a time without a zone in that of the browser. Days and hours that do not exist are no instant.
  for (const s of ["Fri, 11 Dec 2026 13:40:00", "2026-12-11T13:40:00Z", "Fri, 30 Feb 2026 13:40:00 GMT", "Mon, 29 Feb 2026 00:00:00 GMT", "Fri, 11 Dec 2026 24:00:00 GMT", "garbage", ""]) {
    expect(parseHttpDateMs(s), s).toBeNull();
  }
  expect(parseHttpDateMs(null)).toBeNull();
});

test("ServerClock tells the time of the server, whatever the clock of the browser says", () => {
  const clock = new ServerClock();
  const wall = Date.parse("2026-12-11T10:40:00Z"); // browser clock 3 h behind the server
  const header = Date.parse("2026-12-11T13:40:00Z"); // HTTP Date (whole seconds) at monotonic 5_000
  // Until the server has told its time, the clock of the browser stands.
  expect(clock.now(wall, 5_000)).toBe(wall);
  clock.observe(null, 5_000); // a reply without a Date header tells nothing
  expect(clock.now(wall, 6_000)).toBe(wall);
  clock.observe(header, 5_000);
  // From here on only the monotonic clock counts.
  expect(clock.now(wall, 5_000)).toBe(header);
  expect(clock.now(wall - 3_600_000, 65_000)).toBe(header + 60_000); // the clock of the browser went back by an hour
  // A monotonic reading from before the reply, or none, leaves the clock of the browser: no time runs backwards.
  expect(clock.now(wall, 4_000)).toBe(wall);
  expect(clock.now(wall, Number.NaN)).toBe(wall);
  clock.observe(null, 9_000);
  expect(clock.now(wall, 70_000)).toBe(header + 65_000);
});

test("dateOf gives no date for an instant that a Date cannot hold", () => {
  // `new Date(NaN).toISOString()` throws, and a bad clock must not stop the page.
  expect(dateOf(Number.NaN)).toBeNull();
  expect(dateOf(Number.POSITIVE_INFINITY)).toBeNull();
  expect(dateOf(8640000000000001)).toBeNull();
  expect(dateOf(0)?.toISOString()).toBe("1970-01-01T00:00:00.000Z");
  expect(dateOf(8640000000000000)).not.toBeNull();
});

test("a time has its date on another day, and its zone where the clocks were moved in between", () => {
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

test("no other module of the page words a time itself", () => {
  for (const file of new Bun.Glob("**/*.ts").scanSync("web")) {
    const source = readFileSync(`web/${file}`, "utf8");
    // The marks of an axis give the date at midnight and the hour elsewhere.
    if (file !== "time.ts" && file !== "instrument.ts") expect([file, [...source.matchAll(/\.toLocale(Time|Date)?String\([^)]*/g)].map((m) => m[0]).filter((call) => /hour|minute|dateStyle|timeStyle|toLocale(Time|Date)/.test(call))]).toEqual([file, []]);
  }
});

test("ServerClock falls back to the clock of the browser where the time of the server is no instant", () => {
  // The header plus the time since is Infinity.
  const clock = new ServerClock();
  clock.observe(1e308, 0);
  expect(clock.now(42, 1e308)).toBe(42);
  // Finite, but past the last instant that a Date can hold: `toISOString()` would throw.
  expect(clock.now(42, 1)).toBe(42);
  const edge = new ServerClock();
  edge.observe(8640000000000000 - 1000, 0);
  expect(edge.now(42, 500)).toBe(8640000000000000 - 500);
  expect(edge.now(42, 5000)).toBe(42);
});

/**
 * Seeded fuzzing for the browser wire parsers/models with no prior fuzz
 * target: the stats-frame measures (`resourceSample`/`sortResources`/
 * `formatRate`, `web/resources.ts` — fed by every `/ws/stats` frame), the
 * byte/count formatters and running mean (`formatBytes`/`formatCount`/
 * `meanStep`, `web/mean.ts` — fed by remote counters), the HTTP `Date`
 * header parser (`parseHttpDateMs`/`dateOf`, `web/time.ts` — fed by every
 * reply header), and the selected-machine telemetry history
 * (`TelemetryHistory`/`readouts`, `web/telemetry.ts` — fed by every
 * telemetry frame). Shapes come from the committed wire fixtures
 * (`tests/resources.test.ts`, `tests/telemetry.test.ts`,
 * `tests/time.test.ts`) — never captured production traffic. Invariants
 * are independent restatements: percents only ever read 0..100 or null
 * (missing is `null`, never a false zero), a formatted number never names
 * `undefined`/`NaN`/`Infinity` or the top-of-unit number the promotion
 * rule exists to avoid, an HTTP-date only ever names the instant that
 * round-trips through its own fields, and history means only ever restate
 * the recorded points. Set FUZZ_SEED / FUZZ_ITERS to replay.
 */
import { expect, test } from "bun:test";
import { formatBytes, formatCount } from "../web/bytes.ts";
import { meanStep } from "../web/mean.ts";
import { formatRate, resourceSample, sortResources, type Measure } from "../web/resources.ts";
import { TelemetryHistory, readouts, type TelemetrySample } from "../web/telemetry.ts";
import { dateOf, parseHttpDateMs } from "../web/time.ts";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";
import { codepoint } from "../codepoint.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(600);

const HUGE = [0, 1, -1, -0, 0.5, 999.4, 999.5, 1023, 1024, 1536, 1e6, 1e9, 1e12,
  1e15, 1e18, 1e21, 1e100, 1e300, 1e308, -1e308, Number.MAX_VALUE, -Number.MAX_VALUE,
  Number.MAX_SAFE_INTEGER, 2 ** 53, NaN, Infinity, -Infinity] as const;

function fuzzNum(rand: () => number): number {
  if (rand() < 0.5) return pick(rand, HUGE);
  const r = rand();
  if (r < 0.35) return Math.floor(rand() * 3000) - 500;
  if (r < 0.65) return (rand() * 2 - 1) * 10 ** Math.floor(rand() * 40);
  return (rand() * 2 - 1) * 1e308;
}

const isPct = (v: number | null): boolean => v === null || (Number.isFinite(v) && v >= 0 && v <= 100);
const isRate = (v: number | null): boolean => v === null || (Number.isFinite(v) && v >= 0);

function modelPercent(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
}
function modelRate(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}
function modelShare(used: unknown, total: unknown): number | null {
  if (typeof used !== "number" || typeof total !== "number") return null;
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return null;
  return modelPercent(100 * (used / total));
}
function modelMeasure(value: unknown): Measure {
  const empty: Measure = { cpu: null, gpu: null, memory: null, disk: null, read: null, write: null, receive: null, send: null };
  if (!value || typeof value !== "object") return empty;
  const m = value as Record<string, unknown>;
  const fs = Array.isArray(m.fs) ? m.fs : undefined;
  const root = fs?.find((f) => (typeof f === "object" && f !== null && (f as { mount?: unknown }).mount === "/")) as { sizeKiB?: unknown; usedKiB?: unknown } | undefined;
  const disk = root !== undefined && typeof root.sizeKiB === "number" && Number.isFinite(root.sizeKiB) && root.sizeKiB > 0 && typeof root.usedKiB === "number" && Number.isFinite(root.usedKiB)
    ? modelPercent(100 * (root.usedKiB / root.sizeKiB)) : null;
  return {
    cpu: modelPercent(m.cpuPct), gpu: modelPercent(m.gpuPct),
    memory: modelShare(m.memUsedKiB, m.memTotalKiB), disk,
    read: modelRate(m.diskReadBps), write: modelRate(m.diskWriteBps),
    receive: modelRate(m.netRxBps), send: modelRate(m.netTxBps),
  };
}

const JUNK: unknown[] = [null, undefined, 42, "x", true, [], {}, { fs: null }, { fs: "x" }, { fs: [null, 7, "s"] }];

function fuzzWire(rand: () => number): unknown {
  if (rand() < 0.12) return pick(rand, JUNK);
  const fs: unknown[] = [];
  const nFs = Math.floor(rand() * 4);
  for (let i = 0; i < nFs; i++) {
    if (rand() < 0.15) { fs.push(pick(rand, [null, 7, "s", []] as const)); continue; }
    const entry: Record<string, unknown> = {
      mount: rand() < 0.5 ? "/" : pick(rand, ["/tmp", "/workspace", "", 42, null] as const),
      sizeKiB: rand() < 0.8 ? fuzzNum(rand) : pick(rand, ["4", null, undefined] as const),
      usedKiB: rand() < 0.8 ? fuzzNum(rand) : pick(rand, ["1", null] as const),
    };
    if (rand() < 0.1) delete entry.mount;
    fs.push(entry);
  }
  const m: Record<string, unknown> = {
    cpuPct: fuzzNum(rand), gpuPct: rand() < 0.3 ? fuzzNum(rand) : pick(rand, [null, "5", undefined] as const),
    memUsedKiB: fuzzNum(rand), memTotalKiB: fuzzNum(rand),
    diskReadBps: fuzzNum(rand), diskWriteBps: fuzzNum(rand),
    netRxBps: fuzzNum(rand), netTxBps: fuzzNum(rand),
    fs: rand() < 0.85 ? fs : pick(rand, [null, "x", 7] as const),
  };
  if (rand() < 0.1) delete m.cpuPct;
  return m;
}

test("fuzz: resourceSample admits only finite percents/rates and restates the wire model", () => {
  const rand = rng(SEED ^ 0x57a7);
  let nonNullPct = 0;
  for (let i = 0; i < ITERS; i++) {
    const wire = fuzzWire(rand);
    const where = `iter ${i} seed ${SEED} wire ${JSON.stringify(wire)?.slice(0, 300)}`;
    let got: Measure;
    try {
      got = resourceSample(wire);
    } catch (e) {
      throw new Error(`${where} threw: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    expect(got, where).toEqual(modelMeasure(wire));
    for (const k of ["cpu", "gpu", "memory", "disk"] as const) {
      expect(isPct(got[k]), `${where} ${k} percent-or-null`).toBe(true);
      if (got[k] !== null) nonNullPct++;
    }
    for (const k of ["read", "write", "receive", "send"] as const) {
      expect(isRate(got[k]), `${where} ${k} rate-or-null`).toBe(true);
    }
    // formatRate: only a finite non-negative rate formats; everything else n/a.
    const fr = formatRate(got.read);
    if (got.read === null) expect(fr, `${where} formatRate null`).toBe("n/a");
    else expect(fr.endsWith("/s"), `${where} formatRate suffix`).toBe(true);
    expect(formatRate(fuzzNum(rand) * (rand() < 0.5 ? -1 : 1)), `${where} formatRate hostile`).not.toContain("NaN");
  }
  expect(nonNullPct, "non-null percents exercised").toBeGreaterThan(ITERS / 10);
});

type Row = Measure & { id: string; name: string; machine: string };
const FIELDS = ["cpu", "gpu", "memory", "disk", "read", "write", "receive", "send"] as const;

test("fuzz: sortResources is a permutation, missing/non-finite last both ways, ties by id codepoint", () => {
  const rand = rng(SEED ^ 0x57a8);
  const IDS = ["a", "b", "worker-10", "worker-2", "Ä", "é", "\u{10000}", "z", "\uE000", ""] as const;
  const NAMES = ["machine", "worker-2", "worker-10", "Äpfel", "apple", ""] as const;
  for (let i = 0; i < ITERS; i++) {
    const n = Math.floor(rand() * 8);
    const rows: Row[] = [];
    for (let j = 0; j < n; j++) {
      const row: Row = { id: pick(rand, IDS), name: pick(rand, NAMES), machine: pick(rand, ["running", "failed", "stopped"] as const), cpu: null, gpu: null, memory: null, disk: null, read: null, write: null, receive: null, send: null };
      for (const f of FIELDS) {
        const r = rand();
        row[f] = r < 0.35 ? null : r < 0.45 ? pick(rand, [NaN, Infinity, -Infinity, 1e308, -1e308] as const) : r < 0.7 ? Math.floor(rand() * 5) * 25 : fuzzNum(rand);
      }
      rows.push(row);
    }
    const field = pick(rand, [...FIELDS, "id", "name", "machine"] as const);
    const ascending = rand() < 0.5;
    const where = `iter ${i} seed ${SEED} field ${field} asc ${ascending} rows ${JSON.stringify(rows).slice(0, 400)}`;
    const before = rows.map((r) => r.id);
    let got: Row[];
    try {
      got = sortResources(rows, field as never, ascending);
    } catch (e) {
      throw new Error(`${where} threw: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    // Permutation: same multiset of ids, input array untouched.
    expect(got.map((r) => r.id).sort(), `${where} permutation`).toEqual([...before].sort());
    expect(rows.map((r) => r.id), `${where} input untouched`).toEqual(before);
    const missing = (v: unknown): boolean => v === null || (typeof v === "number" && !Number.isFinite(v));
    // Missing rows (null or non-finite measure) form a suffix in BOTH
    // directions: no present row may follow a missing one. Consecutive-pair
    // checks alone miss a missing row displaced behind equal present rows.
    let seenMissing = false;
    for (const row of got) {
      const isMissing = missing(row[field as keyof Row]);
      if (isMissing) seenMissing = true;
      else expect(seenMissing, `${where} present row after missing row id ${row.id}`).toBe(false);
    }
    for (let j = 1; j < got.length; j++) {
      const a = got[j - 1] as Row, b = got[j] as Row;
      if (missing(a[field as keyof Row]) || missing(b[field as keyof Row])) continue;
      const av = a[field as keyof Row], bv = b[field as keyof Row];
      if (typeof av === "number" && typeof bv === "number") {
        const diff = av - bv;
        if (Number.isFinite(diff) && diff !== 0) {
          expect(ascending ? diff < 0 : diff > 0, `${where} numeric order idx ${j} ${String(av)} vs ${String(bv)}`).toBe(true);
        } else if (diff === 0) {
          expect(codepoint(a.id, b.id) <= 0, `${where} tie idx ${j}`).toBe(true);
        }
      }
    }
  }
});

const BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"] as const;

function modelFormatBytes(value: number | null, suffix: string, startUnit: number): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  let v = value === 0 ? 0 : value;
  let index = Number.isInteger(startUnit) ? Math.min(BYTE_UNITS.length - 1, Math.max(0, startUnit)) : 0;
  while (Math.abs(v) >= 1024 && index < BYTE_UNITS.length - 1) { v /= 1024; index++; }
  if (index === 0 && Math.abs(v) >= 999.5) return `${(v / 1024).toFixed(1)} KiB${suffix}`;
  const shown = (v === 0 ? 0 : v).toFixed(Math.abs(v) < 10 && index > 0 ? 1 : 0).replace(/^-0(\.0)?$/, "0$1");
  if (index < BYTE_UNITS.length - 1 && Math.abs(Number(shown)) >= 1024) return `${(v / 1024).toFixed(1)} ${BYTE_UNITS[index + 1]}${suffix}`;
  return `${shown} ${BYTE_UNITS[index]}${suffix}`;
}

function modelFormatCount(n: number): string {
  if (!Number.isFinite(n)) return "n/a";
  const a = Math.abs(n);
  if (a >= 1e9) { const s = (n / 1e9).toFixed(1); return Math.abs(Number(s)) >= 1000 ? `${(n / 1e12).toFixed(1)}T` : `${s}B`; }
  if (a >= 1e6) { const s = (n / 1e6).toFixed(1); return Math.abs(Number(s)) >= 1000 ? `${(n / 1e9).toFixed(1)}B` : `${s}M`; }
  if (a >= 1e3) { const s = (n / 1e3).toFixed(a >= 1e5 ? 0 : 1); return Math.abs(Number(s)) >= 1000 ? `${(n / 1e6).toFixed(1)}M` : `${s}k`; }
  const s = n.toFixed(0).replace(/^-0$/, "0");
  return Math.abs(Number(s)) >= 1000 ? `${(n / 1e3).toFixed(1)}k` : s;
}

test("fuzz: formatBytes/formatCount restate the promotion model and never name a phantom unit", () => {
  const rand = rng(SEED ^ 0xB17e);
  const SUFFIXES = ["", "/s", " tok"] as const;
  const STARTS = [-99, -1, 0, 1, 2, 6, 7, 99, 0.5, 1.5, NaN, Infinity] as const;
  for (let i = 0; i < ITERS; i++) {
    const v = fuzzNum(rand);
    const suffix = pick(rand, SUFFIXES);
    const start = pick(rand, STARTS);
    const where = `iter ${i} seed ${SEED} v ${String(v)} suffix ${JSON.stringify(suffix)} start ${String(start)}`;
    const got = formatBytes(v, suffix, start);
    expect(got, where).toBe(modelFormatBytes(v, suffix, start));
    expect(got.includes("undefined"), `${where} no unit phantom`).toBe(false);
    expect(got.includes("NaN"), `${where} no NaN`).toBe(false);
    if (!Number.isFinite(v)) {
      expect(got, `${where} non-finite`).toBe("n/a");
    } else {
      // The promotion rule: below the ceiling unit the shown number never
      // reads the top-of-unit 1024 (except -0 folds).
      const numPart = Number(got.replace(/[^0-9.eE+-]/g, "").split(" ")[0] ?? got);
      const atCeiling = got.endsWith(`EiB${suffix}`);
      if (!atCeiling && Number.isFinite(numPart)) expect(Math.abs(numPart) < 1024 || numPart === 0, `${where} below top-of-unit`).toBe(true);
      expect(got.endsWith(suffix), `${where} suffix kept`).toBe(true);
    }
    const c = fuzzNum(rand);
    const gotC = formatCount(c);
    expect(gotC, `${where} count ${String(c)}`).toBe(modelFormatCount(c));
    expect(gotC.includes("NaN"), `${where} count no NaN`).toBe(false);
    expect(gotC.includes("Infinity"), `${where} count no Infinity`).toBe(false);
    expect(formatCount(Number.NaN), `${where} count NaN`).toBe("n/a");
  }
});

test("fuzz: meanStep never overflows a finite step and restates the two-form model", () => {
  const rand = rng(SEED ^ 0x9ea7);
  for (let i = 0; i < ITERS; i++) {
    const mean = fuzzNum(rand);
    const count = pick(rand, [0, 1, 2, 3, -1, 0.5, NaN, Infinity, 1e308, Number.MAX_SAFE_INTEGER] as const);
    const value = fuzzNum(rand);
    const where = `iter ${i} seed ${SEED} mean ${String(mean)} count ${String(count)} value ${String(value)}`;
    const plain = mean + value / count - mean / count;
    const want = Number.isFinite(plain) ? plain : mean - mean / count + value / count;
    const got = meanStep(mean, count, value);
    expect(got, where).toBe(want);
    // Finite mean/count/value with a positive count: the step stays finite
    // (the MAX+MAX/2 overflow the plain form hit) and between the extremes
    // when the reading lies between them.
    if (Number.isFinite(mean) && Number.isFinite(value) && Number.isInteger(count) && count >= 1) {
      expect(Number.isFinite(got), `${where} finite step`).toBe(true);
      // count===1 is value only when the prior mean is 0 (the production start);
      // a nonzero prior mean at count 1 is itself the average, so the step
      // moves it to value only up to double rounding.
      if (count === 1 && mean === 0) expect(got, `${where} first reading`).toBe(value === 0 ? 0 : value);
      // Same reading holds up to rounding (1e100 + 1e100/2 - 1e100/2 drifts by
      // ulps); the MAX pair below pins the exact overflow case instead.
      if (value === mean) expect(Math.abs(got - mean), `${where} same reading holds`).toBeLessThanOrEqual(Math.abs(mean) * Number.EPSILON * 4 + 0);
    }
  }
  // The exact pre-fix defect, pinned: MAX averaged with MAX is MAX, not Infinity.
  expect(meanStep(Number.MAX_VALUE, 2, Number.MAX_VALUE)).toBe(Number.MAX_VALUE);
  expect(meanStep(1.7e308, 2, 1.7e308)).toBe(1.7e308);
});

const DAYS_MON = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const DAYS_FULL = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;
const MONTHS3 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

function fuzzHttpDate(rand: () => number): string | null {
  if (rand() < 0.06) return null;
  const form = Math.floor(rand() * 3);
  const dayN = pick(rand, [0, 1, 9, 28, 29, 30, 31, 32, 99] as const);
  const day2 = String(dayN).padStart(2, "0");
  const mon = pick(rand, MONTHS3);
  const hh = pick(rand, ["00", "13", "23", "24", "99", "0", "7"] as const);
  const mm = pick(rand, ["00", "59", "60", "99"] as const);
  const ss = pick(rand, ["00", "59", "60", "99"] as const);
  const year = pick(rand, ["1970", "2024", "2026", "2099", "0001", "9999", "1969"] as const);
  let s: string;
  if (form === 0) s = `${pick(rand, DAYS_MON)}, ${day2} ${mon} ${year} ${hh}:${mm}:${ss} GMT`;
  else if (form === 1) s = `${pick(rand, DAYS_FULL)}, ${day2}-${mon}-${String(Math.floor(rand() * 100)).padStart(2, "0")} ${hh}:${mm}:${ss} GMT`;
  else s = `${pick(rand, DAYS_MON)} ${mon} ${rand() < 0.5 ? " " : ""}${dayN} ${hh}:${mm}:${ss} ${year}`;
  const r = rand();
  if (r < 0.12) s = s.replace("GMT", pick(rand, ["UTC", "gmt", "PST", "+0000", ""] as const));
  else if (r < 0.2) s = ` ${s} `;
  else if (r < 0.26) s = s.slice(0, Math.max(0, s.length - Math.floor(rand() * 6)));
  else if (r < 0.3) s = `${s}X`;
  else if (r < 0.34) s = s.replace(/,/g, ";");
  return s.length > 40 && rand() < 0.1 ? "x".repeat(5000) : s;
}

const HTTP_MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

function modelHttpDate(header: string | null): number | null {
  if (header === null) return null;
  const s = header.trim();
  let day: number, mon: number, year: number, hh: number, mm: number, ss: number;
  const fix = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(s);
  if (fix) { day = Number(fix[1]); mon = HTTP_MONTHS[fix[2] as string] ?? 0; year = Number(fix[3]); hh = Number(fix[4]); mm = Number(fix[5]); ss = Number(fix[6]); }
  else {
    const rfc = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(s);
    if (rfc) { day = Number(rfc[1]); mon = HTTP_MONTHS[rfc[2] as string] ?? 0; const yy = Number(rfc[3]); year = yy < 70 ? 2000 + yy : 1900 + yy; hh = Number(rfc[4]); mm = Number(rfc[5]); ss = Number(rfc[6]); }
    else {
      const asc = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(s);
      if (!asc) return null;
      mon = HTTP_MONTHS[asc[1] as string] ?? 0; day = Number(asc[2]); hh = Number(asc[3]); mm = Number(asc[4]); ss = Number(asc[5]); year = Number(asc[6]);
    }
  }
  if (hh > 23 || mm > 59 || ss > 59) return null;
  const ms = Date.UTC(year, mon, day, hh, mm, ss);
  const back = new Date(ms);
  return back.getUTCFullYear() === year && back.getUTCMonth() === mon && back.getUTCDate() === day ? ms : null;
}

test("fuzz: parseHttpDateMs restates the three GMT forms and never rolls a date over", () => {
  const rand = rng(SEED ^ 0xda7e);
  let nonNull = 0;
  for (let i = 0; i < ITERS; i++) {
    const s = fuzzHttpDate(rand);
    const where = `iter ${i} seed ${SEED} header ${JSON.stringify(s)?.slice(0, 160)}`;
    const t0 = Date.now();
    let got: number | null;
    try {
      got = parseHttpDateMs(s);
    } catch (e) {
      throw new Error(`${where} threw: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    expect(got, where).toBe(modelHttpDate(s));
    if (got !== null) {
      nonNull++;
      expect(Number.isFinite(got), `${where} finite`).toBe(true);
      // Round-trip: the instant names the parsed fields back (no rollover).
      const d = new Date(got);
      expect(d.toISOString().endsWith("Z"), `${where} iso`).toBe(true);
    }
    if (i % 100 === 0) {
      const long = rand() < 0.5 ? "x".repeat(20000) : `${"Mon, 01 Jan 2024 00:00:00 GMT"}${" ".repeat(20000)}`;
      parseHttpDateMs(long);
      expect(Date.now() - t0, `${where} prompt on long header`).toBeLessThan(5000);
    }
    // dateOf: finite in-range names a Date; anything else null (never throws RangeError downstream).
    const ms = fuzzNum(rand);
    const d = dateOf(ms);
    if (Number.isFinite(ms) && Math.abs(ms) <= 8640000000000000) {
      expect(d === null, `${where} dateOf ${String(ms)} present`).toBe(false);
      // Date truncates fractional ms toward zero (and folds -0 to 0); guard owns range.
      expect((d as Date).getTime(), `${where} dateOf value`).toBe(ms === 0 ? 0 : Math.trunc(ms) + 0);
    } else {
      expect(d, `${where} dateOf ${String(ms)} null`).toBeNull();
    }
  }
  expect(nonNull, "valid HTTP-dates exercised").toBeGreaterThan(10);
});

function fuzzTelemetry(rand: () => number): TelemetrySample {
  const maybe = (rate = 0.25): number | null => (rand() < rate ? null : fuzzNum(rand));
  return {
    uptimeS: Math.floor(rand() * 400) * (rand() < 0.85 ? 1 : -1),
    cpuPct: maybe(), iowaitPct: maybe(),
    memTotalKiB: maybe(0.2), memUsedKiB: maybe(0.2),
    netRxBps: maybe(), netTxBps: maybe(), diskReadBps: maybe(), diskWriteBps: maybe(),
    gpuPct: maybe(), gpuMemoryUsedMiB: maybe(), gpuMemoryTotalMiB: maybe(), gpuTemperatureC: maybe(),
    memCachedKiB: maybe(), swapUsedKiB: maybe(), stealPct: maybe(), tcpInUse: rand() < 0.25 ? null : Math.floor(rand() * 1000),
  };
}

const HEALTH_POOL = [
  { fs: [] as { mount: string; sizeKiB: number; usedKiB: number }[], psiMemory: null, oomKills: null },
  { fs: [{ mount: "/", sizeKiB: 100, usedKiB: 95 }], psiMemory: 12, oomKills: 1 },
  { fs: [{ mount: "/n", sizeKiB: NaN, usedKiB: 1 }], psiMemory: NaN, oomKills: NaN },
];

test("fuzz: TelemetryHistory keeps points bounded, means finite-or-null, charts padded, alerts strings", () => {
  const rand = rng(SEED ^ 0x7e1e);
  for (let i = 0; i < ITERS; i++) {
    const hist = new TelemetryHistory();
    const ids = ["a", "b", "c"] as const;
    hist.select(pick(rand, ids));
    const steps = 1 + Math.floor(rand() * 10);
    const where = `iter ${i} seed ${SEED}`;
    for (let s = 0; s < steps; s++) {
      const roll = rand();
      if (roll < 0.15) hist.select(pick(rand, ids));
      else if (roll < 0.25) hist.disconnect();
      else {
        const sample = fuzzTelemetry(rand);
        const health = pick(rand, HEALTH_POOL);
        let alerts: string[];
        try {
          alerts = hist.record(sample, health);
        } catch (e) {
          throw new Error(`${where} step ${s} sample ${JSON.stringify(sample)} threw: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
        }
        for (const a of alerts) expect(typeof a, `${where} alert string`).toBe("string");
      }
      const summary = hist.summary();
      expect(Number.isFinite(summary.seconds) || summary.seconds === 0, `${where} step ${s} seconds finite`).toBe(true);
      expect(summary.samples, `${where} step ${s} samples bounded`).toBeLessThanOrEqual(150);
      for (const [k, v] of Object.entries(summary.means)) {
        expect(v === null || Number.isFinite(v), `${where} step ${s} mean ${k} finite-or-null ${String(v)}`).toBe(true);
      }
      const act = hist.networkActivity();
      expect(act === null || (Number.isFinite(act) && act >= 0 && act <= 1), `${where} step ${s} activity ${String(act)}`).toBe(true);
      const charts = hist.charts();
      expect(charts.length, `${where} step ${s} chart count`).toBe(5);
      for (const chart of charts) {
        expect(Number.isFinite(chart.max) && chart.max > 0, `${where} step ${s} chart ${chart.key} max`).toBe(true);
        for (const series of chart.series) {
          expect(series.values.length, `${where} step ${s} chart ${chart.key} padded length`).toBeGreaterThanOrEqual(30);
          expect(series.values.length, `${where} step ${s} chart ${chart.key} bounded length`).toBeLessThanOrEqual(150);
          for (const v of series.values) expect(v === null || Number.isFinite(v), `${where} step ${s} chart value finite-or-null`).toBe(true);
        }
      }
    }
    // No readout names a phantom reading.
    const out = Object.values(readouts(fuzzTelemetry(rand))).flat().join("");
    expect(out.includes("NaN"), `${where} readouts NaN`).toBe(false);
    expect(out.includes("Infinity"), `${where} readouts Infinity`).toBe(false);
    expect(out.includes("undefined"), `${where} readouts undefined`).toBe(false);
  }
  // The MAX-mean defect through the real history: two MAX cpu readings mean MAX.
  const hist = new TelemetryHistory();
  hist.select("a");
  const base = fuzzTelemetry(() => 0);
  hist.record({ ...base, uptimeS: 10, cpuPct: Number.MAX_VALUE }, HEALTH_POOL[0] as never);
  hist.record({ ...base, uptimeS: 12, cpuPct: Number.MAX_VALUE }, HEALTH_POOL[0] as never);
  expect(hist.summary().means.cpu).toBe(Number.MAX_VALUE);
});

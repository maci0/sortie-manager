/**
 * Seeded fuzzing for two places that format text from machines: the escaping of
 * Prometheus labels (`escLabel`, `src/promlabel.ts`, for the fleet page in
 * `src/metrics.ts` and this process's own series in `src/registry.ts`) and the
 * summaries of the dashboard (`breakdown`, `head`, `compareCreated`,
 * `web/dashboard.ts`, for states, backends, repositories, versions and
 * `created` stamps). Each result is compared with a second version of the rule.
 * Set FUZZ_SEED / FUZZ_ITERS to replay or extend. A failure prints seed and
 * iteration.
 */
import { expect, test } from "bun:test";
import { codepoint } from "../codepoint.ts";
import { parseInstantMs } from "../instant.ts";
import { escLabel } from "../src/promlabel.ts";
import { breakdown, compareCreated, head } from "../web/dashboard.ts";
import { natural } from "../web/dom.ts";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(600);

const PIECES = [
  "a", "Z", "0", " ", "_", "-", ".", "/", ":", "@",
  "\\", "\\\\", '"', "\\n", "\\r", "\n", "\r", "\t", "\0", "\u0007", "\u001b",
  "caf\u00e9", "cafe\u0301", "e\u0301", "\u00e9", "ß", "ﬀ", "ﬀ", "\u0130", "\u0131",
  "😀", "🇬", "🇧🇬", "👨‍👩‍👧", "\ud800", "\udc00", "\ud800\udc00", "\ufffd",
  "__proto__", "constructor", "toString", "Cafe", "cafe", "CAFÉ", "node-2", "node-10", "Node-1",
] as const;

function fuzzText(rand: () => number): string {
  const n = Math.floor(rand() * 12);
  let s = "";
  for (let i = 0; i < n; i++) s += pick(rand, PIECES);
  return s;
}

/** The escaping of a label value, written a second time in one pass. */
function expectedEsc(v: string): string {
  let out = "";
  for (const c of v) {
    if (c === "\\") out += "\\\\";
    else if (c === '"') out += '\\"';
    else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\\\r"; // there is no escape for CR, so the text `\r`
    else out += c;
  }
  return out;
}

/** Prometheus label-value unescape: `\\`, `\"`, `\n`; any other escape throws, as strict parsers refuse it. */
function unescLabel(v: string): string {
  let out = "";
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (c !== "\\") {
      out += c;
      continue;
    }
    const n = v[i + 1];
    if (n === "n") out += "\n";
    else if (n === "\\" || n === '"') out += n;
    else throw new Error(`invalid escape at ${i}`);
    i++;
  }
  return out;
}

test("fuzz: escLabel escapes backslash, quote and LF, spells CR out, and can be read back", () => {
  const rand = rng(SEED);
  for (let i = 0; i < ITERS; i++) {
    const where = `iter ${i} seed ${SEED}`;
    const v = fuzzText(rand);
    const got = escLabel(v);
    expect(got, `${where} byte-exact escape`).toBe(expectedEsc(v));
    // Unescaped, the label is the input again, with CR as the text `\r`.
    expect(unescLabel(got), `${where} round-trip`).toBe(v.replaceAll("\r", "\\r"));
    // With every escape sequence taken out, no quote, LF or CR is left that
    // would end or split the label.
    const stripped = got.replace(/\\[\\"n]/g, "");
    for (const raw of ['"', "\n", "\r"] as const) {
      expect(stripped.includes(raw), `${where} no unescaped ${JSON.stringify(raw)}`).toBe(false);
    }
    // Without such a character the string comes back as it is, and it never gets shorter.
    expect(got.length >= v.length, `${where} never shrinks`).toBe(true);
    if (!/[\\"\n\r]/.test(v)) expect(got, `${where} identity without escapables`).toBe(v);
  }
});

type Lamp = "running" | "caution" | "failed" | "idle";
const LAMP_OF: Record<string, Lamp> = {
  running: "running",
  finished: "caution",
  unknown: "caution",
  failed: "failed",
  refused: "failed",
  stopped: "idle",
};
const STATES = [...Object.keys(LAMP_OF), "bogus", "", "Running", "RUNNING", "__proto__", "constructor"] as const;

type Item = { machine: string; key: string };

function fuzzItems(rand: () => number): Item[] {
  const n = Math.floor(rand() * 14);
  return Array.from({ length: n }, () => ({ machine: pick(rand, STATES), key: fuzzText(rand) }));
}

test("fuzz: breakdown counts every machine, head splits the rows without loss, compareCreated orders by time", () => {
  const rand = rng(SEED ^ 0xda5b);
  for (let i = 0; i < ITERS; i++) {
    const where = `iter ${i} seed ${SEED ^ 0xda5b}`;
    const items = fuzzItems(rand);
    const rows = breakdown(items, (x) => x.key);
    // The count written a second time, by NFC key and lamp.
    const model = new Map<string, { key: string; total: number; lamps: Record<string, number> }>();
    for (const it of items) {
      const key = it.key.normalize("NFC");
      const row = model.get(key) ?? { key, total: 0, lamps: { running: 0, caution: 0, failed: 0, idle: 0 } };
      row.total++;
      // `LAMP_OF[state]` alone would find `__proto__` and `constructor` on
      // `Object.prototype`.
      const lamp = Object.hasOwn(LAMP_OF, it.machine) ? LAMP_OF[it.machine] : "caution";
      row.lamps[lamp as Lamp] = (row.lamps[lamp as Lamp] ?? 0) + 1;
      model.set(key, row);
    }
    const expected = [...model.values()].sort((a, b) => b.total - a.total || natural(a.key, b.key) || codepoint(a.key, b.key));
    expect(rows, `${where} recount + order`).toEqual(expected);
    // The same machines in another order give the same rows.
    const shuffled = [...items].reverse();
    expect(breakdown(shuffled, (x) => x.key), `${where} order-free`).toEqual(rows);
    // The rows shown and the rest are all rows, and the shown ones are the first.
    for (const keep of [0, 1, 3, rows.length, rows.length + 2, -1]) {
      const h = head(rows, keep);
      expect(h.shown.length, `${where} shown count keep=${keep}`).toBe(Math.min(rows.length, Math.max(0, keep)));
      expect(h.restGroups, `${where} rest groups keep=${keep}`).toBe(rows.length - h.shown.length);
      expect(h.restMachines + h.shown.reduce((n, r) => n + r.total, 0), `${where} partition totals keep=${keep}`).toBe(items.length);
      expect(h.shown, `${where} shown is the prefix keep=${keep}`).toEqual(rows.slice(0, h.shown.length));
    }
    // A missing time comes last in both directions; real ones turn around with
    // `newest`.
    const a = fuzzText(rand);
    const b = fuzzText(rand);
    const oldest = compareCreated(a, b);
    const newest = compareCreated(a, b, true);
    const x = parseInstantMs(a);
    const y = parseInstantMs(b);
    if (x === null && y === null) {
      expect(oldest, `${where} both missing oldest`).toBe(0);
      expect(newest, `${where} both missing newest`).toBe(0);
    } else if (x === null) {
      expect(oldest, `${where} a missing last oldest`).toBeGreaterThan(0);
      expect(newest, `${where} a missing last newest`).toBeGreaterThan(0);
    } else if (y === null) {
      expect(oldest, `${where} b missing last oldest`).toBeLessThan(0);
      expect(newest, `${where} b missing last newest`).toBeLessThan(0);
    } else {
      expect(oldest, `${where} oldest by instant`).toBe(x - y);
      expect(newest, `${where} newest flips`).toBe(y - x);
    }
    expect(Number.isNaN(oldest) || Number.isNaN(newest), `${where} never NaN`).toBe(false);
  }
});

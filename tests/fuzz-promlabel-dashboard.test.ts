/**
 * Seeded structure-aware fuzzing for the two remote-text formatting surfaces
 * with no fuzz target: the Prometheus label escaper (`escLabel`,
 * `src/promlabel.ts`, fed by every fleet-scrape label value after
 * redact/NFC in `src/metrics.ts`, and by this process's own series in
 * `src/registry.ts`) and the fleet dashboard summaries (`breakdown`/`head`/
 * `compareCreated`, `web/dashboard.ts`, fed by remote machine/backend/repo/
 * version strings and `created` stamps). Oracles are independent
 * restatements: an unescaper round-trip plus a byte-exact expected escape,
 * and a recount/NFC-fold/partition model. Set FUZZ_SEED / FUZZ_ITERS to
 * replay or extend; failures print seed and iteration.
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

/** Independent restatement of the Prometheus label-value escape (one pass). */
function expectedEsc(v: string): string {
  let out = "";
  for (const c of v) {
    if (c === "\\") out += "\\\\";
    else if (c === '"') out += '\\"';
    else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\r";
    else out += c;
  }
  return out;
}

/** Prometheus label-value unescape: `\\`, `\"`, `\n`, `\r`; any other escape keeps its char dropped of the backslash check below. */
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
    else if (n === "r") out += "\r";
    else if (n === "\\" || n === '"') out += n;
    else throw new Error(`invalid escape at ${i}`);
    i++;
  }
  return out;
}

test("fuzz: escLabel escapes exactly backslash/quote/LF/CR and round-trips", () => {
  const rand = rng(SEED);
  for (let i = 0; i < ITERS; i++) {
    const where = `iter ${i} seed ${SEED}`;
    const v = fuzzText(rand);
    const got = escLabel(v);
    expect(got, `${where} byte-exact escape`).toBe(expectedEsc(v));
    // Round-trip through an independent Prometheus unescaper recovers the input.
    expect(unescLabel(got), `${where} round-trip`).toBe(v);
    // No escapable survives unescaped: stripping every escape sequence
    // (`\\`, `\"`, `\\n`, `\\r`) leaves no quote/LF/CR behind (a raw one
    // would terminate or split the label value on the wire).
    const stripped = got.replace(/\\[\\"nr]/g, "");
    for (const raw of ['"', "\n", "\r"] as const) {
      expect(stripped.includes(raw), `${where} no unescaped ${JSON.stringify(raw)}`).toBe(false);
    }
    // The common case pays one scan and returns the same string; length only grows by escapes.
    expect(got.length >= v.length, `${where} never shrinks`).toBe(true);
    if (!/[\\"\n\r]/.test(v)) expect(got, `${where} identity without escapables`).toBe(v);
  }
});

const LAMPS = ["running", "caution", "failed", "idle"] as const;
const LAMP_OF: Record<string, (typeof LAMPS)[number]> = {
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

test("fuzz: breakdown recounts, head partitions, compareCreated orders by instant", () => {
  const rand = rng(SEED ^ 0xda5b);
  for (let i = 0; i < ITERS; i++) {
    const where = `iter ${i} seed ${SEED ^ 0xda5b}`;
    const items = fuzzItems(rand);
    const rows = breakdown(items, (x) => x.key);
    // Independent recount model (NFC fold + lamp map restated here).
    const model = new Map<string, { key: string; total: number; lamps: Record<string, number> }>();
    for (const it of items) {
      const key = it.key.normalize("NFC");
      const row = model.get(key) ?? { key, total: 0, lamps: { running: 0, caution: 0, failed: 0, idle: 0 } };
      row.total++;
      // `Object.hasOwn`: a plain `LAMP_OF[state]` read hits `Object.prototype`
      // for `__proto__`/`constructor` states (the prod lamp lookup is a
      // `Record<MachineState, Lamp>` over a closed set plus a guard).
      const lamp = Object.hasOwn(LAMP_OF, it.machine) ? LAMP_OF[it.machine] : "caution";
      row.lamps[lamp as (typeof LAMPS)[number]] = (row.lamps[lamp as (typeof LAMPS)[number]] ?? 0) + 1;
      model.set(key, row);
    }
    const expected = [...model.values()].sort((a, b) => b.total - a.total || natural(a.key, b.key) || codepoint(a.key, b.key));
    expect(rows, `${where} recount + order`).toEqual(expected);
    // Fleet-order independence: the same multiset shuffled renders identically.
    const shuffled = [...items].reverse();
    expect(breakdown(shuffled, (x) => x.key), `${where} order-free`).toEqual(rows);
    // head partitions rows without loss and never slices from the end.
    for (const keep of [0, 1, 3, rows.length, rows.length + 2, -1]) {
      const h = head(rows, keep);
      expect(h.shown.length, `${where} shown count keep=${keep}`).toBe(Math.min(rows.length, Math.max(0, keep)));
      expect(h.restGroups, `${where} rest groups keep=${keep}`).toBe(rows.length - h.shown.length);
      expect(h.restMachines + h.shown.reduce((n, r) => n + r.total, 0), `${where} partition totals keep=${keep}`).toBe(items.length);
      expect(h.shown, `${where} shown is the prefix keep=${keep}`).toEqual(rows.slice(0, h.shown.length));
    }
    // compareCreated: an independent instant model; missing instants sort last
    // in both directions, and the sign flips with `newest` for real instants.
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

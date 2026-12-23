/**
 * Seeded fuzzing for the shared topology/scope model (`web/viz/model.ts`,
 * the one model both renderers draw) and the fleet-diff/alert model
 * (`web/alerts.ts`): placement (`layout`/`pickMachine`/`stepMachine`),
 * backend grouping (`groupByBackend`), link curves (`link`), the warp
 * cache (`warpRow`/`warpX`), axis scaling (`autoscale`/`chartScale`/
 * `dotRadius`), phase advance (`advancePhase`), hub captions
 * (`hubCaption`/`routeCaption` — backend names are remote text), lamp
 * mapping (`lampOf` — machine states are remote text), and fleet change
 * events (`diffFleet`/`troubles`/`needsAttention`/`describe`). Inputs are
 * the shapes every render consumes — `MachineNode`s built from a fleet
 * poll (`web/app.ts`), chart `Series` from `TelemetryHistory.charts()`,
 * `FleetEntry`s from successive polls — mutated with hostile numbers
 * (non-finite, negative, past the double limit), hostile strings (empty,
 * astral, combining, prototype-shaped, huge), hostile sizes (0, negative,
 * huge, non-finite), and duplicate ids (last write wins, by design).
 * Invariants restate the documented geometry independently: finite scenes
 * at finite sizes place finite plates inside the canvas, picks and steps
 * only ever name placed ids, links stay finite, a series maximum is
 * finite-positive, captions never name a phantom reading or an inherited
 * prototype member, and fleet events only name real changes. Set
 * FUZZ_SEED / FUZZ_ITERS to replay.
 */
import { expect, test } from "bun:test";
import {
  advancePhase, autoscale, chartScale, dotRadius, groupByBackend, hubCaption,
  lampOf, layout, link, pickMachine, routeCaption, stepMachine, warpRow, warpX,
  type MachineNode, type Series,
} from "../web/viz/model.ts";
import { describe, diffFleet, needsAttention, troubles, type FleetEntry } from "../web/alerts.ts";
import { fuzzEnv, fuzzIters, pick as fuzzPick, rng } from "./fixtures/fuzz-harness.ts";
import { codepoint } from "../codepoint.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(500);

const HUGE = [0, 1, -1, 0.5, 2, 999, 1024, 1e6, 1e100, 1e300, 1e308, -1e308,
  Number.MAX_VALUE, -Number.MAX_VALUE, NaN, Infinity, -Infinity] as const;
const TEXTPOOL = ["", "a", "worker-10", "worker-2", "Äpfel", "é", "e\u0301",
  "a\u{1F600}b", "x".repeat(300), "\u{10000}", "\uE000", "n/a", "0", "-1", "NaN",
  "Infinity", "constructor", "toString", "__proto__", "hasOwnProperty"] as const;

function fuzzNum(rand: () => number): number {
  if (rand() < 0.55) return fuzzPick(rand, HUGE);
  return (rand() * 2 - 1) * 10 ** Math.floor(rand() * 12);
}
function fuzzNode(rand: () => number, id: string): MachineNode {
  return {
    id,
    label: fuzzPick(rand, TEXTPOOL),
    detail: fuzzPick(rand, TEXTPOOL),
    lamp: fuzzPick(rand, ["running", "caution", "failed", "idle"] as const),
    backend: fuzzPick(rand, [...TEXTPOOL, "ssh", "cloud", "grok", "agy", "provider", "ssh extra"] as const),
  };
}
function fuzzScene(rand: () => number): MachineNode[] {
  const n = Math.floor(rand() * 8);
  const items: MachineNode[] = [];
  for (let i = 0; i < n; i++) items.push(fuzzNode(rand, fuzzPick(rand, TEXTPOOL) || `id-${i}`));
  return items;
}
const finitePt = (p: { x: number; y: number }): boolean => Number.isFinite(p.x) && Number.isFinite(p.y);

test("fuzz: layout of a finite scene at a finite size places finite plates, picks/steps only name placed ids", () => {
  const rand = rng(SEED ^ 0x1a07);
  for (let i = 0; i < ITERS; i++) {
    const items = fuzzScene(rand);
    const w = 1 + Math.floor(rand() * 2000);
    const h = 1 + Math.floor(rand() * 1200);
    const where = `iter ${i} seed ${SEED} w ${w} h ${h} items ${JSON.stringify(items).slice(0, 300)}`;
    let L: ReturnType<typeof layout>;
    try {
      L = layout({ machines: items, selected: null, activity: null }, w, h);
    } catch (e) {
      throw new Error(`${where} threw: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    const uniqueIds = new Set(items.map((m) => m.id));
    expect(L.machines.size, `${where} every unique id placed`).toBe(uniqueIds.size);
    for (const [id, pt] of L.machines) {
      expect(uniqueIds.has(id), `${where} placed id ${JSON.stringify(id)}`).toBe(true);
      expect(finitePt(pt), `${where} finite plate ${JSON.stringify(id)} ${JSON.stringify(pt)}`).toBe(true);
    }
    expect(finitePt(L.local), `${where} finite local`).toBe(true);
    for (const pt of L.backends.values()) expect(finitePt(pt), `${where} finite backend`).toBe(true);
    // Groups ride home on the layout: same buckets groupByBackend builds, in
    // codepoint-sorted key order, holding the graph's own nodes.
    const expected = groupByBackend(items);
    expect([...L.groups.keys()], `${where} group keys sorted`).toEqual([...expected.keys()].sort(codepoint));
    for (const [key, bucket] of L.groups) {
      expect(key, `${where} key NFC`).toBe(key.normalize("NFC"));
      expect(bucket.length, `${where} bucket ${JSON.stringify(key)}`).toBe(expected.get(key)?.length ?? -1);
      for (const node of bucket) expect(node.backend.normalize("NFC"), `${where} node in key group`).toBe(key);
    }
    // dotRadius: finite positive in both branches.
    const dr = dotRadius(L);
    expect(Number.isFinite(dr) && dr > 0, `${where} dotRadius ${String(dr)} cell ${String(L.cell)}`).toBe(true);
    // Picks only name placed ids; a plate center hits itself.
    for (const qx of [0, w / 2, w, fuzzNum(rand), NaN, Infinity]) {
      for (const qy of [0, h / 2, fuzzNum(rand), NaN]) {
        const hit = pickMachine(L, qx, qy);
        expect(hit === null || L.machines.has(hit), `${where} pick ${String(qx)},${String(qy)}`).toBe(true);
      }
    }
    for (const [id, pt] of L.machines) {
      expect(pickMachine(L, pt.x, pt.y), `${where} center hits ${JSON.stringify(id)}`).toBe(id);
    }
    // Steps: only null or a placed id; +1 cycles through the map order and back.
    const ids = [...L.machines.keys()];
    for (const anchor of [null, "", "missing", ...ids, ...TEXTPOOL] as const satisfies readonly (string | null)[]) {
      for (const dir of [1, -1, 0, 2, -7, NaN, Infinity, -Infinity, 1.9, Number.MAX_SAFE_INTEGER + 1] as const) {
        const next = stepMachine(L, anchor as string | null, dir);
        expect(next === null || L.machines.has(next), `${where} step ${JSON.stringify(anchor)} dir ${String(dir)}`).toBe(true);
      }
    }
    if (ids.length > 1) {
      let cur: string | null = ids[0] ?? null;
      const seen = new Set<string>();
      for (let k = 0; k < ids.length; k++) {
        if (cur !== null) seen.add(cur);
        cur = stepMachine(L, cur, 1);
      }
      expect(cur, `${where} +1 cycle returns`).toBe(ids[0] ?? null);
      expect(seen.size, `${where} +1 cycle visits each once`).toBe(ids.length);
      let back: string | null = ids[0] ?? null;
      for (let k = 0; k < ids.length; k++) back = stepMachine(L, back, -1);
      expect(back, `${where} -1 cycle returns`).toBe(ids[0] ?? null);
    }
    // Hostile sizes must not throw (geometry may leave the canvas; the draw
    // guards on measured sizes, and a throw here would take the frame down).
    const hw = fuzzNum(rand), hh = fuzzNum(rand);
    let hostile: ReturnType<typeof layout>;
    try {
      hostile = layout({ machines: items, selected: null, activity: null }, hw, hh);
    } catch (e) {
      throw new Error(`${where} hostile ${String(hw)}x${String(hh)} threw: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    expect(hostile.machines.size, `${where} hostile still places every id`).toBe(uniqueIds.size);
    expect(pickMachine(hostile, 0, 0) === null || hostile.machines.has(pickMachine(hostile, 0, 0) as string), `${where} hostile pick`).toBe(true);
  }
});

test("fuzz: link curves clamp steps, stay finite for finite endpoints, and hit both ends", () => {
  const rand = rng(SEED ^ 0x11c);
  for (let i = 0; i < ITERS; i++) {
    const a = { x: fuzzNum(rand), y: fuzzNum(rand) };
    const b = { x: fuzzNum(rand), y: fuzzNum(rand) };
    const steps = fuzzPick(rand, [0, 1, 2, 3, 4, -1, -100, 2.7, 0.5, NaN, Infinity, -Infinity, 5, 8] as const);
    const where = `iter ${i} seed ${SEED} a ${JSON.stringify(a)} b ${JSON.stringify(b)} steps ${String(steps)}`;
    let pts: { x: number; y: number }[];
    try {
      pts = link(a, b, steps);
    } catch (e) {
      throw new Error(`${where} threw: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    const wantN = Number.isFinite(steps) ? Math.min(1_000_000, Math.max(1, Math.floor(steps))) : 1;
    expect(pts.length, `${where} clamped count`).toBe(wantN + 1);
    const finiteEnds = Number.isFinite(a.x) && Number.isFinite(a.y) && Number.isFinite(b.x) && Number.isFinite(b.y);
    // Endpoints are exact only for finite ends: a non-finite coordinate enters
    // every sample through its `0 * coord` terms, by design of the sampling.
    if (finiteEnds) {
      expect(pts[0], `${where} starts at a`).toEqual(a);
      expect(pts[pts.length - 1], `${where} ends at b`).toEqual(b);
    }
    if (finiteEnds) {
      for (const p of pts) expect(Number.isFinite(p.x) && Number.isFinite(p.y), `${where} finite sample ${JSON.stringify(p)}`).toBe(true);
    }
  }
  // The overflow defect, pinned: MAX to MAX stays finite at the limit (interior
  // samples round a few ulps below, never to Infinity).
  const flat = link({ x: Number.MAX_VALUE, y: Number.MAX_VALUE }, { x: Number.MAX_VALUE, y: Number.MAX_VALUE }, 3);
  for (const p of flat) {
    expect(Number.isFinite(p.x), "MAX link finite").toBe(true);
    expect(p.x, "MAX link at the limit").toBeGreaterThan(Number.MAX_VALUE * 0.999999);
  }
});

test("fuzz: warpRow/warpX name monotone unit rows, cache small lengths, never share a large row", () => {
  const rand = rng(SEED ^ 0xa127);
  for (let i = 0; i < ITERS; i++) {
    const n = fuzzPick(rand, [-100, -1, 0, 1, 2, 3, 12, 30, 79, 80, 149, 150, 151, 200, 1000, 1.5, NaN, Infinity] as const);
    const where = `iter ${i} seed ${SEED} n ${String(n)}`;
    const row = warpRow(n);
    const valid = Number.isInteger(n) && n >= 0;
    expect(row.length, `${where} length`).toBe(valid ? n : 0);
    for (let j = 0; j < row.length; j++) {
      const v = row[j] as number;
      expect(Number.isFinite(v) && v >= 0 && v <= 1, `${where} warp[${j}] in unit ${String(v)}`).toBe(true);
      if (j > 0) expect(v >= (row[j - 1] as number), `${where} monotone ${j}`).toBe(true);
      expect(v, `${where} row restates warpX ${j}`).toBe(warpX(j, n));
    }
    if (valid && n <= 150) {
      expect(warpRow(n), `${where} cached identity`).toBe(row);
      expect(Object.isFrozen(row), `${where} cached frozen`).toBe(true);
    }
    if (valid && n > 150) {
      const again = warpRow(n);
      expect(again, `${where} large row equal`).toEqual(row);
      expect(again === row, `${where} large row not cached`).toBe(false);
    }
    // warpX directly: always a unit value for a unit index, 1 for a lone sample.
    const j = fuzzNum(rand);
    const x = warpX(j, n);
    expect(Number.isFinite(x) && x >= 0 && x <= 1, `${where} warpX(${String(j)}, ${String(n)}) = ${String(x)}`).toBe(true);
  }
});

test("fuzz: autoscale/chartScale name finite positives, phase stays in the unit", () => {
  const rand = rng(SEED ^ 0xa070);
  const VALUES = [null, 0, -1, 1, 0.5, 1e308, -1e308, NaN, Infinity, -Infinity, 1e-300] as const;
  for (let i = 0; i < ITERS; i++) {
    const series: Series[] = [];
    const nSeries = Math.floor(rand() * 4);
    for (let s = 0; s < nSeries; s++) {
      const n = Math.floor(rand() * 12);
      const values: (number | null)[] = [];
      for (let j = 0; j < n; j++) values.push(rand() < 0.8 ? fuzzPick(rand, VALUES) : fuzzNum(rand));
      series.push({ label: fuzzPick(rand, TEXTPOOL), color: "#fff", values });
    }
    const floor = fuzzNum(rand);
    const where = `iter ${i} seed ${SEED} floor ${String(floor)} series ${JSON.stringify(series).slice(0, 300)}`;
    const max = autoscale(series, floor);
    expect(Number.isFinite(max) && max > 0, `${where} autoscale ${String(max)}`).toBe(true);
    // Independent restatement: the floored peak of the finite positive values.
    let peak = Number.isFinite(floor) && floor > 0 ? floor : 0;
    for (const s of series) for (const v of s.values) if (v !== null && Number.isFinite(v) && v > peak) peak = v;
    expect(max, `${where} autoscale restated`).toBe(peak > 0 ? peak : 1);
    // chartScale: finite positive passes through, everything else 0.
    const csIn = fuzzNum(rand);
    expect(chartScale(csIn), `${where} chartScale ${String(csIn)}`).toBe(Number.isFinite(csIn) && csIn > 0 ? csIn : 0);
    // Phase: always in [0,1), hostile factors hold rather than poison.
    const phase = fuzzNum(rand), dt = fuzzNum(rand), rate = fuzzNum(rand), span = fuzzNum(rand);
    const next = advancePhase(phase, dt, rate, span);
    expect(Number.isFinite(next) && next >= 0 && next < 1, `iter ${i} seed ${SEED} phase(${String(phase)}, ${String(dt)}, ${String(rate)}, ${String(span)}) = ${String(next)}`).toBe(true);
    expect(advancePhase(0.5, 0, 1, 1), `${where} zero dt holds`).toBe(0.5);
    expect(advancePhase(0.5, Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE) >= 0, `${where} overflow holds`).toBe(true);
  }
});

test("fuzz: hub/route captions never name prototype members, lampOf never reads calm for strangers", () => {
  const rand = rng(SEED ^ 0xca91);
  const LINK_OF_KNOWN: Record<string, string> = { grok: "tailcat relay", agy: "tailcat relay", ssh: "SSH", provider: "SSH" };
  for (let i = 0; i < ITERS; i++) {
    const backend = fuzzPick(rand, [...TEXTPOOL, "ssh", "grok", "agy", "provider", "ssh extra", "constructor x"] as const);
    const count = fuzzPick(rand, [0, 1, 3, -1, 1.5, NaN, Infinity, 1e308] as const);
    const where = `iter ${i} seed ${SEED} backend ${JSON.stringify(backend)} count ${String(count)}`;
    const cap = hubCaption(backend, count);
    const head = backend.split(" ")[0] ?? backend;
    const want = `${Object.hasOwn(LINK_OF_KNOWN, head) ? LINK_OF_KNOWN[head] : "link"} · ${count}`;
    expect(cap, where).toBe(want);
    expect(cap.includes("function"), `${where} no stringified function`).toBe(false);
    expect(cap.includes("[object"), `${where} no object string`).toBe(false);
    expect(cap.includes("native code"), `${where} no native source`).toBe(false);
    // routeCaption: compact form when the full caption cannot fit the width.
    const nodes = fuzzScene(rand).slice(0, 4);
    const width = fuzzNum(rand);
    const running = nodes.filter((m) => m.lamp === "running").length;
    const route = routeCaption(backend, nodes, width);
    expect(route.includes("undefined"), `${where} route no undefined`).toBe(false);
    if (!backend.includes("NaN")) expect(route.includes("NaN"), `${where} route no NaN: ${route}`).toBe(false);
    expect(route.includes("native code"), `${where} route no native source`).toBe(false);
    // With a huge width the full caption names the running count; with a
    // non-positive/NaN width the compact count form always fits the check.
    if (width === Infinity) expect(route.endsWith("running"), `${where} wide route full`).toBe(true);
    if (!(width > 0)) expect(route.startsWith(`${running}/${nodes.length}`), `${where} narrow route compact`).toBe(true);
    // lampOf: known states map exactly; anything else is caution, never idle.
    const expected: Record<string, string> = { running: "running", finished: "caution", unknown: "caution", failed: "failed", refused: "failed", stopped: "idle" };
    for (const [state, lamp] of Object.entries(expected)) expect(lampOf(state), `${where} lamp ${state}`).toBe(lamp as never);
    const stranger = fuzzPick(rand, TEXTPOOL);
    if (!(stranger in expected)) expect(lampOf(stranger), `${where} stranger ${JSON.stringify(stranger)}`).toBe("caution");
  }
  // The prototype defect, pinned: backend `constructor` reads as plain link.
  expect(hubCaption("constructor", 1)).toBe("link · 1");
  expect(hubCaption("__proto__", 2)).toBe("link · 2");
  expect(hubCaption("toString", 5)).toBe("link · 5");
});

function fuzzEntry(rand: () => number, id: string): FleetEntry {
  return { id, name: fuzzPick(rand, TEXTPOOL), machine: fuzzPick(rand, ["running", "failed", "stopped", "finished", "unknown", "bogus", ""] as const) };
}

test("fuzz: diffFleet names only real changes, NFC-folded ids count once, no event names a phantom", () => {
  const rand = rng(SEED ^ 0xd1ff);
  const IDS = ["a", "b", "café", "cafe\u0301", "", "x\u{1F600}", "constructor"] as const;
  for (let i = 0; i < ITERS; i++) {
    const prev = rand() < 0.15 ? null : Array.from({ length: Math.floor(rand() * 5) }, () => fuzzEntry(rand, fuzzPick(rand, IDS)));
    const cur = Array.from({ length: Math.floor(rand() * 5) }, () => fuzzEntry(rand, fuzzPick(rand, IDS)));
    const where = `iter ${i} seed ${SEED} prev ${JSON.stringify(prev)} cur ${JSON.stringify(cur)}`;
    let events: ReturnType<typeof diffFleet>;
    try {
      events = diffFleet(prev, cur);
    } catch (e) {
      throw new Error(`${where} threw: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    if (prev === null) {
      expect(events.length, `${where} first poll silent`).toBe(0);
      continue;
    }
    // Independent restatement of the consume-as-you-go walk: each cur entry
    // consumes its prev match (duplicate cur ids therefore see the first as
    // present, later ones as appeared), and a change is a lamp change only —
    // a rename with the same lamp is not an event.
    const prevById = new Map<string, FleetEntry>();
    for (const m of prev) prevById.set(m.id.normalize("NFC"), m);
    const curById = new Map<string, FleetEntry>();
    for (const m of cur) curById.set(m.id.normalize("NFC"), m);
    const curFirst = new Map<string, FleetEntry>();
    for (const m of cur) if (!curFirst.has(m.id.normalize("NFC"))) curFirst.set(m.id.normalize("NFC"), m);
    const remaining = new Map<string, FleetEntry>();
    for (const m of prev) remaining.set(m.id.normalize("NFC"), m); // last prev write wins
    let wantChanged = 0, wantAppeared = 0;
    const seenCur = new Set<string>();
    for (const m of cur) {
      const key = m.id.normalize("NFC");
      const was = remaining.get(key);
      if (!was) wantAppeared++;
      else if (lampOf(was.machine) !== lampOf(m.machine)) wantChanged++;
      remaining.delete(key);
      seenCur.add(key);
    }
    const wantGone = remaining.size;
    void seenCur;
    const count = (k: string): number => events.filter((e) => e.kind === k).length;
    expect(count("changed"), `${where} changed count`).toBe(wantChanged);
    expect(count("appeared"), `${where} appeared count`).toBe(wantAppeared);
    expect(count("disappeared"), `${where} disappeared count`).toBe(wantGone);
    for (const e of events) {
      const folded = e.id.normalize("NFC");
      if (e.kind === "changed") {
        const was = prevById.get(folded), now = curFirst.get(folded);
        expect(was && now, `${where} changed names both polls`).toBeTruthy();
        expect(lampOf(was?.machine ?? "") !== lampOf(now?.machine ?? ""), `${where} changed is a lamp change`).toBe(true);
        expect(e.from, `${where} changed from`).toBe(lampOf(was?.machine ?? ""));
        expect(e.to, `${where} changed to`).toBe(lampOf(now?.machine ?? ""));
      } else if (e.kind === "appeared") {
        // Appeared: in cur, and not unconsumed in prev at its turn — with
        // duplicate cur ids a later duplicate appears while the id is in prev.
        expect(curById.has(folded), `${where} appeared names a cur id`).toBe(true);
      } else {
        expect(prevById.has(folded) && !curById.has(folded), `${where} disappeared only in prev`).toBe(true);
      }
      const text = describe(e);
      expect(text.includes("undefined"), `${where} describe no undefined: ${text}`).toBe(false);
      expect(typeof needsAttention(e), `${where} attention flag`).toBe("boolean");
    }
    // describe/needsAttention only ever read the event's own fields.

  }
});

test("fuzz: troubles survives hostile health readings and only fires on real thresholds", () => {
  const rand = rng(SEED ^ 0x7b1e);
  const numOrNull = (): number | null => (rand() < 0.25 ? null : fuzzNum(rand));
  for (let i = 0; i < ITERS; i++) {
    const fs = Array.from({ length: Math.floor(rand() * 4) }, () => ({
      mount: fuzzPick(rand, TEXTPOOL),
      sizeKiB: fuzzNum(rand),
      usedKiB: fuzzNum(rand),
    }));
    const psi = numOrNull();
    const oom = numOrNull();
    const prevOom = numOrNull();
    const where = `iter ${i} seed ${SEED} fs ${JSON.stringify(fs)} psi ${String(psi)} oom ${String(oom)} prev ${String(prevOom)}`;
    let out: Map<string, string>;
    try {
      out = troubles({ fs, psiMemory: psi, oomKills: oom }, prevOom);
    } catch (e) {
      throw new Error(`${where} threw: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    for (const [key, msg] of out) {
      expect(typeof key === "string" && key.length > 0, `${where} key`).toBe(true);
      expect(msg.includes("undefined"), `${where} msg no undefined: ${msg}`).toBe(false);
      // (A mount literally named "NaN" legitimately prints NaN; the percent
      // checks below pin the numeric part instead.)
      if (!key.includes("NaN")) expect(msg.includes("NaN"), `${where} msg no NaN: ${msg}`).toBe(false);
      if (!key.includes("Infinity")) expect(msg.includes("Infinity"), `${where} msg no Infinity: ${msg}`).toBe(false);
      // A disk-full key names a real mount past its threshold.
      if (key.startsWith("disk:")) {
        const mount = key.slice("disk:".length);
        // Key folds NFC: match on the folded mount; any entry past threshold fires it.
        const entry = fs.find((f) => f.mount.normalize("NFC") === mount && Number.isFinite(f.sizeKiB) && Number.isFinite(f.usedKiB) && f.sizeKiB > 0 && f.usedKiB / f.sizeKiB >= 0.9);
        expect(entry, `${where} disk key ${key} names a finite mount past threshold`).toBeTruthy();
      }
    }
    // OOM fires only on a real increase over a finite previous count.
    const oomFired = [...out.keys()].some((k) => k.includes("oom"));
    if (oomFired) {
      expect(typeof oom === "number" && typeof prevOom === "number" && Number.isFinite(oom) && Number.isFinite(prevOom) && oom > prevOom, `${where} oom is a real increase`).toBe(true);
    }
  }
});

/**
 * Seeded fuzzing for the geometry both renderers draw (`web/viz/flow.ts`,
 * `web/viz/trace.ts`, `web/viz/model.ts`) and the fleet-diff/alert model
 * (`web/alerts.ts`): placement (`layout`/`pickMachine`/`stepMachine`/`stepRow`),
 * the scale of the map (`ceiling`), its picture (`picture`), chart traces
 * (`runs`/`trace`), axis scaling (`autoscale`/`chartScale`), phase advance
 * (`advancePhase`), route names (`linkOf` in `web/lanes.ts`: backend names are
 * remote text), lamp mapping (`lampOf`: machine states are remote text), and
 * fleet change events (`diffFleet`/`troubles`/`needsAttention`/`describe`).
 * Inputs are the values every render consumes (`MachineNode`s built from a fleet
 * poll, chart `Series` from `TelemetryHistory.charts()`, `FleetEntry`s from
 * successive polls), mutated with hostile numbers (non-finite, negative, past
 * the double limit), hostile strings (empty, astral, combining,
 * prototype-shaped, huge), hostile sizes (0, negative, huge, non-finite), and
 * duplicate ids (last write wins, by design). Invariants restate the
 * documented geometry independently: finite scenes at finite sizes place
 * finite marks inside the canvas, picks and steps only ever name placed ids,
 * every polygon is finite and inside the map, a chart point lies in its plot
 * and a missing sample draws nothing, a series maximum is finite-positive,
 * route names never name an inherited prototype member, and fleet events only
 * name real changes. Set FUZZ_SEED / FUZZ_ITERS to replay.
 */
import { expect, test } from "bun:test";
import { linkOf } from "../web/lanes.ts";
import { advancePhase, ceiling, layout, picture, pickMachine, stepMachine, stepRow, type Group, type Shape } from "../web/viz/flow.ts";
import { autoscale, chartScale, HISTORY, lampOf, type MachineNode, type Series } from "../web/viz/model.ts";
import { runs, spanOf, trace } from "../web/viz/trace.ts";
import { describe, diffFleet, needsAttention, troubles, type FleetEntry } from "../web/alerts.ts";
import { fuzzEnv, fuzzIters, pick as fuzzPick, rng } from "./fixtures/fuzz-harness.ts";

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
    rate: rand() < 0.3 ? null : rand() < 0.5 ? rand() * 1000 : fuzzNum(rand),
    flight: rand() < 0.5 ? null : fuzzNum(rand),
  };
}
const byBackend = (items: MachineNode[]): Group[] =>
  [...Map.groupBy(items, (m) => m.backend)].map(([name, machines]) => ({ name, machines, chars: name.length, caption: 14 }));
const finiteShapes = (shapes: Shape[]): boolean => shapes.every((s) => s.p.length >= 6 && s.p.length % 2 === 0 && s.p.every(Number.isFinite));
function fuzzScene(rand: () => number): MachineNode[] {
  const n = Math.floor(rand() * 8);
  const items: MachineNode[] = [];
  for (let i = 0; i < n; i++) items.push(fuzzNode(rand, fuzzPick(rand, TEXTPOOL) || `id-${i}`));
  return items;
}
const finitePt = (p: { x: number; y: number }): boolean => Number.isFinite(p.x) && Number.isFinite(p.y);

test("fuzz: layout of a finite scene at a finite size places finite marks, picks/steps only name placed ids", () => {
  const rand = rng(SEED ^ 0x1a07);
  for (let i = 0; i < ITERS; i++) {
    const items = fuzzScene(rand);
    const w = 1 + Math.floor(rand() * 2000);
    const h = 1 + Math.floor(rand() * 1200);
    const text = fuzzPick(rand, [1, 1, 1.25, 2]);
    const own = rand() < 0.5;
    const where = `iter ${i} seed ${SEED} w ${w} h ${h} text ${text} own ${own} items ${JSON.stringify(items).slice(0, 300)}`;
    const groups = byBackend(items);
    let L: ReturnType<typeof layout>;
    try {
      L = layout(groups, w, h, text, own);
    } catch (e) {
      throw new Error(`${where} threw: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    const uniqueIds = new Set(items.map((m) => m.id));
    expect(L.machines.size, `${where} every unique id placed`).toBe(uniqueIds.size);
    for (const [id, pt] of L.machines) {
      expect(uniqueIds.has(id), `${where} placed id ${JSON.stringify(id)}`).toBe(true);
      expect(finitePt(pt), `${where} finite mark ${JSON.stringify(id)} ${JSON.stringify(pt)}`).toBe(true);
      expect(pt.x > 0 && pt.x < w && pt.y > 0 && pt.y < h, `${where} inside ${JSON.stringify(id)} ${JSON.stringify(pt)}`).toBe(true);
    }
    // The stations are the groups it was given, in order, holding the graph's own nodes.
    expect(L.stations.map((s) => s.name), `${where} stations`).toEqual(groups.map((g) => g.name));
    for (const [k, s] of L.stations.entries()) {
      expect(finitePt(s), `${where} finite station`).toBe(true);
      expect(s.machines, `${where} members`).toBe(groups[k]?.machines as MachineNode[]);
      expect(s.rows.flatMap((r) => r.machines), `${where} every member on a row`).toEqual(s.machines);
    }
    for (const v of [L.pitch, L.climb, L.block, L.mark, L.fin, L.hub]) expect(Number.isFinite(v) && v > 0, `${where} sizes ${JSON.stringify({ ...L, stations: 0, machines: 0 })}`).toBe(true);
    expect(Number.isFinite(L.reach) && L.reach >= 0 && L.reach <= L.climb, `${where} reach ${L.reach}`).toBe(true);
    // Picks only name placed ids; the centre of a mark hits its own machine.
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
      for (const dir of [1, -1] as const) {
        const next = stepRow(L, anchor as string | null, dir);
        expect(next === null ? !ids.length : L.machines.has(next), `${where} row step ${JSON.stringify(anchor)} dir ${dir}`).toBe(true);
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
    // Hostile sizes must not throw (a throw here would take the frame down).
    const hw = fuzzNum(rand), hh = fuzzNum(rand);
    let hostile: ReturnType<typeof layout>;
    try {
      hostile = layout(groups, hw, hh, text, own);
    } catch (e) {
      throw new Error(`${where} hostile ${String(hw)}x${String(hh)} threw: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    expect(hostile.machines.size, `${where} hostile still places every id`).toBe(uniqueIds.size);
    expect(pickMachine(hostile, 0, 0) === null || hostile.machines.has(pickMachine(hostile, 0, 0) as string), `${where} hostile pick`).toBe(true);
  }
});

test("fuzz: the picture of any fleet is finite polygons, its scale holds every rate, and its climbs stay on the map", () => {
  const rand = rng(SEED ^ 0x11c);
  for (let i = 0; i < ITERS; i++) {
    const items = fuzzScene(rand);
    const w = 20 + Math.floor(rand() * 2000), h = 20 + Math.floor(rand() * 1200);
    const L = layout(byBackend(items), w, h, 1, rand() < 0.5);
    const selected = rand() < 0.3 ? null : fuzzPick(rand, [...TEXTPOOL, ...items.map((m) => m.id)]);
    const traced = rand() < 0.5 ? null : fuzzPick(rand, [...TEXTPOOL, ...items.map((m) => m.id)]);
    const where = `iter ${i} seed ${SEED} ${w}x${h} selected ${JSON.stringify(selected)} traced ${JSON.stringify(traced)} items ${JSON.stringify(items).slice(0, 400)}`;
    let p: ReturnType<typeof picture>;
    try {
      p = picture(L, { selected }, traced);
    } catch (e) {
      throw new Error(`${where} threw: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    expect(finiteShapes([...p.under, ...p.climbs, ...p.tops, ...p.over]), `${where} finite`).toBe(true);
    // Independent restatement: a rate counts when it is finite and not negative.
    const rates = items.flatMap((m) => (typeof m.rate === "number" && Number.isFinite(m.rate) && m.rate >= 0 ? [m.rate] : []));
    const top = Math.max(0, ...rates);
    const full = ceiling(L);
    expect(top > 0 ? Number.isFinite(full) && full >= top && full <= top * 2.5 + Number.MIN_VALUE * 4 : full === 0, `${where} scale ${full} for ${top}`).toBe(true);
    expect(p.tops.length, `${where} a reading each`).toBe(rates.length);
    expect(p.climbs.length <= rates.length, `${where} no climb without a rate`).toBe(true);
    const xs = [...p.climbs, ...p.tops].flatMap((s) => s.p.filter((_, k) => k % 2 === 0));
    const ys = [...p.climbs, ...p.tops].flatMap((s) => s.p.filter((_, k) => k % 2 === 1));
    if (xs.length) expect(Math.max(...xs) <= w + 0.5 && Math.min(...ys) >= -0.5 && Math.max(...ys) <= h + 3, `${where} climbs inside`).toBe(true);
    for (const t of p.traffic) expect(Number.isSafeInteger(t.n) && t.n > 0 && t.n <= L.reach && t.share >= 0 && t.share <= 1, `${where} traffic ${JSON.stringify(t)}`).toBe(true);
    for (const r of p.routes) expect(r.points.every(finitePt) && Number.isFinite(r.w), `${where} route`).toBe(true);
    // The same id twice in a poll gives two nodes at one place: a route each.
    expect(p.routes.filter((r) => r.selected).length, `${where} selected route`).toBe(items.filter((m) => m.id === selected).length);
  }
});

test("fuzz: a trace stays in its plot, keeps gaps, and spaces samples evenly up to the right edge", () => {
  const rand = rng(SEED ^ 0xa127);
  for (let i = 0; i < ITERS; i++) {
    const plot = { x: rand() * 100, y: rand() * 100, w: 1 + rand() * 900, h: 1 + rand() * 200 };
    const n = fuzzPick(rand, [0, 1, 2, 3, 12, 30, 31, 60, 149, HISTORY, HISTORY + 1, 400] as const);
    const values = Array.from({ length: n }, (): number | null => (rand() < 0.2 ? null : rand() < 0.5 ? rand() * 100 : fuzzNum(rand)));
    const max = rand() < 0.7 ? 100 : fuzzNum(rand);
    const where = `iter ${i} seed ${SEED} n ${n} max ${String(max)} plot ${JSON.stringify(plot)} values ${JSON.stringify(values).slice(0, 200)}`;
    const all = runs(values, max, plot);
    const drawable = chartScale(max) > 0;
    const present = values.map((v) => v !== null && Number.isFinite(v));
    expect(all.reduce((sum, r) => sum + r.length, 0), `${where} one point per sample`).toBe(drawable ? present.filter(Boolean).length : 0);
    expect(all.length, `${where} one run between gaps`).toBe(drawable ? present.filter((v, j) => v && !present[j - 1]).length : 0);
    const step = plot.w / Math.max(1, spanOf(n) - 1);
    for (const run of all) for (const [k, p] of run.entries()) {
      expect(p.x >= plot.x - 1e-6 && p.x <= plot.x + plot.w + 1e-6 && p.y >= plot.y - 1e-6 && p.y <= plot.y + plot.h + 1e-6, `${where} inside ${JSON.stringify(p)}`).toBe(true);
      if (k) expect(p.x - (run[k - 1]?.x ?? NaN), `${where} even`).toBeCloseTo(step, 6);
    }
    if (drawable && present.at(-1)) expect(all.at(-1)?.at(-1)?.x, `${where} newest at the scale`).toBeCloseTo(plot.x + plot.w, 6);
    const stepS = fuzzPick(rand, [0.5, 1, 2, 10, 3600, 0, 1e9]);
    const drawn = trace({ key: "cpu", max, series: [{ label: "", color: "#112233", values }, { label: "", color: "#445566", values: values.toReversed() }] }, plot, stepS);
    expect(finiteShapes([...drawn.fills, ...drawn.marks]), `${where} finite every ${stepS}s`).toBe(true);
    expect(drawn.fills.length, `${where} a bounded grid`).toBeLessThanOrEqual(all.length + 5 + 5);
    expect(drawn.lines.every((l) => l.points.length > 1), `${where} a line has two ends`).toBe(true);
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
    // Independent restatement: the first power of two at or above the floored peak of the finite positive values.
    let peak = Number.isFinite(floor) && floor > 0 ? floor : 0;
    for (const s of series) for (const v of s.values) if (v !== null && Number.isFinite(v) && v > peak) peak = v;
    let round = 1;
    while (round < peak) round *= 2;
    while (peak > 0 && Number.isFinite(round) && round / 2 >= peak) round /= 2;
    expect(max, `${where} autoscale restated`).toBe(peak > 0 ? (Number.isFinite(round) ? round : peak) : 1);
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

test("fuzz: route names never name prototype members, lampOf never reads calm for strangers", () => {
  const rand = rng(SEED ^ 0xca91);
  const LINK_OF_KNOWN: Record<string, string> = { grok: "tailcat relay", agy: "tailcat relay", ssh: "SSH", provider: "SSH" };
  for (let i = 0; i < ITERS; i++) {
    const backend = fuzzPick(rand, [...TEXTPOOL, "ssh", "grok", "agy", "provider", "ssh extra", "constructor x"] as const);
    const where = `iter ${i} seed ${SEED} backend ${JSON.stringify(backend)}`;
    const head = backend.split(" ")[0] ?? backend;
    expect(linkOf(backend), where).toBe(Object.hasOwn(LINK_OF_KNOWN, head) ? LINK_OF_KNOWN[head] as string : "link");
    // lampOf: known states map exactly; anything else is caution, never idle.
    const expected: Record<string, string> = { running: "running", finished: "caution", unknown: "caution", failed: "failed", refused: "failed", stopped: "idle" };
    for (const [state, lamp] of Object.entries(expected)) expect(lampOf(state), `${where} lamp ${state}`).toBe(lamp as never);
    const stranger = fuzzPick(rand, TEXTPOOL);
    if (!(stranger in expected)) expect(lampOf(stranger), `${where} stranger ${JSON.stringify(stranger)}`).toBe("caution");
  }
  // The prototype defect, pinned: backend `constructor` reads as a plain link.
  for (const name of ["constructor", "__proto__", "toString"]) expect(linkOf(name)).toBe("link");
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
        expect(e.from, `${where} changed from`).toBe(was?.machine ?? "");
        expect(e.to, `${where} changed to`).toBe(now?.machine ?? "");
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

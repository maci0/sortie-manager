/** Geometry of the fleet map, for both renderers and for the buttons over them (`lanes.ts`): in `model.ts` it would be part of the first load. */
import { defined } from "../../defined.ts";
import { COLORS, LAMP_COLOR, type Graph, type Lamp, type MachineNode } from "./model.ts";

export type Point = { x: number; y: number };
/** `chars`, `caption` and `short` count the letters of the name, of the line under it, and of what stands beside it where there is no such line. A station takes the room they need, up to twice its least width. */
export type Group = { name: string; machines: MachineNode[]; chars?: number; caption?: number; short?: number };

/** Rise over run of the edge of the mark, about 52 degrees: every turn of a route. */
export const SWEEP: number = 14 / 11;

/**
 * How much one machine shows, largest first: `lines` of text under its airway. The other figures are
 * the least pixels at the usual text size: width of a machine and of a station's name, height above
 * and below the airway. `best` is the width and height a machine looks best at, `most` the highest climb,
 * `char` the width of a letter in a station's name.
 */
const LEVELS = [
  { lines: 3, char: 8.6, pitch: 112, station: 118, climb: 44, block: 70, best: [150, 160], most: 170, fin: [14, 28], mark: 5.5, hub: 11 },
  { lines: 2, char: 7.6, pitch: 84, station: 108, climb: 32, block: 45, best: [110, 96], most: 96, fin: [10, 18], mark: 5, hub: 9 },
  { lines: 1, char: 7.6, pitch: 60, station: 100, climb: 24, block: 26, best: [84, 66], most: 64, fin: [7, 14], mark: 4.5, hub: 7 },
  { lines: 0, char: 7.6, pitch: 9, station: 92, climb: 16, block: 9, best: [20, 56], most: 96, fin: [2.5, 9], mark: 3.5, hub: 5.5 },
] as const;
const PAD_X_PX = 16;
const PAD_Y_PX = 8;
/** Width of a letter in the small text beside or under a station's name. */
export const CHAR_PX = 6.2;

/** Widths of the letters of the page's font in hundredths of its size; 65 for the digits and all others of the alphabet. */
const LETTERS = new Map(Object.entries({ 25: "'|,;", 35: ".:Iij!l ", 45: '"frt()-J[s', 55: "=]cza$*/?FLS\\_`ekvxy", 60: "+CEKPTYZbdghnopqu}", 78: "&HUN^w~OQ…", 95: "#%MmW@" }).flatMap(([w, all]) => [...all].map((c) => [c, Number(w)] as const)));
/** The width of `label` in letters `px` high. A letter outside the alphabets of Europe counts as a square. */
export const widthOf = (label: string, px: number): number => [...label].reduce((sum, c) => sum + (LETTERS.get(c) ?? (c < "\u1100" ? 65 : 100)), 0) * px / 100;

/** A machine: `x`, `y` is the centre of its state mark on the airway, `left` the left edge of its cell. */
export type Spot = Point & { left: number };
/** One airway of a station: from `x`, where it leaves the station or its trunk, to `end`. */
export type Row = { x: number; y: number; end: number; machines: MachineNode[] };
export type Station = Point & { name: string; width: number; rows: Row[]; machines: MachineNode[] };
export type Layout = {
  w: number;
  h: number;
  /** Text size over the usual one. */
  text: number;
  /** Lines of text under a machine: 3 to 0. */
  lines: number;
  /** Width of a letter in a station's name, at the usual text size. */
  char: number;
  pitch: number;
  /** Height of a machine above its airway and below it. */
  climb: number;
  block: number;
  /** Full height of the scale: `ceiling()` stands there. */
  reach: number;
  fin: number;
  mark: number;
  hub: number;
  stations: Station[];
  machines: Map<string, Spot>;
};

/**
 * Printing sends no resize, and the pictures are placed in pixels: `host` takes the size that the print
 * rules of `branches.css` give it, and `draw` runs, before the page is laid out for paper. Returns the end of it.
 */
export function onPaper(host: HTMLElement, draw: () => void, height = ""): () => void {
  const size = (width: string, tall: string, flex: string) => () => {
    Object.assign(host.style, { width, height: tall, flex });
    draw();
  };
  const before = size("42rem", height, "none");
  const after = size("", "", "");
  addEventListener("beforeprint", before);
  addEventListener("afterprint", after);
  return () => {
    removeEventListener("beforeprint", before);
    removeEventListener("afterprint", after);
  };
}

/** The browser's text size over the usual 16 px, which the names on the map follow. */
export function textScale(): number {
  const scale = typeof getComputedStyle === "function" ? parseFloat(getComputedStyle(document.documentElement).fontSize) / 16 : 1;
  return scale > 0 && Number.isFinite(scale) ? scale : 1;
}

type Seat = { row: number; col: number };
/** Groups on rows of `cols` cells, the first `station` of each group for its name: a group takes the first row with room for all of it, else rows of its own. */
function seat(sizes: number[], cols: number, station: number, gap: number, own: boolean): { rows: number; seats: Seat[] } | null {
  const run = cols - station;
  if (run < 1) return null;
  const used: number[] = [];
  const seats = sizes.map((n): Seat => {
    const row = own ? -1 : used.findIndex((u) => u + station + n <= cols);
    if (row >= 0) {
      const col = defined(used[row]);
      used[row] = col + station + n + gap;
      return { row, col };
    }
    const full = Math.ceil(n / run) - 1;
    for (let i = 0; i < full; i++) used.push(cols);
    used.push(station + n - full * run + gap);
    return { row: used.length - 1 - full, col: 0 };
  });
  return { rows: used.length, seats };
}

/**
 * Every machine inside `wIn` by `hIn` CSS pixels, however many there are: the most text per machine that
 * fits, then the shape of cell closest to the best one. `own` gives each station a row of its own, unless
 * names have room only where stations share one. `still`: no machine here will report a rate to climb by.
 */
export function layout(groups: Group[], wIn: number, hIn: number, text = 1, own = false, still = false): Layout {
  // `NaN <= 0` is false: a range check alone would let a non-finite size through to every point.
  const w = Number.isFinite(wIn) ? Math.max(1, wIn) : 1;
  const h = Number.isFinite(hIn) ? Math.max(1, hIn) : 1;
  const padX = Math.min(PAD_X_PX, w / 20);
  const padY = Math.min(PAD_Y_PX, h / 20);
  const width = w - 2 * padX;
  const height = h - 2 * padY;
  const sizes = groups.map((g) => g.machines.length);
  type Fit = { level: (typeof LEVELS)[number]; cols: number; rows: number; station: number; seats: Seat[]; score: number };
  let fit: Fit | undefined;
  const look = (level: (typeof LEVELS)[number], stationPx: number, pitchPx: number, lanePx: number, own: boolean) => {
    const most = Math.floor(width / pitchPx);
    const gap = (cols: number) => (level.lines ? 0 : Math.ceil((12 * text * cols) / width));
    let cols = Math.min(2, most);
    // From many rows to one: each needs more columns than the last, so the search goes on from there.
    for (let rows = Math.min(400, Math.floor(height / lanePx)); rows >= (own ? sizes.length || 1 : 1); rows--) {
      let seated: ReturnType<typeof seat> = null;
      let station = 1;
      for (; cols <= most; cols++) {
        station = Math.max(1, Math.ceil((stationPx * cols) / width));
        seated = seat(sizes, cols, station, gap(cols), own);
        if (seated && seated.rows <= rows) break;
      }
      if (cols > most || !seated) return;
      const score = Math.min(width / cols / level.best[0], height / seated.rows / level.best[1]);
      if (!fit || score > fit.score) fit = { level, cols, rows: seated.rows, station, seats: seated.seats, score };
      rows = Math.min(rows, seated.rows);
    }
  };
  /** Width of the widest station with nothing cut. */
  const whole = (level: (typeof LEVELS)[number]) => level.hub * 2 + 10 + Math.max(0, ...groups.map((g) => (level.lines < 2
    ? (g.chars ?? 0) * level.char + ((g.short ?? 5) + 1) * CHAR_PX : Math.max((g.chars ?? 0) * level.char, (g.caption ?? 0) * CHAR_PX))));
  // Before names go, the station gives up a third of its room: a narrow page with large text has no more room.
  for (const alone of own ? [true, false] : [false]) for (const level of alone ? LEVELS.slice(0, 3) : LEVELS) for (const px of [Math.max(level.station, Math.min(level.station * 2, whole(level))), level.station, ...(level.lines === 1 && text > 1 ? [level.station * 0.65] : [])]) {
    if (!fit) look(level, px * text, level.pitch * text, (level.climb + level.block) * text, alone);
  }
  const marks = defined(LEVELS[3]);
  // More stations than names have room for: cut the names, then the cells.
  for (const cut of [0.6, 0.35, 0.15, 0]) if (!fit) look(marks, marks.station * text * cut, Math.max(0.5, marks.pitch * cut), Math.max(0.5, 20 * cut), false);
  const machines = new Map<string, Spot>();
  const stations: Station[] = [];
  // Not even dots fit: one row, as narrow as it takes.
  let next = 0;
  const { level, cols, rows, station, seats } = (fit as Fit | undefined) ?? { level: marks, seats: sizes.map((n) => ({ row: 0, col: (next += n + 1) - n - 1 })), rows: 1, station: 1, cols: next };
  // The last climb leans past its own cell: narrow cells leave it room.
  const pitch = (width - (level.lines ? 0 : Math.min(34 * text, width / 12))) / Math.max(cols, 1);
  const lane = Math.min(height / Math.max(rows, 1), ((still ? level.climb : level.most) + level.block) * text);
  const small = Math.min(1, lane / ((level.climb + level.block) * text));
  const block = level.block * text * small;
  const climb = lane - block;
  const mark = Math.max(0.5, Math.min(level.mark, pitch * 0.32, lane * 0.3));
  const fin = Math.max(1, Math.min(level.fin[1], Math.max(Math.min(level.fin[0], pitch * 0.3), pitch * 0.15)));
  const hub = Math.max(1, Math.min(level.hub, lane * 0.3, pitch * station * 0.3));
  const top = (h - lane * rows) / 2 + climb;
  let last = 0;
  groups.forEach((g, i) => {
    const { row, col } = defined(seats[i]);
    const run = Math.max(1, cols - station);
    const x = padX + col * pitch;
    const s: Station = { name: g.name, machines: g.machines, x: x + hub, y: top + row * lane, width: station * pitch, rows: [] };
    g.machines.forEach((m, k) => {
      const r = col ? 0 : Math.floor(k / run);
      const cell = (col ? k : k % run) + station;
      const y = s.y + r * lane;
      const left = x + cell * pitch;
      const at = { x: left + Math.min(mark, pitch / 2), y, left };
      machines.set(m.id, at);
      last = Math.max(last, foot(at, mark) + fin);
      let airway = s.rows[r];
      if (!airway) s.rows.push(airway = { x: s.x, y, end: at.x, machines: [] });
      airway.end = at.x;
      airway.machines.push(m);
    });
    stations.push(s);
  });
  // The climb leans to the right: the last column's stays inside the map.
  const reach = Math.max(0, Math.min(climb - Math.min(10 * text, climb * 0.3), (w - 2 - last) * SWEEP));
  return { w, h, text, lines: level.lines, char: level.char, pitch, climb, block, reach, fin, mark, hub, stations, machines };
}

/** Left end of a machine's climb, beside its mark. */
const foot = (at: Spot, mark: number): number => at.x + mark + Math.min(3, mark * 0.6);

/** A machine's rate, where it has one that can be drawn. */
export const rateOf = (m: MachineNode): number | null => (typeof m.rate === "number" && Number.isFinite(m.rate) && m.rate >= 0 ? m.rate : null);

/** The fastest machine on the map; the first of equals. Null when no machine reports a rate above zero. */
export function fastest(L: Layout): MachineNode | null {
  let best: MachineNode | null = null;
  for (const s of L.stations) for (const m of s.machines) if ((rateOf(m) ?? 0) > (best ? rateOf(best) ?? 0 : 0)) best = m;
  return best;
}

const STEPS = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
/** What the full height of a climb stands for: the next round figure at or above the fastest rate. 0 with no rate to draw. */
export function ceiling(L: Layout): number {
  const top = fastest(L);
  const peak = top ? defined(rateOf(top)) : 0;
  const unit = 10 ** Math.floor(Math.log10(peak));
  // A rate near the end of the number range has no round figure above it.
  return peak > 0 ? STEPS.map((s) => s * unit).find((s) => s >= peak && Number.isFinite(s)) ?? peak : 0;
}

/** Shares of the full height that have a line and a figure: half of it too where the figure clears the station's name. */
export const scaleLines = (L: Layout): number[] => (L.reach < 20 * L.text ? [] : L.reach < 124 * L.text ? [1] : [1, 0.5]);

/** The machine under (x, y): its cell, which leans at the sweep above the airway as the climb does. */
export function pickMachine(L: Layout, x: number, y: number): string | null {
  for (const [id, at] of L.machines) {
    const up = at.y - y;
    if (up > L.climb || up <= -L.block) continue;
    const from = x - Math.max(0, up) / SWEEP - at.left;
    if (from >= 0 && from < L.pitch) return id;
  }
  return null;
}

/** Machine `steps` away from `current` in layout order (wraps); null when there are no machines. */
export function stepMachine(L: Pick<Layout, "machines">, current: string | null, steps: number): string | null {
  const ids = [...L.machines.keys()];
  if (!ids.length) return null;
  // Whole steps only: a fractional count truncates, NaN holds position, and a count past the
  // safe-integer range, whose low bits are lost, steps as one in its sign's direction.
  const n = Number.isSafeInteger(steps) ? steps : Number.isNaN(steps) ? 0 : Number.isFinite(steps) && Math.trunc(steps) === 0 ? 0 : steps < 0 ? -1 : 1;
  const at = current ? ids.indexOf(current) : -1;
  // No position to hold (absent current, NaN step): the first machine, or the last stepping back.
  if (at < 0 && n === 0) return ids[0] ?? null;
  // Double modulo: JS `%` keeps the dividend's sign, so a step back past the start needs the second wrap.
  const next = at < 0 ? (n < 0 ? ids.length - 1 : 0) : ((at + n) % ids.length + ids.length) % ids.length;
  return ids[next] ?? null;
}

/** The machine nearest above (-1) or below (1) `current`; with none there, the previous or next one. */
export function stepRow(L: Pick<Layout, "machines">, current: string | null, dir: 1 | -1): string | null {
  const from = current === null ? undefined : L.machines.get(current);
  let best: string | null = null;
  let near = Infinity;
  if (from) for (const [id, at] of L.machines) {
    const dy = (at.y - from.y) * dir;
    if (dy < 0.5) continue;
    const far = dy * 1e4 + Math.abs(at.x - from.x); // the next row first, then the nearest in it
    if (far < near) { near = far; best = id; }
  }
  return best ?? stepMachine(L, current, dir);
}

/** `hex` at `share` over `under`, as one opaque color: the GPU blends in linear light, the canvas in sRGB. */
export function mix(hex: string, share: number, under: string = COLORS.night): string {
  const at = (s: string, i: number) => Number.parseInt(s.slice(i, i + 2), 16);
  return `#${[1, 3, 5].map((i) => Math.round(at(hex, i) * share + at(under, i) * (1 - share)).toString(16).padStart(2, "0")).join("")}`;
}

/** Rates stand in the color of a reading, premixed: 3:1 on the map. The fastest is brighter, the selected route-colored. */
export const FIN: string = mix(COLORS.cyan, 0.46);
export const FIN_TOP: string = mix(COLORS.cyan, 0.8);
export const FIN_ROUTE: string = mix(COLORS.route, 0.78);
export const FIN_TRACED: string = mix(COLORS.route, 0.5);

/** One filled polygon, y down: convex, or with `strip` a band of left and right points in turn. `d` is its depth, which only the GPU map draws. */
export type Shape = { c: string; p: number[]; d?: number; strip?: true };
/** Reviews in flight on one climb: `n` marks between `a` and `b`, each `w` wide. `share` is the machine's rate over the full height. */
export type Traffic = { a: Point; b: Point; w: number; n: number; share: number };
export type Picture = {
  /** Painted in the order of these fields: airways and scale, climbs, their top edges, reviews, lit routes, marks. */
  under: Shape[];
  climbs: Shape[];
  tops: Shape[];
  traffic: Traffic[];
  /** The way from a station to the selected machine, then to the traced one: each goes on up the machine's climb. */
  routes: { points: Point[]; w: number; selected: boolean }[];
  over: Shape[];
};

const box = (c: string, x0: number, y0: number, x1: number, y1: number): Shape => ({ c, p: [x0, y0, x1, y0, x1, y1, x0, y1] });
/** A line of whole pixels, so its edges stay sharp. */
const line = (c: string, x0: number, x1: number, y: number, w: number): Shape => box(c, x0, Math.round(y) - Math.floor(w / 2), x1, Math.round(y) - Math.floor(w / 2) + w);
const round = (c: string, x: number, y: number, r: number, sides = 28, turn = 0): Shape => ({
  c, p: Array.from({ length: sides }, (_, i) => turn + (i * 2 * Math.PI) / sides).flatMap((a) => [x + r * Math.cos(a), y + r * Math.sin(a)]),
});

/** The four states, by shape and color: disc, open ring, diamond, bar. What needs a look is larger. */
export function stateMark(lamp: Lamp, x: number, y: number, r: number): Shape[] {
  const c = LAMP_COLOR[lamp];
  const ring = Math.min(2, r * 0.45);
  if (lamp === "caution") return [round(c, x, y, r * 1.15), round(COLORS.night, x, y, r * 1.15 - ring)];
  if (lamp === "failed") return [round(c, x, y, r * 1.5, 4)];
  if (lamp === "idle") return [box(c, x - r, y - r * 0.3, x + r, y + r * 0.3)];
  return [round(c, x, y, r * 0.9)];
}

/** `points` as one band `w` wide with mitred corners. */
export function band(points: Point[], w: number): number[] {
  const p: number[] = [];
  const unit = (a: Point, b: Point): Point => {
    const l = Math.hypot(b.x - a.x, b.y - a.y);
    return l > 0 && Number.isFinite(l) ? { x: (b.x - a.x) / l, y: (b.y - a.y) / l } : { x: 1, y: 0 };
  };
  points.forEach((at, i) => {
    const into = unit(defined(points[Math.max(0, i - 1)]), defined(points[Math.max(1, i)] ?? at));
    const out = i + 1 < points.length ? unit(at, defined(points[i + 1])) : into;
    const t = { x: into.x + out.x, y: into.y + out.y };
    const k = w / 2 / Math.max(0.25, 1 + into.x * out.x + into.y * out.y); // half the width over 1 + the cosine of the turn
    p.push(at.x + t.y * k, at.y - t.x * k, at.x - t.y * k, at.y + t.x * k);
  });
  return p;
}

/** Height of the mark for one review in flight. */
const PACKET_PX = 3;
/** One review `at` 0..1 of the way up its climb: a slice of it, cut level. */
export function packet(t: Traffic, at: number): number[] {
  const x = t.a.x + (t.b.x - t.a.x) * at;
  const y = t.a.y + (t.b.y - t.a.y) * at;
  const lean = PACKET_PX / SWEEP;
  return [x - t.w / 2, y, x + t.w / 2, y, x + t.w / 2 + lean, y - PACKET_PX, x - t.w / 2 + lean, y - PACKET_PX];
}

export interface TopologyView {
  readonly renderer: string;
  /** Draw `g` as placed on `L`, which `lanes.ts` makes anew whenever anything but `activity` changes. */
  render(g: Graph, L: Layout): void;
  /** Light the route to the machine under the pointer or the keyboard. */
  onFocus(id: string | null): void;
  /** Await it: three.js frees the WebGL context or destroys the WebGPU device asynchronously. The plain views are done when it returns. */
  dispose(): void | Promise<void>;
}

/** What both maps draw for `g` on `L`. `traced` is the machine under the pointer or the keyboard. */
export function picture(L: Layout, g: Pick<Graph, "selected">, traced: string | null): Picture {
  const { mark, fin, hub, reach } = L;
  const top = fastest(L);
  const full = ceiling(L);
  const under: Shape[] = [];
  const traffic: Traffic[] = [];
  const over: Shape[] = [];
  const chosen: Shape[] = [];
  const routes: Picture["routes"] = [];
  const base = L.lines > 1 ? 2 : 1;
  const depth = Math.min(26, L.pitch * 0.16, L.climb * 0.5);
  const turn = Math.min(14, L.climb * 0.5);
  const flowOf = (ms: MachineNode[]) => ms.reduce((sum, m) => sum + (rateOf(m) ?? 0), 0);
  const most = Math.max(0, ...L.stations.map((s) => flowOf(s.machines)));
  /** Width of an airway that carries `flow`. */
  const weight = (flow: number) => base + (most > 0 ? Math.round((L.lines > 1 ? 4 : 3) * (flow / most)) : 0);
  const climbs: Shape[] = [];
  const tops: Shape[] = [];
  for (const s of L.stations) {
    let rest = flowOf(s.machines);
    s.rows.forEach((row, r) => {
      const from = r ? row.x + turn / SWEEP : row.x;
      if (r) {
        const w = weight(rest);
        const above = defined(s.rows[r - 1]).y - (r > 1 ? turn : 0);
        under.push({ c: COLORS.ruleFaint, strip: true, p: band([{ x: row.x, y: above }, { x: row.x, y: row.y - turn }, { x: from, y: row.y }], w) });
      }
      for (const share of full && row.machines.some((m) => rateOf(m) !== null) ? scaleLines(L) : []) {
        const up = reach * share;
        const start = defined(L.machines.get(defined(row.machines[0]).id));
        under.push(line(COLORS.gridline, start.x + up / SWEEP, Math.min(L.w - Math.min(PAD_X_PX, L.w / 20), row.end + Math.max(L.pitch - mark * 2, up / SWEEP + mark * 2 + fin)), row.y - up, 1));
      }
      let flow = flowOf(row.machines);
      let x = from;
      for (const m of row.machines) {
        const at = defined(L.machines.get(m.id));
        under.push(line(COLORS.ruleFaint, x, at.x, row.y, weight(flow)));
        x = at.x;
        const rate = rateOf(m);
        flow -= rate ?? 0;
        rest -= rate ?? 0;
        const sel = m.id === g.selected;
        const up = rate === null || !full ? 0 : (rate / full) * reach;
        const x0 = foot(at, mark);
        const lean = up / SWEEP;
        const y = Math.round(row.y);
        if (up > 0) {
          climbs.push({ c: sel ? FIN_ROUTE : m.id === traced ? FIN_TRACED : m === top ? FIN_TOP : FIN, d: depth, p: [x0, y, x0 + fin, y, x0 + fin + lean, y - up, x0 + lean, y - up] });
          const n = Math.min(Math.max(0, Math.floor(m.flight ?? 0)), Math.floor(up / 7));
          if (n && fin >= 7) traffic.push({ a: { x: x0 + fin / 2, y }, b: { x: x0 + fin / 2 + lean, y: y - up }, w: fin * 0.55, n, share: rate === null ? 0 : rate / full });
        }
        // The top edge is the reading: flat, at its exact height. At 0 nothing stands on the airway.
        if (rate !== null) tops.push({ c: sel || m.id === traced ? COLORS.trace3 : COLORS.cyan, ...(up > 0 && { d: depth }), p: [x0 + lean, y - up, x0 + fin + lean, y - up, x0 + fin + lean, y - up + Math.min(3, base + 0.5), x0 + lean, y - up + Math.min(3, base + 0.5)] });
        if (sel || m.id === traced) {
          const way: Point[] = r ? [{ x: s.x, y: s.y }, { x: s.x, y: row.y - turn }, { x: from, y: row.y }] : [{ x: s.x, y: s.y }];
          way.push({ x: at.x, y: row.y });
          routes[sel ? "unshift" : "push"]({ points: way, w: base + 1, selected: sel });
        }
        if (sel) {
          // As wide as its cell allows, and painted last: whole beside any neighbour, and over none.
          const ring = Math.min(mark * (m.lamp === "failed" ? 1.5 : 1.15) + 3.5, Math.max(mark * 1.2, L.pitch * 0.62));
          chosen.push(round(COLORS.route, at.x, row.y, ring), round(COLORS.night, at.x, row.y, ring - Math.min(1.5, ring * 0.25)), ...stateMark(m.lamp, at.x, row.y, mark));
          continue;
        }
        if (L.lines) over.push(round(COLORS.night, at.x, row.y, mark * (m.lamp === "failed" ? 1.5 : 1.15) + 2));
        over.push(...stateMark(m.lamp, at.x, row.y, mark));
      }
    });
    const lit = s.machines.some((m) => m.id === g.selected || m.id === traced);
    over.push({ ...round(lit ? COLORS.route : COLORS.dim, s.x, s.y, hub, 6), d: Math.min(depth, hub) }, round(COLORS.night, s.x, s.y, hub - Math.min(2, hub * 0.3), 6), round(lit ? COLORS.route : COLORS.dim, s.x, s.y, hub * 0.28, 16));
  }
  over.push(...chosen);
  if (!L.stations.length) {
    // A station with nothing to serve, over the words that say why.
    const y = L.h / 2 - 34 * L.text;
    if (y < 20) return { under, climbs, tops, traffic, routes, over };
    under.push(line(COLORS.gridline, L.w / 2 - 110, L.w / 2 + 110, y, 1));
    over.push(round(COLORS.night, L.w / 2, y, 18, 6), round(COLORS.ruleFaint, L.w / 2, y, 10, 6), round(COLORS.night, L.w / 2, y, 8, 6), round(COLORS.ruleFaint, L.w / 2, y, 2.8, 16));
  }
  return { under, climbs, tops, traffic, routes, over };
}

/**
 * Pulse phase in cycles, accumulated in JS double precision and kept in [0, 1) so the
 * float32 uniform's step never grows with session length (a shader `time` in seconds
 * loses a millisecond of phase after about 2.3 hours, a frame after about 36).
 * `cyclesPerSecond` is the pulse speed before the per-link pulse count is folded in.
 */
export function advancePhase(phase: number, dtMs: number, cyclesPerSecond: number, pulsesPerLink: number): number {
  const wrapped = Number.isFinite(phase) ? ((phase % 1) + 1) % 1 : 0;
  if (!Number.isFinite(dtMs) || !Number.isFinite(cyclesPerSecond) || !Number.isFinite(pulsesPerLink) || dtMs <= 0) return wrapped;
  const next = (wrapped + (dtMs / 1000) * cyclesPerSecond * pulsesPerLink) % 1;
  // Huge finite factors can overflow the product to Infinity, whose `% 1` is NaN: the phase then stays where it was.
  if (!Number.isFinite(next)) return wrapped;
  return next < 0 ? next + 1 : next;
}

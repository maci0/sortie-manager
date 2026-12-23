import { codepoint } from "../../codepoint.ts";
import { defined } from "../../defined.ts";
import { graphemeSegmenter as GRAPHEME_SEGMENTER } from "../../grapheme.ts";
import type { MachineState } from "../types.ts";
/** Shared by the GPU (three.js) and potato (Canvas 2D) renderers, so both draw the same picture. */

export type Lamp = "running" | "caution" | "failed" | "idle";

/** The closed backend-status set, once: `isMachineState` is exactly membership
 * here, and `LAMP_OF_STATE` below is typed `Record<MachineState, Lamp>` over the
 * same keys — one list to extend when sortie adds a status, checked by tsc. */
const MACHINE_STATES: ReadonlySet<MachineState> = new Set<MachineState>(["running", "finished", "unknown", "failed", "refused", "stopped"]);

/** Runtime guard for the unvalidated wire string: true only for a known `MachineState`. */
export const isMachineState = (v: unknown): v is MachineState =>
  typeof v === "string" && MACHINE_STATES.has(v as MachineState);

/** Backend status to lamp. Typed `Record<MachineState, Lamp>` on purpose: a new
 * `MachineState` variant fails tsc here until it gets a lamp. An unrecognized wire
 * string is caution, not idle: a new backend status must surface as needing
 * attention, never read as a calm stopped machine. */
const LAMP_OF_STATE: Record<MachineState, Lamp> = {
  running: "running",
  finished: "caution", // the cloud agent ended its turn; the VM may still run
  unknown: "caution",
  failed: "failed",
  refused: "failed",
  stopped: "idle",
};

export function lampOf(machine: string): Lamp {
  return isMachineState(machine) ? LAMP_OF_STATE[machine] : "caution";
}

/** Same values as the `--night` etc. custom properties in web/style.css; keep them in step.
 *  Periwinkle marks controls and routes. Series colors are `trace` (cyan, the primary trace) and `trace2` (text, the secondary trace),
 *  so a route or amber trace cannot be mistaken for the selected route or a caution.
 *  `trace3` is the midpoint of that cyan-to-text ramp for a third categorical series, so
 *  the ramp stays inside the trace pair instead of borrowing another meaning's color. */
export const COLORS = {
  night: "#0b0e16",
  panel: "#121621",
  raised: "#1d2331",
  hair: "#7c879f",
  selection: "#24294a",
  grid: "#808ba4",
  /** Scope gridline: `grid` at GRID_ALPHA over `night`, premixed because the GPU blends in linear light and came out brighter. */
  gridline: "#343a48",
  rule: "#929db5",
  /** Connector in the packed grid: `rule` at 0.5 over `night`, premixed for the same reason as `gridline`. */
  ruleFaint: "#4f5666",
  text: "#f2f5ff",
  dim: "#a6b0c6",
  cyan: "#70ccff",
  route: "#9eabff",
  amber: "#f8c46a",
  red: "#ff8896",
  green: "#48dfac",
  idle: "#9ca8c2",
  trace: "#70ccff",
  trace2: "#f2f5ff",
  trace3: "#b1e1ff",
} as const;

/** Gridline opacity in the session chart; the scope renderers draw the premixed `COLORS.gridline`. */
export const GRID_ALPHA = 0.35;

/** Non-finite or non-positive chart scale becomes no drawable range: callers skip the series and the grid. */
export function chartScale(max: number): number {
  return Number.isFinite(max) && max > 0 ? max : 0;
}

/** Lamp to stroke/fill color for both renderers, from the shared `COLORS` palette. */
export const LAMP_COLOR: Record<Lamp, string> = {
  running: COLORS.green,
  caution: COLORS.amber,
  failed: COLORS.red,
  idle: COLORS.idle,
};

/** Sortie transport per backend. Module-private: `hubCaption` is the only reader.
 * Null prototype: a backend named `constructor`/`toString`/`__proto__` must read
 * as the plain `link` fallback, never an inherited `Object.prototype` member. */
const LINK_OF: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, {
  grok: "tailcat relay",
  agy: "tailcat relay",
  ssh: "SSH",
  provider: "SSH",
});

export type MachineNode = { id: string; rate?: number | null; label: string; detail: string; lamp: Lamp; backend: string };

export type Graph = {
  machines: MachineNode[];
  selected: string | null;
  /** Selected machine's network rate, 0..1 of its recent peak; null without telemetry. */
  activity: number | null;
};

export type Point = { x: number; y: number };

/** Vertical room per machine row, in pixels; rows spread wider when the panel has space. */
const MIN_ROW_PX = 30;
const MAX_ROW_PX = 64;
/** Margins: room for backend labels on the left and machine labels on the right. */
const PAD_LEFT_PX = 70;
const PAD_RIGHT_PX = 280;
const PAD_Y_PX = 24;
/** Column positions as a fraction of the width between the margins. */
const BACKEND_COLUMN = 0.42;

/** Packed grid, used when one labeled row per machine no longer fits the panel. */
const MAX_CELL_PX = 34;
const MIN_CELL_PX = 6;
const GROUP_GAP_PX = 8;
/** A block is at least this tall while the panel has room, so hub names on neighbouring rows stay apart. */
const MIN_BLOCK_PX = 22;
/** Room left of the grid for the hub names, and the hub's distance from its block. */
const GRID_LABEL_PX = 400;
const GRID_HUB_GAP_PX = 22;
const PAD_GRID_RIGHT_PX = 20;
/** A stack of hubs is split only while it is wider than this: their names need the room. */
const SPLIT_STACK_PX = 320;

export type Layout = {
  backends: Map<string, Point>;
  machines: Map<string, Point>;
  /** Dot pitch in pixels when machines are packed into a grid without labels; null in the labeled diagram. */
  cell: number | null;
  /**
   * Width of one stack of hubs: the panel's, unless its height takes several side by side.
   * `x % stack` is a hub's distance from the left edge of its stack, the room its caption has.
   */
  stack: number;
  /**
   * Machines by backend, in sorted-backend order: the groups `layout` itself placed.
   * Renderers iterate these instead of regrouping the fleet on every draw; the buckets are
   * the graph's own nodes in insertion order, and `backends` gives each group's point.
   */
  groups: Map<string, MachineNode[]>;
};

/** Machines by backend, in one pass: filtering per backend is O(backends x machines) on each layout or draw.
 * Keys fold to NFC: hub names spelled NFD and NFC are one hub. Callers look up by the returned keys. */
export function groupByBackend<T extends { backend: string }>(machines: T[]): Map<string, T[]> {
  const byBackend = new Map<string, T[]>();
  for (const m of machines) {
    const backend = m.backend.normalize("NFC");
    const ms = byBackend.get(backend);
    if (ms) ms.push(m);
    else byBackend.set(backend, [m]);
  }
  return byBackend;
}

/**
 * Left-to-right pixel layout (y down): backend or SSH host, then machines.
 * Use one labeled machine per row in a single column while they fit. Otherwise pack each
 * hub's machines in a grid to its right, with hub name and count on one line to its left.
 * Hubs that do not fit under one another go into more `stacks`, side by side.
 */
export function layout(g: Graph, wIn: number, hIn: number, stacks = 1): Layout {
  // A non-finite size (`NaN <= 0` is false, so a range check cannot catch it) would place
  // every point at NaN/Infinity downstream; read it as the 1x1 canvas it cannot exceed.
  // Negative sizes already flow through the clamps below; renderers guard measured sizes.
  const w = Number.isFinite(wIn) ? wIn : 1;
  const h = Number.isFinite(hIn) ? hIn : 1;
  // One grouping pass: the sorted names are this map's keys (same set, same order), so
  // `layout` reads each machine's backend once instead of mapping over the fleet twice more.
  // `ordered` aliases the map's buckets in place; nothing mutates them, and the sorted map
  // rides home on the layout so renderers never regroup the same fleet.
  const byBackend = groupByBackend(g.machines);
  const names = [...byBackend.keys()].sort(codepoint);
  const ordered = names.map((n) => byBackend.get(n) ?? []);
  const groups = new Map<string, MachineNode[]>(names.map((n, i) => [n, defined(ordered[i])]));
  const count = g.machines.length;
  const x0 = w < 560 ? 24 : PAD_LEFT_PX;
  const machines = new Map<string, Point>();
  const backends = new Map<string, Point>();
  const room = h - 2 * PAD_Y_PX;
  if (w >= 560 && count * MIN_ROW_PX <= room) {
    const row = Math.min(MAX_ROW_PX, room / Math.max(count, 1));
    const top = h / 2 - (row * (count - 1)) / 2;
    const x1 = Math.max(x0 + 120, w - PAD_RIGHT_PX);
    // One pass over the groups in order: row index and each group's y-sum advance together,
    // so the backend mean needs no second map walk, per-group array, or reduce closure.
    // The sum adds the same y values in the same group order: bit-identical.
    let k = 0;
    for (let n = 0; n < ordered.length; n++) {
      const ms = defined(ordered[n]);
      let sum = 0;
      for (let j = 0; j < ms.length; j++) {
        const m = defined(ms[j]);
        const y = top + k * row;
        machines.set(m.id, { x: x1, y });
        sum += y;
        k++;
      }
      backends.set(defined(names[n]), { x: x0 + (x1 - x0) * BACKEND_COLUMN, y: sum / ms.length });
    }
    return { backends, machines, cell: null, stack: w, groups };
  }
  const stack = w / stacks;
  // Reserve roughly half of narrow panels for dots so the grid still has multiple columns.
  let gx = Math.min(x0 + GRID_LABEL_PX, Math.max(x0, Math.round(stack * 0.53)));
  const gw = Math.max(MIN_CELL_PX, stack - PAD_GRID_RIGHT_PX - gx);
  const gaps = (ordered.length - 1) * GROUP_GAP_PX;
  const minBlock = Math.min(MIN_BLOCK_PX, (room - gaps) / ordered.length); // many hubs in a short panel share what there is
  let cell = MAX_CELL_PX;
  let cols: number;
  // Per-group lengths are frame-constant: reused across the <=28 probe cells instead of
  // re-reading `ms.length` through a closure per group per cell. Expressions verbatim:
  // `Math.ceil(len / cols) * cell`, then the same left-to-right sum seeded with `gaps`.
  const lengths = ordered.map((ms) => ms.length);
  const blocks = new Array<number>(ordered.length);
  let height: number;
  for (; ; cell--) {
    cols = Math.max(1, Math.floor(gw / cell));
    height = gaps;
    for (let n = 0; n < ordered.length; n++) {
      const b = Math.max(minBlock, Math.ceil(defined(lengths[n]) / cols) * cell);
      blocks[n] = b;
      height += b;
    }
    if (cell <= MIN_CELL_PX || height <= room + 0.5) break;
  }
  const y0 = Math.max(PAD_Y_PX, h / 2 - height / 2);
  let y = y0;
  // Frame-constant halves hoisted verbatim (`cell / 2`): the per-dot centre adds the same
  // value. Column/row counters advance with k exactly as `k % cols` and
  // `Math.floor(k / cols)` did, so every placed coordinate is bit-identical.
  const halfCell = cell / 2;
  for (let n = 0; n < ordered.length; n++) {
    const ms = defined(ordered[n]);
    const b = defined(blocks[n]);
    if (w > SPLIT_STACK_PX && y > y0 && y + b > h - PAD_Y_PX + 1) {
      y = y0;
      gx += stack;
    }
    const top = y + (b - Math.ceil(defined(lengths[n]) / cols) * cell) / 2; // centre dots in short blocks
    let col = 0;
    let rowOff = 0;
    for (let k = 0; k < ms.length; k++) {
      machines.set(defined(ms[k]).id, { x: gx + col * cell + halfCell, y: top + rowOff + halfCell });
      if (++col === cols) {
        col = 0;
        rowOff += cell;
      }
    }
    backends.set(defined(names[n]), { x: gx - GRID_HUB_GAP_PX, y: y + b / 2 });
    y += b + GROUP_GAP_PX;
  }
  if (gx > w && stack > SPLIT_STACK_PX) return layout(g, w, h, stacks + 1);
  return { backends, machines, cell, stack, groups };
}

const DOT_RADIUS_PX = 5;
/** Share of a grid cell its dot fills. */
const DOT_FILL = 0.34;

/** Machine dot radius: fixed in the labeled diagram, sized to the cell in the grid. */
export function dotRadius(L: Layout): number {
  return L.cell === null ? DOT_RADIUS_PX : Math.max(1.5, L.cell * DOT_FILL);
}

/** Hub caption with transport and machine count. */
export function hubCaption(backend: string, machines: number): string {
  return `${LINK_OF[backend.split(" ")[0] ?? backend] ?? "link"} · ${machines}`;
}

/**
 * Display columns of `s` at the label font's 8 px per column, summed per grapheme cluster so a
 * combining sequence, flag pair, ZWJ emoji or astral character counts once at its rendered width
 * (wide clusters 2, zero-width-only clusters 0, everything else 1) — never per UTF-16 unit, which
 * over-counts combining/astral text ("é" NFD, flags) and under-counts wide text (CJK, emoji).
 * This is an estimate for the fit gate only; renderers still clip/squash to the true box.
 */

// `GRAPHEME_SEGMENTER` (imported, `grapheme.ts`): one instance for the page's
// life, not one per caption (constructing it per call measured ~3x the cost of
// the segment run itself); null there falls back to per-code-point width below.
function displayColumns(s: string): number {
  let cols = 0;
  const wide = (cp: number): boolean =>
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || // CJK radicals..Yi (303F half-width ideograph)
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK compatibility ideographs
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK compatibility forms
    (cp >= 0xff00 && cp <= 0xff60) || // fullwidth forms
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) || // regional indicators (a flag pair renders as one wide glyph)
    (cp >= 0x1f300 && cp <= 0x1faff) || // emoji and pictographs
    (cp >= 0x20000 && cp <= 0x3fffd); // astral CJK
  const clusterWidth = (cluster: string): number => {
    let w = 0;
    for (const ch of cluster) {
      const cp = ch.codePointAt(0) ?? 0;
      if (wide(cp) || cp === 0xfe0f) w = 2; // a wide base, or VS16 asking for emoji presentation
      else if (w === 0 && cp > 0x1f && !(cp >= 0x7f && cp <= 0xa0) && !(cp >= 0x300 && cp <= 0x36f) && cp !== 0x200d && !(cp >= 0xfe00 && cp <= 0xfe0f) && !(cp >= 0xe0100 && cp <= 0xe01ef)) w = 1;
    }
    return w;
  };
  const segmenter = GRAPHEME_SEGMENTER;
  if (segmenter) {
    for (const { segment } of segmenter.segment(s)) cols += clusterWidth(segment);
  } else {
    for (const ch of s) cols += clusterWidth(ch);
  }
  return cols;
}

/** Widest column B612 needs at the 13px label size. */
const CAPTION_COLUMN_PX = 7;

/** Compact labels keep the running count on screen when the transport cannot fit. */
export function routeCaption(name: string, nodes: MachineNode[], width: number): string {
  const running = nodes.filter(m => m.lamp === "running").length;
  const count = `${running}/${nodes.length}`;
  const full = `${name} · ${hubCaption(name, running)}/${nodes.length} running`;
  return displayColumns(full) * CAPTION_COLUMN_PX <= width ? full : `${count} · ${name}`;
}

/** Connector stroke widths in CSS pixels: a machine's link, the selected route, and a packed-grid row. */
export const LINK_PX = { link: 1.25, route: 2, dense: 1 } as const;
/** Hub square: centre to the middle of its outline, and the outline's width. */
export const HUB_HALF_PX = 9;
export const HUB_STROKE_PX = 1.5;

/** Marker centre to the near edge of its label text, for hubs and machines alike. */
export const LABEL_GAP_PX = 16;

const PICK_HALF_ROW_PX = 14;
const LABEL_REACH_PX = 280;

/** The machine whose dot (or, in the labeled diagram, label) is under (x, y), if any. */
export function pickMachine(L: Layout, x: number, y: number): string | null {
  const cell = L.cell;
  // Branch on the grid once, outside the loop: each arm keeps its per-machine tests verbatim
  // and in map order, so the first hit is the same machine. The cell is always finite and
  // positive (layout clamps it to >= MIN_CELL_PX), so the halving is exact.
  if (cell !== null) {
    const halfCell = cell / 2;
    for (const [id, p] of L.machines) {
      if (Math.abs(x - p.x) <= halfCell && Math.abs(y - p.y) <= halfCell) return id;
    }
    return null;
  }
  for (const [id, p] of L.machines) {
    if (Math.abs(y - p.y) < PICK_HALF_ROW_PX && x > p.x - PICK_HALF_ROW_PX && x < p.x + LABEL_REACH_PX) return id;
  }
  return null;
}

/** Machine `steps` away from `current` in layout order (wraps); null when there are no machines. */
export function stepMachine(L: Layout, current: string | null, steps: number): string | null {
  const ids = [...L.machines.keys()];
  if (!ids.length) return null;
  // Whole steps only: a fractional count truncates; NaN names no machine, so it
  // holds position; an infinity steps as one in its sign's direction. A finite
  // count past the safe-integer range has already lost its low bits to double
  // rounding (9007199254740993 reads as ...992), so it steps as one in its sign's
  // direction too, like infinity, instead of wrapping by a rounded remainder.
  const n = Number.isSafeInteger(steps) ? steps : Number.isNaN(steps) ? 0 : Number.isFinite(steps) && Math.trunc(steps) === 0 ? 0 : steps < 0 ? -1 : 1;
  const at = current ? ids.indexOf(current) : -1;
  // No position to hold (absent current, NaN step): the first machine, or the last stepping back.
  if (at < 0 && n === 0) return ids[0] ?? null;
  // Double modulo: JS `%` keeps the dividend's sign, so a step back past the start needs the second wrap.
  const next = at < 0 ? (n < 0 ? ids.length - 1 : 0) : ((at + n) % ids.length + ids.length) % ids.length;
  return ids[next] ?? null;
}

/** Cubic link with horizontal tangents at both ends, sampled into `steps + 1` points. */
export function link(a: Point, b: Point, steps: number): Point[] {
  // A finite `steps` past the array-length limit would make the allocation throw
  // RangeError instead of sampling: clamp to a safe count (renderers pass a fixed
  // small constant; this guards the exported helper's contract, as the NaN case does).
  const n = Number.isFinite(steps) ? Math.min(1_000_000, Math.max(1, Math.floor(steps))) : 1;
  // Locals keep the sampled expressions verbatim: regrouping them (u*u*u, 3*u*u*t)
  // changes the last bit, so only the repeated property loads are hoisted.
  const ax = a.x;
  const ay = a.y;
  const bx = b.x;
  const by = b.y;
  // Overflow-safe midpoint: `(ax + bx) / 2` overflows to Infinity for same-sign
  // huge endpoints (1e308, 1e308), and `0 * Infinity` then poisoned every sample
  // incl. the endpoints. `ax / 2 + bx / 2` stays finite for finite endpoints.
  const mx = ax / 2 + bx / 2;
  const pts: Point[] = new Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    pts[i] = {
      x: u * u * u * ax + 3 * u * u * t * mx + 3 * u * t * t * mx + t * t * t * bx,
      y: u * u * u * ay + 3 * u * u * t * ay + 3 * u * t * t * by + t * t * t * by,
    };
  }
  // The verbatim form above still overflows for endpoints near the double limit:
  // `3 * u * u * t * mx` multiplies the coordinate before the sub-unit coefficient
  // can shrink it (MAX at t=1/3 is `3 * (4/9) * (1/3) * MAX` evaluated left-to-right
  // past the limit). Resample coefficient-first — every Bernstein weight is in
  // [0, 1] and they sum to 1, so each term stays within its endpoint's magnitude —
  // but only when a sample actually overflowed, keeping the bit-exact form above
  // for every pixel-scale link the renderers draw.
  const finiteEnds = Number.isFinite(ax) && Number.isFinite(ay) && Number.isFinite(bx) && Number.isFinite(by);
  if (finiteEnds && pts.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) {
    // Saturate at the double limit: at MAX-to-MAX endpoints the computed weights
    // can sum a hair past 1 and tip a same-sign partial sum to Infinity, where the
    // true sample sits within ulps of the limit itself.
    const sat = (v: number): number => (Number.isFinite(v) ? v : v < 0 ? -Number.MAX_VALUE : Number.MAX_VALUE);
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const u = 1 - t;
      const w0 = u * u * u;
      const w1 = 3 * u * u * t;
      const w2 = 3 * u * t * t;
      const w3 = t * t * t;
      pts[i] = {
        x: sat(w0 * ax + w1 * mx + w2 * mx + w3 * bx),
        y: sat(w0 * ay + w1 * ay + w2 * by + w3 * by),
      };
    }
  }
  return pts;
}

/** Samples kept per scope series: the last 150 readings, at the telemetry interval (2 s by default, about five minutes of history). */
export const HISTORY = 150;

// SCOPE_TIME_WARP bends the scope's time axis (tmog-style): older samples pack toward the left
// while the live edge keeps full width, so a long history fits and recent detail stays legible.
// 0 would be linear time; higher curves more sharply.
const SCOPE_TIME_WARP = 6;

const WARP_DENOMINATOR = Math.log1p(SCOPE_TIME_WARP);

// warpX maps a sample index (0 oldest, n-1 newest) to a normalized x in [0,1], compressing older
// time toward the left. Both scope renderers place samples through it.
export function warpX(j: number, n: number): number {
  if (!Number.isFinite(n) || n <= 1) return 1;
  const age = Math.min(1, Math.max(0, (n - 1 - j) / (n - 1))); // 0 at the newest sample, 1 at the oldest
  if (!Number.isFinite(age)) return 1;
  return 1 - Math.log1p(SCOPE_TIME_WARP * age) / WARP_DENOMINATOR;
}

/**
 * Warped x for every sample of one series. Both scope renderers place samples through
 * `warpRow`, built via `warpX` once per length and memoised below.
 *
 * Series lengths run from the 30-sample pad to HISTORY (`TelemetryHistory` in `web/telemetry.ts`). Rows depend only
 * on `n`, so cache frozen arrays for read-only sharing and pay per-sample log1p only on the
 * first draw per cached length. Cache only `n <= HISTORY` and clear the whole memo when full
 * to bound storage.
 */
const warpRowMemo = new Map<number, readonly number[]>();
/** Frozen memoised `warpX` row for a series of length `n`; see the block above. `n` that names no samples reads as the empty row. */
export function warpRow(n: number): readonly number[] {
  // A length naming no samples (negative, fractional, non-finite) is the empty row:
  // `new Array(n)` would throw RangeError before the guard below could run.
  if (!Number.isInteger(n) || n < 0) return [];
  const hit = warpRowMemo.get(n);
  if (hit) return hit;
  const row = new Array<number>(n);
  // Built through `warpX` itself (one source for the warp): the row is memoised per
  // length, so the per-sample guards run once per distinct `n`, not per draw.
  for (let j = 0; j < n; j++) row[j] = warpX(j, n);
  if (n > HISTORY) return row;
  const frozen = Object.freeze(row);
  if (warpRowMemo.size >= HISTORY + 1) warpRowMemo.clear();
  warpRowMemo.set(n, frozen);
  return frozen;
}

export type Series = { label: string; color: string; values: (number | null)[] };
export type Chart = { key: string; max: number; series: Series[] };

/** Peak of every value present, floored at `min` so an idle link does not fill the chart with noise. */
export function autoscale(series: Series[], min: number): number {
  let peak = Number.isFinite(min) && min > 0 ? min : 0;
  for (const s of series) for (const v of s.values) if (v !== null && Number.isFinite(v) && v > peak) peak = v;
  return peak > 0 ? peak : 1;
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
  // Huge finite factors can overflow the product to Infinity (`% 1` is then NaN): hold the phase instead of poisoning it.
  if (!Number.isFinite(next)) return wrapped;
  return next < 0 ? next + 1 : next;
}

/** Above this, extra device pixels cost fill rate and show no detail in lines. */
const MAX_CANVAS_SCALE = 2;

/**
 * Capped, finite canvas scale shared by both viz renderers (and the history
 * chart): a non-finite or non-positive `devicePixelRatio` reads as 1, never
 * as a bitmap size, and extra pixels above the cap cost fill rate for no
 * detail. Owned here in the renderer-shared model so neither renderer nor
 * an outside consumer (history) reaches into the other renderer for it.
 */
export function canvasScale(): number {
  const dpr = window.devicePixelRatio;
  return Number.isFinite(dpr) && dpr > 0 ? Math.min(dpr, MAX_CANVAS_SCALE) : 1;
}

/**
 * Redraw `draw` when the device-pixel ratio changes: moving the window across displays or zooming
 * at the same CSS size fires no ResizeObserver, so the bitmap keeps the old scale (stretched soft
 * or clipped) until the next data redraw. The watcher subscribes to a resolution media query at the
 * current raw ratio; on change it re-subscribes at the new ratio and redraws. The GPU topology polls
 * its ratio per frame the same way (`canvasScale` here, read in the animation loop) and the GPU scope
 * subscribes here directly, so no path can disagree on when a scale change repaints. Returns the
 * unsubscribe. Also used by the history chart, which must not import a renderer to repaint on a scale change.
 */
export function watchScale(draw: () => void): () => void {
  if (typeof matchMedia !== "function") return () => {};
  let disposed = false;
  let query: MediaQueryList | null = null;
  const onChange = () => {
    if (disposed) return;
    query?.removeEventListener("change", onChange);
    subscribe();
    draw();
  };
  const subscribe = () => {
    // The raw ratio names the query (the capped scale only sizes the bitmap), so a move between
    // two displays both above the cap still fires instead of matching neither.
    const dpr = window.devicePixelRatio;
    query = matchMedia(`(resolution: ${Number.isFinite(dpr) && dpr > 0 ? dpr : 1}dppx)`);
    query.addEventListener("change", onChange);
  };
  subscribe();
  return () => {
    disposed = true;
    query?.removeEventListener("change", onChange);
  };
}

/**
 * Top inset (CSS px) below a scope row's header text (`.scope-name`/`.scope-value`),
 * shared by both `gpu.ts` and `potato.ts` so wrapped readouts on narrow viewports never
 * collide with the chart gridlines or traces. Falls back to 20 when unmeasured.
 */
export function scopeHeaderInset(row: HTMLElement, rowTop: number): number {
  let bottom = rowTop + 20;
  for (const child of row.children) {
    const cr = child.getBoundingClientRect();
    if (Number.isFinite(cr.bottom) && cr.bottom > bottom) bottom = cr.bottom;
  }
  const inset = Math.ceil(bottom - rowTop) + 4;
  return Number.isFinite(inset) && inset > 20 ? inset : 20;
}

export interface TopologyView {
  readonly renderer: string;
  /**
   * Draw `g`. `L` is the caller's `layout(g, w, h)` for the same host size the renderer measures,
   * when the caller already computed one; the renderer still measures and falls back to computing
   * its own layout otherwise. Drawing the passed layout is byte-identical to computing it again:
   * `layout` is a pure function of graph and size.
   */
  render(g: Graph, L?: Layout): void;
  onPick(cb: (id: string) => void): void;
  /** Mark `id` as keyboard-focused so the drawing shows where focus is; both renderers. */
  onFocus?(id: string | null): void;
  /** Awaited: GPU teardown is async three.js dispose (frees the WebGL context / destroys the WebGPU device); potato has nothing to free. */
  dispose(): void | Promise<void>;
}

export interface ScopeView {
  readonly renderer: string;
  /** Rows: one element per chart, in `charts` order; the view draws inside their boxes. */
  render(charts: Chart[], rows: HTMLElement[]): void;
  /** Awaited teardown, as TopologyView.dispose. */
  dispose(): void | Promise<void>;
}

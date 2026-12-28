import { defined } from "../defined.ts";
import { pctOf } from "../pct.ts";
import { codepoint } from "../codepoint.ts";
import { graphemeSegmenter } from "../grapheme.ts";
import branches from "./branches.css" with { type: "text" };
import { mountPanes } from "./panes.ts";
import type { Item } from "./types.ts";
import { LAMP_NAME, LAMP_ORDER } from "./dashboard.ts";
import { adoptStyles, el, natural, refocus } from "./dom.ts";
import { calling } from "./instrument.ts";
import { CHAR_PX, ceiling, fastest, layout, onPaper, pickMachine, rateOf, scaleLines, stepMachine, stepRow, SWEEP, textScale, type Layout, type Station, type TopologyView, widthOf } from "./viz/flow.ts";
import type { Graph, MachineNode } from "./viz/model.ts";
import { formatCount } from "./bytes.ts";

adoptStyles(branches);

/** Name of a station that holds one state: its `LAMP_NAME`, capitalized. */
const titleOf = (lamp: (typeof LAMP_ORDER)[number]): string => {
  const name = LAMP_NAME[lamp];
  const first = String.fromCodePoint(defined(name.codePointAt(0)));
  return first.toUpperCase() + name.slice(first.length);
};

/** How each backend is reached. Null prototype: a backend named `constructor` must read as the plain `link`. */
const LINK_OF: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, {
  grok: "tailcat relay", agy: "tailcat relay", ssh: "SSH", provider: "SSH",
});
export const linkOf = (backend: string): string => LINK_OF[backend.split(" ")[0] ?? backend] ?? "link";

const TIP_GAP_PX = 6;
/** Height of the canvas in a low map at the usual text size. */
const LOW_PX = 132;

/** The map as it stands: what was drawn, from what, and for whom. */
let drawn: {
  host: HTMLElement; panel: HTMLElement; from: DrawnKey; L: Layout; view: () => TopologyView | null;
  tips: Map<string, string>; names: Map<string, string>; tiles: Map<string, HTMLButtonElement>;
  tabStop: string | undefined; selected: string | null; select: (id: string, focus: boolean) => void;
} | undefined;
let wired: HTMLElement | undefined;
/** The machine whose route is lit: under the pointer, or the one the arrow keys stand on. */
let traced: string | null = null;
/** Where the pointer rests in the window, while it is over the map: a new layout may put another machine under it. */
let pointer: { x: number; y: number } | null = null;
/** Draws the last fleet again: the pane or the text size changed. */
let again: (() => void) | undefined;

const tile = (id: string | null): HTMLButtonElement | undefined =>
  id === null ? undefined : drawn?.tiles.get(id);

/** Lights the route to `id` and names the machine beside it, where the map has no room for all of it. */
function trace(id: string | null): void {
  if (!drawn) return;
  traced = id;
  drawn.view()?.onFocus(id);
  sign();
}

/** Whether a box lies over the name of a station, or over the climbs and the scale of an airway. */
function covers(L: Layout, left: number, top: number, width: number, height: number): boolean {
  const meets = (from: number, to: number, y: number, tall: number) => from < left + width && to > left && y - tall < top + height && y > top;
  return L.stations.some((s) => meets(s.x, s.x + s.width, s.y, L.climb)
    || s.rows.some((r) => r.machines.some((m) => rateOf(m) !== null) && meets(r.x, r.end + L.reach / SWEEP, r.y, L.reach)));
}

/** The name beside a machine: the traced one's with all there is to say, else the selected one's where the marks have no names and it hides nothing. */
function sign(): void {
  if (!drawn) return;
  const { L, host, names, selected, tips } = drawn;
  const tip = defined(document.getElementById("topo-tip"));
  const id = traced ?? (L.lines ? null : selected);
  const at = id === null ? undefined : L.machines.get(id);
  if (!at || id === null) {
    if (!tip.hidden) tip.hidden = true;
    return;
  }
  tip.hidden = false;
  tip.className = traced === null ? "topo-tip picked" : "topo-tip";
  tip.textContent = (traced === null ? names : tips).get(id) ?? "";
  const below = at.y + L.block + TIP_GAP_PX;
  const left = Math.max(0, Math.min(at.left, L.w - tip.offsetWidth));
  // Under its machine, or over it where it would run out of the map.
  const top = below + tip.offsetHeight <= L.h ? below : Math.max(0, at.y - L.climb - tip.offsetHeight - TIP_GAP_PX);
  tip.style.left = `${left}px`;
  tip.style.top = `${host.offsetTop + host.clientTop + top}px`;
  tip.hidden = traced === null && covers(L, left, top, tip.offsetWidth, tip.offsetHeight);
}

/** Puts the keyboard on `id`: one stop in the tab order, the arrow keys go on from it. */
function stand(id: string | null): void {
  const to = tile(id);
  if (!to || !drawn || id === null) return;
  if (drawn.tabStop && drawn.tabStop !== id) {
    const prev = drawn.tiles.get(drawn.tabStop);
    if (prev) prev.tabIndex = -1;
  }
  to.tabIndex = 0;
  drawn.tabStop = id;
  to.focus({ preventScroll: true });
  // The button says which machine; its place says where the arrows stand, and that they wrapped (WCAG 4.1.3).
  const placed = [...drawn.L.machines.keys()];
  defined(document.getElementById("topo-live")).textContent = `${placed.indexOf(id) + 1} of ${placed.length}`;
}

/** The machine the keyboard stands on. */
const held = (panel: HTMLElement): string | null => (document.activeElement instanceof HTMLElement && panel.contains(document.activeElement) && document.activeElement.matches(":focus-visible") ? document.activeElement.dataset.machine ?? null : null);
/** The machine at a place in the window, by its drawn climb, not the button's box: above its airway a cell leans. */
function under(L: Layout, host: HTMLElement, at: { x: number; y: number } | null): string | null {
  if (!at) return null;
  const r = host.getBoundingClientRect();
  return pickMachine(L, at.x - r.left - host.clientLeft, at.y - r.top - host.clientTop);
}

/** Pointer and keys, once for the life of the page: the buttons under them come and go. */
function wire(host: HTMLElement, panel: HTMLElement): void {
  let frame = 0;
  const at = (e: MouseEvent) => ({ x: e.clientX, y: e.clientY });
  panel.addEventListener("click", (e) => {
    if (e.detail > 1) return; // the second click of a double one took the pick back
    // A key or a screen reader presses the button itself, with no pointer to go by.
    const id = e.detail ? drawn && under(drawn.L, host, at(e)) : (e.target as Element).closest<HTMLElement>("[data-machine]")?.dataset.machine;
    if (id) drawn?.select(id, true);
  });
  panel.addEventListener("pointermove", (e) => {
    if (e.pointerType === "touch") return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      pointer = at(e);
      const id = drawn ? under(drawn.L, host, pointer) : null;
      panel.style.cursor = id ? "pointer" : "";
      const to = id ?? held(panel);
      if (to !== traced) trace(to);
    });
  });
  panel.addEventListener("pointerleave", () => {
    // A frame still pending from the last move would show the tip again after the pointer left.
    cancelAnimationFrame(frame);
    pointer = null;
    trace(held(panel));
  });
  panel.addEventListener("focusin", () => { if (held(panel)) trace(held(panel)); });
  panel.addEventListener("focusout", (e) => {
    if (panel.contains(e.relatedTarget as Node | null)) return;
    trace(drawn ? under(drawn.L, host, pointer) : null);
    defined(document.getElementById("topo-live")).textContent = "";
  });
  panel.addEventListener("keydown", (e) => {
    const from = (e.target as HTMLElement).dataset.machine ?? null;
    if (!drawn || from === null || e.altKey || e.ctrlKey || e.metaKey) return;
    const ids = [...drawn.L.machines.keys()];
    const to = e.key === "ArrowRight" ? stepMachine(drawn.L, from, 1) : e.key === "ArrowLeft" ? stepMachine(drawn.L, from, -1)
      : e.key === "ArrowDown" ? stepRow(drawn.L, from, 1) : e.key === "ArrowUp" ? stepRow(drawn.L, from, -1)
      : e.key === "Home" ? ids[0] : e.key === "End" ? ids.at(-1) : undefined;
    if (to) { e.preventDefault(); stand(to); }
    else if (e.key === "Escape") trace(null); // takes away the name that lies over its neighbours (WCAG 1.4.13)
  });
  new ResizeObserver(() => again?.()).observe(host);
  onPaper(host, () => again?.(), "15rem");
}

/** Sorted UTF-16 views of a set of labels for O(log N) prefix and suffix collision checks. */
type LabelIndex = { asc: string[]; rev: string[] };
const byUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const reverseUnits = (s: string): string => {
  let out = "";
  for (let i = s.length - 1; i >= 0; i--) out += s[i];
  return out;
};
const buildLabelIndex = (values: Iterable<string>): LabelIndex => {
  const unique = values instanceof Set ? values : new Set(values);
  const asc = [...unique].sort(byUnit);
  const rev = asc.map(reverseUnits).sort(byUnit);
  return { asc, rev };
};
const hasOtherWithPrefix = (sorted: string[], prefix: string, self: string): boolean => {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (defined(sorted[mid]) < prefix) lo = mid + 1;
    else hi = mid;
  }
  const first = sorted[lo];
  if (first === undefined || !first.startsWith(prefix)) return false;
  if (first !== self) return true;
  const second = sorted[lo + 1];
  return second !== undefined && second.startsWith(prefix);
};

/** `label` for a place `room` wide, in letters `px` high: its end where another name begins alike, so worker-07 does not read as "worker-…" beside worker-08. */
function apart(label: string, index: LabelIndex, room: number, px: number): string {
  if (widthOf(label, px) <= room) return label;
  const letters = graphemeSegmenter ? Array.from(graphemeSegmenter.segment(label), (s) => s.segment) : Array.from(label);
  /** As many letters from one end as fit beside the dots. */
  const cut = (from: string[]) => { let n = 0; for (let left = room - widthOf("…", px); n < from.length && (left -= widthOf(defined(from[n]), px)) >= 0;) n++; return n; };
  const fit = cut([...letters].reverse());
  if (fit < 2) return label; // the rest is cut by the sheet
  const head = letters.slice(0, cut(letters)).join("");
  if (!hasOtherWithPrefix(index.asc, head, label)) return label;
  const tail = letters.slice(-fit).join("");
  const part = /^[^-_./ ]*[-_./ ]+(.+)$/.exec(tail)?.[1];
  return `…${part && !hasOtherWithPrefix(index.rev, reverseUnits(part), reverseUnits(label)) ? part : tail}`;
}
/** Height of the letters of a machine's name, by lines of text, as in `branches.css`. */
const NAME_PX = [0, 12, 13, 15];

/** The name over a station, and its machines by state. */
function heading(s: Station, L: Layout, name: string, nameIndex: LabelIndex, captions: string[], short: string): HTMLElement {
  const roomy = L.climb >= 36 * L.text;
  const room = s.width - L.hub * 2 - 9;
  const px = (label: string, small: string) => (label.length * L.char + small.length * CHAR_PX) * L.text;
  const line = captions.find((c) => px("", c) <= room) ?? short;
  // On one line the name goes first: a count that would cut it is left out.
  const aside = !roomy && px(name, ` ${short}`) <= room;
  const e = el("div", { className: `station${roomy ? "" : " low"}` }, el("strong", { lang: "und", dir: "auto" }, apart(name, nameIndex, room / L.text, L.lines > 2 ? 15 : 13)), ...(roomy ? [" ", node(line, "hint")] : aside ? [" ", node(short, "hint")] : []));
  Object.assign(e.style, { left: `${s.x + L.hub + 5}px`, top: `${s.y - L.climb}px`, width: `${Math.max(0, room)}px`, height: `${Math.max(0, L.climb - 4)}px` });
  // Under this there is room for no letter: the machines' tips name the station.
  if (s.width < 34 * L.text || L.climb < 12 * L.text) e.classList.add("visually-hidden");
  return e;
}

/** A view that takes over from another lights the same route. */
function show(view: TopologyView | null, graph: Graph, L: Layout): void {
  view?.render(graph, L);
  view?.onFocus(traced);
}

const node = (text: string, className: string): HTMLElement => el("span", { className }, text);

/** Snapshot of everything a map DOM rebuild depends on (everything except `graph.activity`). */
type DrawnKey = {
  mode: string; w: number; h: number; text: number; emptyFleet: string; selected: string | null;
  machines: { id: string; label: string; detail: string; lamp: MachineNode["lamp"]; backend: string; rate: number | null | undefined; flight: number | null | undefined; age: string | undefined }[];
  items: { profile: string; repo: string | null; machine: string }[];
};
const sameGeometryKey = (prev: DrawnKey, mode: string, w: number, h: number, text: number, emptyFleet: string, graph: Graph, items: Item[]): boolean => {
  if (prev.mode !== mode || prev.w !== w || prev.h !== h || prev.text !== text || prev.emptyFleet !== emptyFleet) return false;
  if (prev.machines.length !== graph.machines.length || prev.items.length !== items.length) return false;
  for (let i = 0; i < prev.machines.length; i++) {
    const a = defined(prev.machines[i]);
    const b = defined(graph.machines[i]);
    if (a.id !== b.id || a.label !== b.label || a.detail !== b.detail || a.lamp !== b.lamp || a.backend !== b.backend || !Object.is(a.rate, b.rate) || a.flight !== b.flight || a.age !== b.age) return false;
  }
  for (let i = 0; i < prev.items.length; i++) {
    const a = defined(prev.items[i]);
    const b = defined(items[i]);
    if (a.profile !== b.profile || a.repo !== b.repo || a.machine !== b.machine) return false;
  }
  return true;
};

export function lanes(graph: Graph, items: Item[], select: (id: string, focus: boolean) => void, redraw: () => void, emptyFleet: string, view: () => TopologyView | null = () => null): void {
  const picker = defined(document.querySelector<HTMLSelectElement>("#map-view"));
  const panel = defined(document.getElementById("lanes"));
  const host = defined(document.getElementById("topology"));
  if (!picker.onchange) mountPanes();
  if (wired !== panel) wire(host, wired = panel);
  picker.onchange = redraw;
  again = () => lanes(graph, items, select, redraw, emptyFleet, view);
  const auto = items.some(i => i.profile !== items[0]?.profile) ? "profile" : "backend";
  defined(picker.options[0]).textContent = auto === "profile" ? "Auto · Workloads" : "Auto · Backends";
  const mode = picker.value === "auto" ? auto : picker.value;
  const { clientWidth: w, clientHeight: h } = host;
  if (w <= 0 || h <= 0) return; // hidden: the observer draws it at its next real size
  const text = textScale();
  // Telemetry ticks redraw with only `activity` changed, and machine clicks change only `selected`.
  // Updating the two buttons in place avoids tearing down the map DOM, recomputing layout, or losing a held click.
  if (drawn?.panel === panel && sameGeometryKey(drawn.from, mode, w, h, text, emptyFleet, graph, items)) {
    if (drawn.selected !== graph.selected) {
      if (drawn.selected !== null) drawn.tiles.get(drawn.selected)?.setAttribute("aria-pressed", "false");
      if (graph.selected !== null) drawn.tiles.get(graph.selected)?.setAttribute("aria-pressed", "true");
      const nextStop = tile0(graph, drawn.L);
      if (nextStop !== drawn.tabStop) {
        if (drawn.tabStop) {
          const oldStop = drawn.tiles.get(drawn.tabStop);
          if (oldStop) oldStop.tabIndex = -1;
        }
        if (nextStop) {
          const newStop = drawn.tiles.get(nextStop);
          if (newStop) newStop.tabIndex = 0;
        }
        drawn.tabStop = nextStop;
      }
      drawn.selected = graph.selected;
      drawn.from.selected = graph.selected;
      drawn.view = view;
      drawn.select = select;
      if (!drawn.L.lines) sign();
    }
    show(view(), graph, drawn.L);
    return;
  }
  const from: DrawnKey = {
    mode, w, h, text, emptyFleet, selected: graph.selected,
    machines: graph.machines.map((m) => ({ id: m.id, label: m.label, detail: m.detail, lamp: m.lamp, backend: m.backend, rate: m.rate, flight: m.flight, age: m.age })),
    items: items.map((i) => ({ profile: i.profile, repo: i.repo, machine: i.machine })),
  };
  const groups = new Map<string, MachineNode[]>();
  // Labels are compared in NFC, like the names of the groups: "cafe\u0301" from one machine and "café" from another
  // look the same, and without this neither would get the id that tells them apart.
  const labels = new Set<string>();
  const duplicates = new Set<string>();
  const states = new Map<string, string>();
  const gauntlet = new Set(items.filter((i) => i.profile === "gauntlet").map((i) => i.id));
  graph.machines.forEach((m, index) => {
    const i = defined(items[index]);
    states.set(m.id, i.machine);
    const name = (mode === "state" ? titleOf(m.lamp) : mode === "backend" || mode === "links" ? m.backend :
      mode === "repo" ? i.repo || "no repo" : i.profile).normalize("NFC");
    if (!groups.has(name)) groups.set(name, []);
    defined(groups.get(name)).push(m);
    const label = m.label.normalize("NFC");
    if (labels.has(label)) duplicates.add(label);
    labels.add(label);
  });
  const labelIndex = buildLabelIndex(labels);
  // States from the worst down, everything else from the largest group down.
  const rows = [...groups].sort(([a, left], [b, right]) => mode === "state"
    ? LAMP_ORDER.indexOf(defined(left[0]).lamp) - LAMP_ORDER.indexOf(defined(right[0]).lamp) || codepoint(a, b)
    : right.length - left.length || natural(a, b));
  // Connections: a row of its own for every backend or SSH host, named with how it is reached.
  const names = rows.map(([name]) => name);
  // The owner of every repository on the map says nothing on any station: the list says it once.
  const owners = mode === "repo" ? [...new Set(names.filter((n) => n.includes("/")).map((n) => n.slice(0, n.indexOf("/") + 1)))] : [];
  const owner = owners.length === 1 ? owners[0] ?? "" : "";
  const called = new Map(names.map((name) => [name, mode === "repo" ? ["", name.startsWith(owner) ? name.slice(owner.length) : name] as [string, string] : calling(name, names)]));
  const shortNameIndex = buildLabelIndex([...called.values()].map(([, short]) => short));
  const groupsOf = rows.map(([name, machines]) => ({ name, machines, chars: defined(called.get(name))[1].length, ...(mode === "links" && { caption: linkOf(name).length + 14, short: linkOf(name).length }) }));
  const still = !gauntlet.size; // only gauntlet reports a rate
  const L = layout(groupsOf, w, h, text, mode === "links", still);
  const best = fastest(L);
  const tips = new Map<string, string>();
  const named = new Map<string, string>();
  const tiles = new Map<string, HTMLButtonElement>();
  const fragment = document.createDocumentFragment();
  const stop = tile0(graph, L);
  const ratedOf = (m: MachineNode) => m.lamp === "running" ? rateOf(m) : null;
  // The mark tells the state; one other than running is spelled out too, in place of the rate it no longer has.
  // A profile that the station names already gives its place to the age.
  const wordOf = (m: MachineNode, station: string) => m.lamp !== "running" ? defined(states.get(m.id)) : gauntlet.has(m.id) ? m.rate === undefined ? "…" : "n/a" : m.detail !== station ? m.detail : L.lines === 2 ? m.age ?? "" : "";
  const cell = L.pitch / text - 7;
  // 6px after the name, and 5px more than between two names before the next one, so no figure reads as the next machine's.
  const beside = (figure: string) => widthOf(figure, 12) + 11;
  // On one line a figure or a word would cut a name. All are left out then, not that one alone: mark, color and height say it.
  const whole = (figureOf: (m: MachineNode, station: string) => string) => L.lines > 1 || L.pitch >= 92 * text && L.stations.every((s) => s.machines.every((m) => {
    const figure = figureOf(m, s.name), name = widthOf(m.label, 12);
    return !figure || name > cell || name + beside(figure) <= cell;
  }));
  // A width that every rate has, or the rates would come and go with their digits.
  const rated = whole((m) => ratedOf(m) === null ? "" : "0.0k"), spelled = whole((m, station) => ratedOf(m) === null ? wordOf(m, station) : "");
  for (const s of L.stations) {
    const counts = { running: 0, failed: 0, caution: 0, idle: 0 };
    for (const m of s.machines) counts[m.lamp]++;
    const total = s.machines.length;
    const summary = LAMP_ORDER.filter((lamp) => counts[lamp]).map((lamp) => `${counts[lamp]}\u00a0${LAMP_NAME[lamp]}`).join(", ");
    const [way, name] = defined(called.get(s.name));
    // From the most telling to the shortest: a station shows the first that it has room for.
    const captions = mode === "links" ? [`${linkOf(s.name)} · ${counts.running}/${total}\u00a0running`, linkOf(s.name)]
      : mode === "state" ? [`${total} of ${items.length}`] : [way && `${way} · ${summary}`, summary, `${counts.running} of ${total} running`].filter(Boolean);
    const lane = el("div", { className: "lane", role: "group", "aria-label": [s.name, mode === "links" && !s.name.startsWith("ssh ") ? linkOf(s.name) : "", summary].filter(Boolean).join(", ") },
      heading(s, L, name, shortNameIndex, captions, mode === "links" ? linkOf(s.name) : counts.running === total || mode === "state" ? String(total) : `${counts.running}/${total}`));
    for (const m of s.machines) {
      const at = defined(L.machines.get(m.id));
      const machine = defined(states.get(m.id));
      const rate = ratedOf(m);
      const percent = pctOf(rate, best?.rate);
      const flight = m.flight ? `${m.flight} in flight` : "";
      const title = [...new Set([m.label, m.backend, m.detail, machine, m.id])].join(" · ");
      const button = el("button", { type: "button", className: `spot ${m.lamp}`, "aria-pressed": String(graph.selected === m.id),
        "aria-label": `${title}${flight ? ` · ${flight}` : ""}${percent === null ? "" : ` · ${Math.round(percent)}% of the fastest visible rate`}` });
      const word = wordOf(m, s.name);
      const reading = rate !== null ? el("span", { className: "rate" }, el("b", {}, formatCount(rate)), node(" tok/s", "unit")) : node(word, m.lamp !== "running" ? "state" : "hint");
      // On one line the sheet hides the unit of a rate.
      const figure = rate !== null ? formatCount(rate) : word;
      const shown = figure && (rate !== null ? rated : spelled);
      const room = cell - (shown && L.lines === 1 ? beside(figure) : 0);
      if (L.lines) button.append(el("strong", { lang: "und", dir: "auto" }, apart(m.label, labelIndex, room, defined(NAME_PX[L.lines]))));
      if (shown) button.append(" ", reading);
      const more = [m.age, flight].filter(Boolean).join(" · ");
      if (L.lines > 2 && more) button.append(" ", node(more, "hint"));
      // Without text the box holds the mark alone: what presses its middle would else press the leaning climb of a neighbour.
      const above = L.lines ? L.climb : L.block;
      Object.assign(button.style, { left: `${at.left}px`, top: `${at.y - above}px`, width: `${L.pitch}px`, height: `${above + L.block}px`, paddingTop: `${above + Math.min(L.block, L.mark + 5)}px` });
      button.dataset.machine = m.id;
      button.dataset.focusKey = `tile:${m.id}`;
      button.tabIndex = m.id === stop ? 0 : -1;
      tiles.set(m.id, button);
      named.set(m.id, m.label);
      // A name that two machines share takes its id along.
      tips.set(m.id, [m.label, duplicates.has(m.label.normalize("NFC")) ? m.id : "", m.detail, mode === "state" ? "" : s.name, m.backend, machine, m.age, flight].filter((v, i, all) => v && all.indexOf(v) === i).join(" · "));
      lane.append(button);
    }
    fragment.append(lane);
  }
  fragment.append(...scale(L));
  if (!rows.length) fragment.append(el("p", { className: "hint" }, emptyFleet || "No machine matches. Clear the filters to see the fleet."));
  note(best, L.lines < 2);
  // One row with all its text and no climbs: the map takes less of the window (`branches.css`).
  const lowPx = LOW_PX * text;
  const low = still && items.length > 0 && (h === lowPx ? L.lines === 3 : (h < lowPx || L.lines === 3) && layout(groupsOf, w, lowPx, text, mode === "links", true).lines === 3);
  panel.className = `lines-${L.lines}${low ? " low" : ""}`;
  const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const inside = before && panel.contains(before) ? before : null;
  const kept = traced === null ? null : held(panel); // Escape took its name away
  panel.replaceChildren(fragment);
  drawn = { host, panel, from, L, view, tips, names: named, tiles, tabStop: stop, selected: graph.selected, select };
  // A machine that left the fleet takes the focused button along: the page's reading order goes on at the heading below.
  // Before the trace is set: focus that comes back traces its machine, over Escape and over the pointer.
  refocus(inside, panel, document.getElementById("machine-title") ?? undefined);
  traced = under(L, host, pointer) ?? (kept !== null && L.machines.has(kept) ? kept : null);
  show(view(), graph, L);
  sign();
}

/** The machine that Tab enters the map on: the one that has the focus, else the selected one, else the first. */
function tile0(graph: Graph, L: Layout): string | undefined {
  const active = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.machine : undefined;
  return [active, graph.selected].find((id) => id !== undefined && id !== null && L.machines.has(id)) ?? L.machines.keys().next().value;
}

/** A figure of the scale, never rounded: half of 3 is not 2. */
const exact = (v: number): string => (v < 1e3 ? String(Number(v.toPrecision(3))) : v < 1e6 ? `${Number((v / 1e3).toPrecision(3))}k` : formatCount(v));

/** Figures of the scale, at the start of the first airway that has them: the others share it. */
function scale(L: Layout): HTMLElement[] {
  const first = L.stations.flatMap((s) => s.rows).find((r) => r.machines.some((m) => typeof m.rate === "number"))?.machines[0];
  const at = first && L.machines.get(first.id);
  const full = ceiling(L);
  return at && full ? scaleLines(L).map((share) => {
    const e = el("span", { className: "scale", "aria-hidden": "true" }, exact(full * share));
    Object.assign(e.style, { right: `${L.w - at.x - (L.reach * share) / SWEEP + 6}px`, top: `${at.y - L.reach * share}px` });
    return e;
  }) : [];
}

/** What the height of a climb means, and which machine climbs highest where no figure under them tells. */
function note(best: MachineNode | null, name: boolean): void {
  let line = document.getElementById("map-note");
  if (!line) {
    line = el("p", { id: "map-note", className: "hint" });
    document.getElementById("map-title")?.after(line);
  }
  line.replaceChildren(...(best ? [el("span", {}, "Height is tok/s")] : []), ...(best && name ? [el("span", {}, ". Fastest: ", el("strong", { lang: "und", dir: "auto" }, best.label), " ", el("b", {}, formatCount(best.rate ?? 0)))] : []));
}

import { defined } from "../defined.ts";
import { pctOf } from "../pct.ts";
import { codepoint } from "../codepoint.ts";
import { graphemeSegmenter } from "../grapheme.ts";
import branches from "./branches.css" with { type: "text" };
import { mountPanes } from "./panes.ts";
import type { Item } from "./types.ts";
import { LAMP_NAME, LAMP_ORDER } from "./dashboard.ts";
import { adoptStyles, el, natural, refocus } from "./dom.ts";
import { CHAR_PX, ceiling, fastest, layout, onPaper, pickMachine, scaleLines, stepMachine, stepRow, SWEEP, textScale, type Layout, type Station, type TopologyView } from "./viz/flow.ts";
import type { Graph, MachineNode } from "./viz/model.ts";
import { formatCount } from "./bytes.ts";

adoptStyles(branches);

/** State lane titles: `LAMP_NAME` capitalized, in worst-first `LAMP_ORDER`. Capitalizes the
 * first code point, not UTF-16 unit: `charAt(0)` on an astral letter yields a lone surrogate,
 * whose `toUpperCase()` is a no-op, so the letter never capitalizes. */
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

/** The map as it stands: what was drawn, from what, and for whom. */
let drawn: {
  host: HTMLElement; panel: HTMLElement; from: string; L: Layout; view: () => TopologyView | null;
  tips: Map<string, string>; select: (id: string, focus: boolean) => void;
} | undefined;
let wired: HTMLElement | undefined;
/** The machine whose route is lit: under the pointer, or the one the arrow keys stand on. */
let traced: string | null = null;
/** Draws the last fleet again: the pane or the text size changed. */
let again: (() => void) | undefined;

const tile = (id: string | null): HTMLButtonElement | undefined =>
  id === null ? undefined : defined(drawn).panel.querySelector<HTMLButtonElement>(`[data-machine="${CSS.escape(id)}"]`) ?? undefined;

/** Lights the route to `id` and names the machine beside it, where the map has no room for all of it. */
function trace(id: string | null): void {
  if (!drawn) return;
  traced = id;
  drawn.view()?.onFocus(id);
  const tip = defined(document.getElementById("topo-tip"));
  const at = id === null ? undefined : drawn.L.machines.get(id);
  tip.hidden = !at;
  if (!at || id === null) return;
  tip.textContent = drawn.tips.get(id) ?? "";
  const { L, host } = drawn;
  const below = at.y + L.block + TIP_GAP_PX;
  tip.style.left = `${Math.max(0, Math.min(at.left, L.w - tip.offsetWidth))}px`;
  // Under its machine, or over it where it would run out of the map.
  tip.style.top = `${host.offsetTop + (below + tip.offsetHeight <= L.h ? below : Math.max(0, at.y - L.climb - tip.offsetHeight - TIP_GAP_PX))}px`;
}

/** Puts the keyboard on `id`: one stop in the tab order, the arrow keys go on from it. */
function stand(id: string | null): void {
  const to = tile(id);
  if (!to || !drawn) return;
  for (const b of drawn.panel.querySelectorAll<HTMLButtonElement>("[data-machine]")) b.tabIndex = b === to ? 0 : -1;
  to.focus({ preventScroll: true });
  // The button says which machine; its place says where the arrows stand, and that they wrapped (WCAG 4.1.3).
  const placed = [...drawn.L.machines.keys()];
  defined(document.getElementById("topo-live")).textContent = `${placed.indexOf(defined(id ?? undefined)) + 1} of ${placed.length}`;
}

/** Pointer and keys, once for the life of the page: the buttons under them come and go. */
function wire(host: HTMLElement, panel: HTMLElement): void {
  let frame = 0;
  let over: string | null = null;
  const held = () => (document.activeElement instanceof HTMLElement && panel.contains(document.activeElement) && document.activeElement.matches(":focus-visible") ? document.activeElement.dataset.machine ?? null : null);
  /** By the drawn climb, not the button's box: above its airway a cell leans. */
  const under = (e: MouseEvent): string | null => {
    const r = host.getBoundingClientRect();
    return drawn ? pickMachine(drawn.L, e.clientX - r.left - host.clientLeft, e.clientY - r.top - host.clientTop) : null;
  };
  panel.addEventListener("click", (e) => {
    if (e.detail > 1) return; // the second click of a double one took the pick back
    // A key or a screen reader presses the button itself, with no pointer to go by.
    const id = e.detail ? under(e) : (e.target as Element).closest<HTMLElement>("[data-machine]")?.dataset.machine;
    if (id) drawn?.select(id, true);
  });
  panel.addEventListener("pointermove", (e) => {
    if (e.pointerType === "touch") return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const id = under(e);
      panel.style.cursor = id ? "pointer" : "";
      if (id === over) return;
      over = id;
      trace(id ?? held());
    });
  });
  panel.addEventListener("pointerleave", () => {
    // A frame still pending from the last move would show the tip again after the pointer left.
    cancelAnimationFrame(frame);
    over = null;
    trace(held());
  });
  panel.addEventListener("focusin", () => { if (held()) trace(held()); });
  panel.addEventListener("focusout", (e) => {
    if (panel.contains(e.relatedTarget as Node | null)) return;
    trace(over);
    defined(document.getElementById("topo-live")).textContent = "";
  });
  panel.addEventListener("keydown", (e) => {
    const at = (e.target as HTMLElement).dataset.machine ?? null;
    if (!drawn || at === null || e.altKey || e.ctrlKey || e.metaKey) return;
    const ids = [...drawn.L.machines.keys()];
    const to = e.key === "ArrowRight" ? stepMachine(drawn.L, at, 1) : e.key === "ArrowLeft" ? stepMachine(drawn.L, at, -1)
      : e.key === "ArrowDown" ? stepRow(drawn.L, at, 1) : e.key === "ArrowUp" ? stepRow(drawn.L, at, -1)
      : e.key === "Home" ? ids[0] : e.key === "End" ? ids.at(-1) : undefined;
    if (to) { e.preventDefault(); stand(to); }
    else if (e.key === "Escape") trace(null);
  });
  new ResizeObserver(() => again?.()).observe(host);
  onPaper(host, () => again?.(), "15rem");
}

/** `ssh build-01.example.net` as its way in and its short name, where the short one is no other station's too. */
function calling(name: string, all: string[]): [string, string] {
  const [way, host] = name.split(" ");
  if (!host || (way !== "ssh" && way !== "provider")) return ["", name];
  // The first label of a host name; an address stays whole.
  const brief = (s: string) => /^(?:[^@]*@)?(?=[^.:@]*[a-z][^.:@]*(?:\.|$))[^.:@]+/i.exec(s)?.[0] ?? s;
  return [way, all.some((other) => other !== name && brief(other.split(" ")[1] ?? "") === brief(host)) ? host : brief(host)];
}

/** `label` for a place of `most` letters: its end where another name begins alike, so worker-07 does not read as "worker-…" beside worker-08. */
function apart(label: string, all: Iterable<string>, most: number): string {
  const letters = graphemeSegmenter ? Array.from(graphemeSegmenter.segment(label), (s) => s.segment) : Array.from(label);
  if (letters.length <= most || most < 3) return label; // the rest is cut by the sheet
  const others = [...all].filter((o) => o !== label);
  const head = letters.slice(0, most - 1).join("");
  if (!others.some((o) => o.startsWith(head))) return label;
  const tail = letters.slice(1 - most).join("");
  const part = /^[^-_./ ]*[-_./ ]+(.+)$/.exec(tail)?.[1];
  return `…${part && !others.some((o) => o.endsWith(part)) ? part : tail}`;
}
/** Least width of a letter of a machine's name, by lines of text. */
const NAME_PX = [0, 6.6, 7.6, 8.6];

/** The name over a station, and its machines by state. */
function heading(s: Station, L: Layout, name: string, captions: string[], short: string): HTMLElement {
  const roomy = L.climb >= 36 * L.text;
  const room = s.width - L.hub * 2 - 9;
  const fits = (...s: string[]) => s.join(" ").length * CHAR_PX * L.text <= room;
  const line = captions.find((c) => fits(c)) ?? short;
  // On one line the name goes first: a count that would cut it stays in the machines' tips.
  const e = el("div", { className: `station${roomy ? "" : " low"}` }, el("strong", { lang: "und", dir: "auto" }, name), ...(roomy ? [" ", node(line, "hint")] : fits(name, short) ? [" ", node(short, "hint")] : []));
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
  // Telemetry ticks redraw with only `activity` changed, which no button shows. Rebuilding then
  // would drop a click held across the tick and focus the focused button again.
  const from = JSON.stringify([mode, w, h, text, emptyFleet, graph.selected, graph.machines, items.map((i) => [i.profile, i.repo, i.machine])]);
  if (drawn?.panel === panel && drawn.from === from) {
    show(view(), graph, drawn.L);
    return;
  }
  const groups = new Map<string, MachineNode[]>();
  // Label identity folds to NFC like the group names: the same repo spelled NFD by one
  // machine and NFC by another ("cafe\u0301" vs "café") is one visible label, so the duplicate
  // check must compare the folded form or it strips the disambiguating id from neither.
  const labels = new Set<string>();
  const duplicates = new Set<string>();
  const states = new Map<string, string>();
  graph.machines.forEach((m, index) => {
    const i = defined(items[index]);
    states.set(m.id, i.machine);
    const name = (mode === "state" ? titleOf(m.lamp) : mode === "backend" || mode === "links" ? m.backend :
      mode === "repo" ? i.repo || "No repository" : i.profile).normalize("NFC");
    if (!groups.has(name)) groups.set(name, []);
    defined(groups.get(name)).push(m);
    const label = m.label.normalize("NFC");
    if (labels.has(label)) duplicates.add(label);
    labels.add(label);
  });
  // State rows tie-break on the group name (codepoint): two groups share a lamp, so lamp order alone would leave their order to group-insertion order.
  const rows = [...groups].sort(([a, left], [b, right]) => mode === "state"
    ? LAMP_ORDER.indexOf(defined(left[0]).lamp) - LAMP_ORDER.indexOf(defined(right[0]).lamp) || codepoint(a, b)
    : right.length - left.length || natural(a, b));
  // Connections: a row of its own for every backend or SSH host, named with how it is reached.
  const names = rows.map(([name]) => name);
  const called = new Map(names.map((name) => [name, calling(name, names)]));
  const L = layout(rows.map(([name, machines]) => ({ name, machines, chars: defined(called.get(name))[1].length, caption: mode === "links" ? linkOf(name).length + 14 : 0 })), w, h, text, mode === "links");
  const best = fastest(L);
  const tips = new Map<string, string>();
  const fragment = document.createDocumentFragment();
  const stop = tile0(graph, L);
  for (const s of L.stations) {
    const counts = { running: 0, failed: 0, caution: 0, idle: 0 };
    for (const m of s.machines) counts[m.lamp]++;
    const total = s.machines.length;
    const summary = LAMP_ORDER.filter((lamp) => counts[lamp]).map((lamp) => `${counts[lamp]}\u00a0${LAMP_NAME[lamp]}`).join(", ");
    const [way, name] = defined(called.get(s.name));
    // From the most telling to the shortest: a station shows the first that it has room for.
    const captions = mode === "links" ? [`${linkOf(s.name)} · ${counts.running}/${total}\u00a0running`, linkOf(s.name)]
      : mode === "state" ? [`${total} of ${items.length}`] : [way && `${way} · ${summary}`, summary, `${counts.running} of ${total} running`].filter(Boolean);
    const lane = el("div", { className: "lane", role: "group", "aria-label": `${s.name}, ${summary}` },
      heading(s, L, name, captions, counts.running === total || mode === "state" ? String(total) : `${counts.running}/${total}`));
    for (const m of s.machines) {
      const at = defined(L.machines.get(m.id));
      const machine = defined(states.get(m.id));
      const rate = typeof m.rate === "number" && Number.isFinite(m.rate) ? m.rate : null;
      const percent = pctOf(rate, best?.rate);
      const flight = m.flight ? `${m.flight} in flight` : "";
      const title = [...new Set([m.label, m.backend, m.detail, machine, m.id])].join(" · ");
      const button = el("button", { type: "button", className: `spot ${m.lamp}`, "aria-pressed": String(graph.selected === m.id),
        "aria-label": `${title}${flight ? ` · ${flight}` : ""}${percent === null ? "" : ` · ${Math.round(percent)}% of the fastest visible rate`}` });
      // The mark tells the state; one other than running is spelled out too, in place of the rate it no longer has.
      const reading = rate !== null && m.lamp === "running" ? el("span", { className: "rate" }, el("b", {}, formatCount(rate)), node(" tok/s", "unit"))
        : m.lamp === "running" ? node(m.detail, "hint") : node(machine, "state");
      const beside = L.lines === 1 && L.pitch >= 92 * text;
      const room = L.pitch / text - 6 - (beside ? defined(reading.textContent).length * defined(NAME_PX[1]) + 6 : 0);
      if (L.lines) button.append(el("strong", { lang: "und", dir: "auto" }, apart(m.label, labels, Math.floor(room / defined(NAME_PX[L.lines])))));
      if (L.lines > 1 || beside) button.append(" ", reading);
      const more = [m.age, flight].filter(Boolean).join(" · ");
      if (L.lines > 2 && more) button.append(" ", node(more, "hint"));
      Object.assign(button.style, { left: `${at.left}px`, top: `${at.y - L.climb}px`, width: `${L.pitch}px`, height: `${L.climb + L.block}px`, paddingTop: `${L.climb + Math.min(L.block, L.mark + 5)}px` });
      button.dataset.machine = m.id;
      button.dataset.focusKey = `tile:${m.id}`;
      button.tabIndex = m.id === stop ? 0 : -1;
      // A name that two machines share takes its id along.
      tips.set(m.id, [m.label, duplicates.has(m.label.normalize("NFC")) ? m.id : "", m.detail, m.backend, machine, m.age, flight].filter((v, i, all) => v && all.indexOf(v) === i).join(" · "));
      lane.append(button);
    }
    fragment.append(lane);
  }
  fragment.append(...scale(L));
  if (!rows.length) fragment.append(el("p", { className: "hint" }, emptyFleet || "No machine matches. Clear the filters to see the fleet."));
  note(best);
  panel.className = `lines-${L.lines}`;
  const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const inside = before && panel.contains(before) ? before : null;
  panel.replaceChildren(fragment);
  drawn = { host, panel, from, L, view, tips, select };
  show(view(), graph, L);
  // A machine that left the fleet takes the focused button along: the page's reading order goes on at the heading below.
  refocus(inside, panel, document.getElementById("machine-title") ?? undefined);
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

/** What the height of a climb means, and which machine climbs highest. */
function note(best: MachineNode | null): void {
  let line = document.getElementById("map-note");
  if (!line) {
    line = el("p", { id: "map-note", className: "hint" });
    document.getElementById("map-title")?.after(line);
  }
  line.replaceChildren(...(best ? ["Height is tok/s. Fastest: ", el("strong", { lang: "und", dir: "auto" }, best.label), " ", el("b", {}, formatCount(best.rate ?? 0))] : []));
}

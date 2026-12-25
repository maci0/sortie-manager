import { defined } from "../defined.ts";
import { codepoint } from "../codepoint.ts";
import { isUp } from "../machinestate.ts";
import { disclosure as dashCard } from "./disclosure.ts";
import { profilePanel, type Sampling } from "./profile-views.ts";
import type { Item, Run } from "./types.ts";
import { lampOf, LAMP_COLOR } from "./viz/model.ts";
import { SERIES } from "./series.ts";
import { adoptStyles, el, svg } from "./dom.ts";
import { breakdown, head, DASH_ROWS, LAMP_ORDER, LAMP_NAME, type Breakdown } from "./dashboard.ts";
import { dateOf, parseInstantMs } from "./time.ts";
import styles from "./insights.css" with { type: "text" };

adoptStyles(styles);

type Session = { machine: string; created: string; profile: string };

export function sessionAges(items: Session[], now: number): number[] {
  // A non-finite clock names no age: `now - at` would be NaN/Infinity, and a NaN
  // age poisons the median and breaks the sort ordering below (comparators
  // returning NaN are treated as 0, leaving ages unsorted). No ages, like no dates.
  if (!Number.isFinite(now)) return [];
  const ages: number[] = [];
  for (const i of items) {
    const at = parseInstantMs(i.created);
    if (at !== null) ages.push(Math.max(0, now - at) / 1000);
  }
  return ages.sort((a, b) => b - a);
}

function caption(text: string): HTMLElement {
  const label = document.createElement("span");
  label.textContent = text;
  label.style.color = "var(--dim)";
  label.style.fontSize = "var(--step--1)";
  return label;
}

/** Group name, bar split by state and count. Click to filter the fleet by group. */
function breakdownRow(card: string, r: Breakdown, filterText: string, max: number, setFilter: (key: string) => void): HTMLElement {
  const bar = el("span", { className: "stack" });
  for (const lamp of LAMP_ORDER) {
    if (!r.lamps[lamp]) continue;
    const part = el("span", { className: lamp, "aria-hidden": "true" });
    part.style.flexGrow = String(r.lamps[lamp]);
    bar.append(part);
  }
  bar.style.width = `${100 * r.total / max}%`;
  bar.setAttribute("role", "img");
  bar.setAttribute("aria-label", LAMP_ORDER.filter((l) => r.lamps[l]).map((l) => `${LAMP_NAME[l]} ${r.lamps[l]}`).join(", "));
  const nameSpan = el("span", { className: "name" }, r.key);
  nameSpan.title = r.key;
  const b = el("button", { type: "button", className: "dash-row" }, nameSpan, el("span", { className: "track" }, bar), el("span", { className: "num" }, String(r.total)));
  b.setAttribute("aria-label", `${r.key}, ${r.total} ${r.total === 1 ? "machine" : "machines"}, filter the fleet to ${filterText}`);
  b.dataset.focusKey = `dash:${card}:${filterText}`;
  b.addEventListener("click", () => setFilter(filterText));
  return el("li", {}, b);
}

// Overflow rows beyond DASH_ROWS expand in place, like the lanes tiles (`lanes.ts`):
// a plain "and N more" hint was a dead end — the rows it counted were reachable only by
// clearing filters and scanning the fleet list by eye. The choice is kept across poll
// rebuilds, like the disclosure folded-memory in `disclosure.ts`.
const dashExpanded = new Set<string>();
let overflowSeq = 0;

function overflowRow(title: string, rest: HTMLElement[], collapsed: string): HTMLElement {
  const more = el("button", { type: "button", className: "mini dash-more" });
  more.dataset.focusKey = `dash-more:${title}`;
  function show(open: boolean) {
    for (const row of rest) row.hidden = !open;
    if (open) dashExpanded.add(title);
    else dashExpanded.delete(title);
    more.setAttribute("aria-expanded", String(open));
    more.setAttribute("aria-controls", rest.map((r) => { if (!r.id) r.id = `dash-overflow-${overflowSeq++}`; return r.id; }).join(" "));
    more.textContent = open ? `Fold to ${DASH_ROWS} rows` : collapsed;
    more.setAttribute("aria-label", `${more.textContent} in ${title}`);
  }
  show(dashExpanded.has(title));
  more.onclick = () => show(more.getAttribute("aria-expanded") !== "true");
  return el("li", { className: "hint" }, more);
}

function breakdownCard(setFilter: (key: string) => void, title: string, rows: Breakdown[], filterOf: (key: string) => string = (k) => k, empty = "sortie ls returned no machines."): HTMLElement {
  const h = head(rows, DASH_ROWS);
  const rest = rows.slice(h.shown.length).map((r) => breakdownRow(title, r, filterOf(r.key), defined(rows[0]).total, setFilter));
  return dashCard(title, rows.length ? el("ul", { className: "dash-list" }, ...h.shown.map((r) => breakdownRow(title, r, filterOf(r.key), defined(rows[0]).total, setFilter)), ...rest, ...(rest.length ? [overflowRow(title, rest, `and ${h.restGroups} more with ${h.restMachines} ${h.restMachines === 1 ? "machine" : "machines"}`)] : [])) : el("p", { className: "status-line good" }, empty));
}

/** Axis values from 0 in even whole-number steps (1, 2, 5, 10, 20, ...), at most four steps, never above `count`. */
export function countTicks(count: number): number[] {
  if (!Number.isFinite(count) || count < 1) return [0];
  let step = 1;
  for (let i = 0; Math.floor(count / step) > 4; i++) step = defined([2, 5, 10][i % 3]) * 10 ** Math.floor(i / 3);
  return Array.from({ length: Math.floor(count / step) + 1 }, (_, i) => i * step);
}

/** Where the arrow keys left the chart cursor, while the chart has focus. Kept across the rebuild each poll makes. */
let cursorAt: number | null = null;

function timeline(items: Session[], now: number, duration: (seconds: number) => string) {
  const card = dashCard("Current sessions by creation time");
  card.classList.add("timeline");
  const ages = sessionAges(items, now);
  const count = ages.length;
  if (!count) {
    card.append(caption("Creation times unavailable"));
    return card;
  }
  const mid = Math.floor(count / 2);
  const median = (defined(ages[mid]) + defined(ages[count - 1 - mid])) / 2;
  const latest = defined(ages[count - 1]);
  const span = Math.max(60, defined(ages[0]) - latest);
  // `timeZoneName: "short"` keeps the fall-back repeated hour readable (1:30 AM EDT vs EST);
  // without it two instants an hour apart label identically on the axis that night.
  const label = (age: number) => dateOf(now - age * 1000)?.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short" }) ?? "n/a";
  const detail = caption(`Median age ${duration(median)} · ${count} ${count === 1 ? "start" : "starts"}${count === items.length ? "" : ` · ${items.length - count} undated`}`);
  const plot = svg("svg", { viewBox: "0 0 600 100", preserveAspectRatio: "none", width: "100%", height: 100, "aria-hidden": "true" });
  const ticks = el("div", { className: "ticks", "aria-hidden": "true" });
  for (const value of countTicks(count)) {
    const y = 92 - 84 * value / count;
    const tick = el("span", {}, String(value));
    tick.style.top = `${y}%`;
    ticks.append(tick);
    plot.append(svg("line", { x1: 0, x2: 600, y1: y, y2: y, stroke: "var(--grid)", "stroke-opacity": 0.35, "stroke-dasharray": "3 4", "vector-effect": "non-scaling-stroke" }));
  }
  // Cumulative starts for sessions still listed, never a reconstruction of historical fleet size.
  // The trace stops short of the edge so the end marker fits inside a narrow chart.
  const end = 584;
  let path = "M0 92";
  for (const [j, age] of ages.entries()) path += `H${Math.round(end * (1 - (age - latest) / span))}V${(92 - 84 * (j + 1) / count).toFixed(2)}`;
  path += `H${end}`;
  plot.append(svg("path", { d: `${path}V92Z`, fill: defined(SERIES[0]), "fill-opacity": 0.12 }),
    svg("path", { d: path, stroke: defined(SERIES[0]), "stroke-width": 2, "vector-effect": "non-scaling-stroke", fill: "none", "stroke-linejoin": "miter" }),
    // The viewBox stretches with the card; a square cap on a non-scaling stroke stays square.
    svg("path", { d: `M${end} 8h0`, stroke: defined(SERIES[0]), "stroke-width": 9, "stroke-linecap": "square", "vector-effect": "non-scaling-stroke", fill: "none" }));
  const axis = caption(label(latest + span));
  axis.className = "time-axis";
  axis.append(caption(label(latest)));
  const cursor = svg("line", { y1: 0, y2: 92, stroke: "var(--text)", "vector-effect": "non-scaling-stroke", visibility: "hidden" });
  plot.append(cursor);
  const summary = detail.textContent;
  let fraction = 0;
  const showAt = (next: number) => {
    fraction = Math.max(0, Math.min(1, next));
    const age = latest + (1 - fraction) * span;
    const index = ages.findIndex((a) => a < age);
    cursor.setAttribute("visibility", "visible");
    cursor.setAttribute("x1", String(fraction * end));
    cursor.setAttribute("x2", String(fraction * end));
    detail.textContent = `${label(age)} · ${index < 0 ? count : index} of ${count} already created`;
  };
  plot.onpointermove = (e) => {
    const rect = plot.getBoundingClientRect();
    showAt((e.clientX - rect.left) / rect.width * 600 / end);
  };
  plot.onpointerleave = () => { detail.textContent = summary; cursor.setAttribute("visibility", "hidden"); };
  // Keyboard cursor: the pointer sweep above is the only way to read a point on the
  // cumulative line, so a keyboard/switch user gets only the median summary (WCAG
  // 2.1.1). Arrow keys move the same cursor; the detail line is a live region only
  // while the chart holds focus, so pointer sweeps do not flood a screen reader.
  const chart = el("div", { className: "plot", role: "img" }, ticks, plot);
  chart.tabIndex = 0;
  chart.dataset.focusKey = "chart:starts";
  chart.setAttribute("aria-label", `${count} current ${count === 1 ? "session" : "sessions"} created between ${label(latest + span)} and ${label(latest)}. Median age ${duration(median)}. Arrow keys move through the starts.`);
  chart.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowUp") { e.preventDefault(); showAt(fraction + 1 / 40); }
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") { e.preventDefault(); showAt(fraction - 1 / 40); }
    else if (e.key === "Home") { e.preventDefault(); showAt(0); }
    else if (e.key === "End") { e.preventDefault(); showAt(1); }
    else if (e.key === "Escape") { detail.textContent = summary; cursor.setAttribute("visibility", "hidden"); cursorAt = null; return; }
    else return;
    cursorAt = fraction;
  });
  // Read before the page drops the old chart, whose blur clears it.
  let resume = cursorAt;
  chart.addEventListener("focus", () => {
    detail.setAttribute("role", "status");
    if (resume !== null) showAt(resume);
    cursorAt = resume;
    resume = null;
  });
  chart.addEventListener("blur", () => { detail.removeAttribute("role"); detail.textContent = summary; cursor.setAttribute("visibility", "hidden"); cursorAt = null; });
  card.append(detail, chart, axis);
  return card;
}

function profiles(items: Session[], filter: (key: string) => void, view: string) {
  const card = dashCard(view ? "Machine states" : "Profile mix");
  const row = el("div", { className: "mix" });
  const ring = svg("svg", { viewBox: "0 0 120 120", width: "44%", height: 144, "aria-hidden": "true" });
  const list = el("div", { className: "legend" });
  list.tabIndex = 0;
  list.dataset.focusKey = "legend";
  list.setAttribute("role", "region");
  list.setAttribute("aria-label", view ? "Machine state counts" : "Profile counts");
  const groups = breakdown(items, (i) => view ? i.machine : i.profile);
  // Every state keeps its own lamp color; profiles past the fifth share one arc and color.
  const own = view ? groups.length : 5;
  const colorOf = (index: number) => view ? LAMP_COLOR[lampOf(defined(groups[index]).key)] : defined(SERIES[Math.min(own, index)]);
  const segments = groups.slice(0, own).map((g) => g.total);
  if (groups.length > own) segments.push(groups.slice(own).reduce((a, b) => a + b.total, 0));
  let start = 0;
  segments.forEach((total, index) => {
    const share = 100 * total / items.length;
    const arc = svg("circle", { cx: 60, cy: 60, r: 49, fill: "none", stroke: colorOf(index), "stroke-width": 13,
      pathLength: 100, "stroke-dasharray": `${share - Math.min(share / 8, segments.length > 1 ? 1 : 0)} 100`,
      "stroke-dashoffset": -start, transform: "rotate(-90 60 60)" });
    start += share;
    ring.append(arc);
  });
  groups.forEach(({ key, total }, index) => {
    const marker = el("span", { className: "lamp", "aria-hidden": "true" });
    marker.style.background = colorOf(index);
    const percent = (100 * total / items.length).toFixed(1);
    const button = el("button", { type: "button", className: "dash-row" }, marker,
      el("span", { className: "name", title: key }, key), String(total), el("span", { className: "share" }, `(${Number(percent)}%)`));
    button.setAttribute("aria-label", `${key}, ${total} of ${items.length}, ${percent} percent`);
    button.dataset.focusKey = `profile:${key}`;
    button.onclick = () => filter(key);
    list.append(button);
  });
  // SVG text uses viewBox units to scale with the ring.
  const value = svg("text", { x: 60, y: 64, "text-anchor": "middle", fill: "var(--text)", "font-size": 28, "font-weight": 700, "font-family": "var(--num)" });
  value.textContent = String(items.length);
  const unit = svg("text", { x: 60, y: 80, "text-anchor": "middle", fill: "var(--dim)", "font-size": 11 });
  unit.textContent = items.length === 1 ? "session" : "sessions";
  ring.append(value, unit);
  row.append(ring, list);
  card.append(row);
  return card;
}

function insights(view: string, items: Session[], now: number, duration: (seconds: number) => string, filter: (key: string) => void): HTMLElement {
  const host = el("div", { className: "wide charts" });
  host.append(timeline(items, now, duration), profiles(items, filter, view));
  return host;
}

type Context = Sampling & {
  view: string;
  now: number;
  duration: (s: number) => string;
  since: (stamp: string) => string;
  setFilter: (key: string) => void;
  changeView: (profile: string) => void;
  select: (id: string, focus: boolean) => void;
  shortName: (item: Item) => string;
  hubOf: (item: Item) => string;
  runs: Record<string, Run | { error: string }>;
  tokRate: (id: string) => number | null;
  tok: (rate: number) => string;
  sorters: Record<"state" | "rate" | "oldest", (a: Item, b: Item) => number>;
};

const scrollRegions = () => [...document.querySelectorAll<HTMLElement>('#dashboard [role="region"][data-focus-key]')];
let shownView: string | undefined;

/** Scrolls each region back to where it was once the page has swapped the new cards in. A replaced or re-attached element starts at the top. */
function keepScroll(view: string): void {
  const same = view === shownView;
  shownView = view;
  const kept = new Map(same ? scrollRegions().filter((r) => r.scrollTop || r.scrollLeft).map((r) => [r.dataset.focusKey, [r.scrollTop, r.scrollLeft] as const]) : []);
  if (!kept.size) return;
  requestAnimationFrame(() => {
    for (const region of scrollRegions()) {
      const at = kept.get(region.dataset.focusKey);
      if (at) [region.scrollTop, region.scrollLeft] = at;
    }
  });
}

export function overview(items: Item[], ctx: Context): HTMLElement[] {
  const { view, now, duration, since, setFilter, changeView, select, shortName, hubOf, runs, tokRate, tok, sorters } = ctx;
  keepScroll(view);
  /** Start-page machine row with lamp, name, figure and location. Click to open. */
  function machineRow(card: string, i: Item, figure: string): HTMLElement {
    const nameSpan = el("span", { className: "name" }, shortName(i));
    nameSpan.title = shortName(i);
    const whereSpan = el("span", { className: "where" }, hubOf(i));
    whereSpan.title = hubOf(i);
    const b = el("button", { type: "button", className: "dash-row" }, el("span", { className: "visually-hidden" }, `${i.machine}: `), el("span", { className: `lamp ${lampOf(i.machine)}`, "aria-hidden": "true" }), nameSpan, whereSpan, el("span", { className: figure === i.machine ? `num ${lampOf(i.machine)}` : "num" }, figure));
    b.dataset.focusKey = `machine:${card}:${i.id}`;
    b.addEventListener("click", (e) => select(i.id, e.detail === 0));
    return el("li", {}, b);
  }

  function machineCard(title: string, list: Item[], figure: (i: Item) => string, empty: string): HTMLElement {
    const rest = list.slice(DASH_ROWS).map((i) => machineRow(title, i, figure(i)));
    return dashCard(title, list.length ? el("ul", { className: "dash-list" }, ...list.slice(0, DASH_ROWS).map((i) => machineRow(title, i, figure(i))), ...rest, ...(rest.length ? [overflowRow(title, rest, `and ${rest.length} more`)] : [])) : el("p", { className: "status-line good" }, empty));
  }

  // Codepoint id tie-break: equal sorter keys must order identically on every replay, never by input order.
  const attention = items.filter((i) => ["failed", "caution"].includes(lampOf(i.machine))).sort((a, b) => sorters.state(a, b) || codepoint(a.id, b.id));
  const fastest = items.filter((i) => tokRate(i.id) !== null).sort((a, b) => sorters.rate(a, b) || codepoint(a.id, b.id));
  const oldest = [...items].sort((a, b) => sorters.oldest(a, b) || codepoint(a.id, b.id));
  const labeled = items.flatMap((i) => (i.labels ?? []).map((label) => ({ machine: i.machine, label })));
  return [
    ...(view ? profilePanel(view, items, runs, select, ctx) : []),
    insights(view, items, now, duration, view ? setFilter : changeView),
    ...(attention.length ? [machineCard("Needs attention", attention, (i) => i.machine, "")] : []),
    breakdownCard(setFilter, "Backends", breakdown(items, hubOf), (k) => k.split(" ").pop() ?? k),
    breakdownCard(setFilter, "Repositories", breakdown(items, (i) => i.repo ?? "no repo")),
    ...(labeled.length ? [breakdownCard(setFilter, "Labels", breakdown(labeled, (x) => x.label))] : []),
    ...(items.some((i) => i.profile === "gauntlet") || fastest.length ? [
      machineCard("Top throughput", fastest, (i) => `${tok(tokRate(i.id) ?? 0)} tok/s`, "No gauntlet rates yet."),
      breakdownCard(setFilter, "Gauntlet versions", breakdown(items.filter((i) => i.gauntlet_version), (i) => i.gauntlet_version ?? "n/a"), undefined, "No gauntlet versions reported."),
      machineCard(
        "Idle gauntlet machines",
        items.filter((i) => {
          const r = runs[i.id];
          return isUp(i.machine) && r !== undefined && !("error" in r) && r.started !== null && r.inFlight === 0 && tokRate(i.id) === 0;
        }),
        (i) => since(i.created),
        "No idle gauntlet machines detected.",
      ),
    ] : []),
    machineCard("Oldest sessions", oldest, (i) => since(i.created), "sortie ls returned no machines."),
  ];
}

import { defined } from "../defined.ts";
import { codepoint } from "../codepoint.ts";
import { isUp } from "../machinestate.ts";
import { sumTrends, TREND_SPAN_S, TREND_SPANS } from "../trend.ts";
import { disclosure as dashCard } from "./disclosure.ts";
import { profilePanel, type Sampling } from "./profile-views.ts";
import type { FleetStats } from "./gauntlet.ts";
import type { Item, Run } from "./types.ts";
import { lampOf, type Lamp } from "./viz/model.ts";
import { adoptStyles, byId, el, svg } from "./dom.ts";
import { breakdown, head, DASH_ROWS, LAMP_ORDER, LAMP_NAME, type Breakdown } from "./dashboard.ts";
import { calling, figure, fullScale, spanOf, sparkline, stateBar, timeAxis, timeTicks } from "./instrument.ts";
import { parseInstantMs, when } from "./time.ts";
import styles from "./insights.css" with { type: "text" };

adoptStyles(styles);

/** Machines that still get a line of their own. More are drawn as one chart. */
const NAMED = 9;
/** Group names shown on one line before "and N more". */
const NAMES = 12;

function ageOfItem(created: string, now: number): number | undefined {
  const at = parseInstantMs(created);
  return at === null ? undefined : Math.max(0, now - at) / 1000;
}

export function sessionAges(items: { created: string }[], now: number): number[] {
  // Without a finite clock there are no ages: a NaN one would spoil the median, and a comparator that returns NaN
  // leaves the list unsorted.
  if (!Number.isFinite(now)) return [];
  const ages: number[] = [];
  for (const i of items) {
    const age = ageOfItem(i.created, now);
    if (age !== undefined) ages.push(age);
  }
  return ages.sort((a, b) => b - a);
}

/** The middle of a sorted list, or null for an empty one. */
export function median(sorted: number[]): number | null {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length ? defined(sorted[mid]) / 2 + defined(sorted[sorted.length - 1 - mid]) / 2 : null;
}

const machines = (n: number): string => `${n} ${n === 1 ? "machine" : "machines"}`;
const lampMark = (lamp: Lamp) => el("span", { className: `lamp ${lamp}`, "aria-hidden": "true" });
const dim = (text: string) => el("span", { className: "dim" }, text);

/** Titles of the lists whose folded rows are shown: kept here, since every poll builds the lists again. */
const dashExpanded = new Set<string>();
let overflowSeq = 0;

/** `items` as a list that shows the first `keep` and builds the others lazily behind one button. */
function folding<T>(title: string, className: string, items: readonly T[], build: (item: T) => HTMLElement, keep: number, collapsed: (rest: number) => string, fold = `Fold to ${DASH_ROWS} rows`): HTMLElement {
  const shown = items.slice(0, keep).map(build);
  const tail = items.slice(keep);
  if (!tail.length) return el("ul", { className }, ...shown);
  const more = el("button", { type: "button", className: "mini dash-more" });
  more.dataset.focusKey = `dash-more:${title}`;
  const hint = el("li", { className: "hint" }, more);
  const listId = `dash-overflow-${overflowSeq++}`;
  let rest: HTMLElement[] | null = null;
  function show(open: boolean) {
    if (open && rest === null) {
      rest = tail.map(build);
      hint.before(...rest);
    }
    if (rest) for (const row of rest) row.hidden = !open;
    if (open) dashExpanded.add(title);
    else dashExpanded.delete(title);
    more.setAttribute("aria-expanded", String(open));
    more.setAttribute("aria-controls", rest ? rest.map((r) => { if (!r.id) r.id = `dash-overflow-${overflowSeq++}`; return r.id; }).join(" ") : listId);
    more.textContent = open ? fold : collapsed(tail.length);
    more.setAttribute("aria-label", `${more.textContent} in ${title}`);
  }
  const ul = el("ul", { className, id: listId }, ...shown, hint);
  show(dashExpanded.has(title));
  more.onclick = () => show(more.getAttribute("aria-expanded") !== "true");
  return ul;
}

/** Axis values from 0 in even whole-number steps (1, 2, 5, 10, 20, ...), at most four steps, never above `count`. */
export function countTicks(count: number): number[] {
  if (!Number.isFinite(count) || count < 1) return [0];
  let step = 1;
  for (let i = 0; Math.floor(count / step) > 4; i++) step = defined([2, 5, 10][i % 3]) * 10 ** Math.floor(i / 3);
  return Array.from({ length: Math.floor(count / step) + 1 }, (_, i) => i * step);
}

export type Context = Sampling & {
  view: string;
  now: number;
  duration: (s: number) => string;
  since: (stamp: string) => string;
  setFilter: (key: string) => void;
  changeView: (profile: string) => void;
  select: (id: string, focus: boolean) => void;
  shortName: (item: Item) => string;
  runs: Record<string, Run | { error: string }>;
  /** Gauntlet totals of the whole fleet: undefined before the first answer, null while a filter narrows the page or when no machine answered. */
  fleet: (FleetStats & { live: number | null }) | null | undefined;
  /** When `runs` and `fleet` were read, in epoch ms. 0 before the first answer. */
  readAt: number;
  tokRate: (id: string) => number | null;
  tok: (rate: number) => string;
  /** "216 ok, 6 timed out", without the zero counts. */
  outcomes: (s: FleetStats) => string;
  linesChanged: (s: FleetStats) => string;
  sorters: Record<"state" | "rate" | "oldest", (a: Item, b: Item) => number>;
};

/** Start-page machine row with lamp, name, figure and location. Click to open. */
function machineRow(card: string, i: Item, value: string, { shortName, hubOf, hostOf, select }: Context, ...more: HTMLElement[]): HTMLElement {
  const nameSpan = el("span", { className: "name" }, shortName(i));
  nameSpan.title = shortName(i);
  const whereSpan = el("span", { className: "where" }, hostOf(hubOf(i)));
  whereSpan.title = hubOf(i);
  const b = el("button", { type: "button", className: "dash-row" }, el("span", { className: "visually-hidden" }, `${i.machine}: `), lampMark(lampOf(i.machine)), nameSpan, whereSpan, ...more, el("span", { className: "num" }, value));
  b.dataset.focusKey = `machine:${card}:${i.id}`;
  b.addEventListener("click", (e) => select(i.id, e.detail === 0));
  return el("li", {}, b);
}

/** Does anything need me? The machines in trouble, worst first, or one quiet line. */
function attention(items: Item[], ctx: Context): HTMLElement {
  const { sorters, since } = ctx;
  const counts: Record<Lamp, number> = { running: 0, caution: 0, failed: 0, idle: 0 };
  const list: Item[] = [];
  for (const i of items) {
    const lamp = lampOf(i.machine);
    counts[lamp]++;
    if (lamp === "failed" || lamp === "caution") list.push(i);
  }
  // Codepoint id tie-break: equal sorter keys must order identically on every replay, never by input order.
  list.sort((a, b) => sorters.state(a, b) || codepoint(a.id, b.id));
  if (!list.length) {
    const rest = [["running", counts.running], ["idle", counts.idle]] as const;
    return el("p", { className: "nominal wide" }, lampMark(counts.running ? "running" : "idle"), "Nothing needs attention", dim(rest.filter(([, n]) => n).map(([lamp, n]) => `${n} ${LAMP_NAME[lamp]}`).join(", ")));
  }
  const title = "Needs attention";
  const card = dashCard(title, folding(title, "dash-list trouble", list, (i) => {
    const row = machineRow(title, i, since(i.created), ctx, el("span", { className: "where repo", title: i.repo ?? "no repo" }, i.repo ?? "no repo"));
    defined(row.firstElementChild).children[2]?.after(el("span", { className: `state ${lampOf(i.machine)}`, "aria-hidden": "true" }, i.machine));
    return row;
  }, DASH_ROWS, (rest) => `and ${rest} more`));
  card.classList.add("wide", "attention");
  card.querySelector("h3")?.append(" ", dim((["failed", "caution"] as const).filter((lamp) => counts[lamp]).map((lamp) => `${counts[lamp]} ${LAMP_NAME[lamp]}`).join(", ")));
  return card;
}

/** Where the pointer rests on a chart, by the chart's name, and what stops the wait for it to leave. */
const pointer = new Map<string, { at: number; wait: AbortController }>();
/** Shows on `plot` what the pointer is over, and shows it again when a poll has built the chart anew under a pointer that rests. */
function follow(chart: string, plot: Element, under: (e: PointerEvent) => number, show: (at: number) => void, leave: () => void): void {
  const off = () => { pointer.get(chart)?.wait.abort(); pointer.delete(chart); leave(); };
  const over = (at: number): AbortSignal => {
    pointer.get(chart)?.wait.abort();
    const wait = new AbortController();
    pointer.set(chart, { at, wait });
    show(at);
    return wait.signal;
  };
  plot.addEventListener("pointermove", (e) => { over(under(e as PointerEvent)); });
  plot.addEventListener("pointerleave", off);
  const rests = pointer.get(chart);
  if (!rests) return;
  // A pointer that the browser never reported over the new chart does not leave it either.
  document.addEventListener("pointermove", (e) => { if (!plot.contains(e.target as Node)) off(); }, { signal: over(rests.at) });
}

/** Spans the rate chart can show: an hour, two, three or six. A young fleet fills its chart, as a young stream fills the machine page's. */
const WINDOWS = [6, 12, 18, TREND_SPANS];
/** The span the keyboard reads on the rate chart, counted back from the newest. Kept across the rebuild each poll makes. */
let rateAt: number | null = null;

/** The rate over the last hours, one step for each span of ten minutes, and a playhead that reads one of them. `trend` is null until the first answer. */
function rateChart(trend: readonly (number | null)[] | null, ran: number, { readAt, now, tok }: Context): HTMLElement {
  const known = trend?.filter((v) => v !== null) ?? [];
  const quarters = (width: number) => [0, 25, 50, 75, 100].map((y) => svg("line", { x1: 0, x2: width, y1: y, y2: y, stroke: y === 100 ? "var(--grid)" : "var(--seam)", "vector-effect": "non-scaling-stroke" }));
  const says = el("p");
  const head = (range: string) => el("div", { className: "rate-head" }, el("p", {}, `Finished reviews${range}`), says);
  if (!trend || !known.length) {
    says.textContent = trend ? "No run has started" : "";
    return el("div", { className: "rate-chart" }, head(""), el("div", { className: "rate-plot", ariaHidden: "true" }, sparkline([], 1, ...quarters(1))));
  }
  const shown = defined(WINDOWS.find((n) => n >= trend.length - trend.findIndex((v) => v !== null)) ?? WINDOWS.at(-1));
  const values = trend.slice(-shown);
  const peak = Math.max(...known);
  const top = fullScale(peak);
  const spanMs = TREND_SPAN_S * 1000;
  const end = readAt || now, start = end - values.length * spanMs;
  const span = (n: number) => {
    const from = start + n * spanMs, to = from + spanMs;
    return `${when(from, end)} to ${when(to, from)}`;
  };
  const ticks = timeTicks(start, end, 6);
  const at = (ms: number) => (ms - start) / (end - start);
  const graph = sparkline(values, top, ...ticks.map((t) => svg("line", { x1: values.length * at(t.at), x2: values.length * at(t.at), y1: 0, y2: 100, stroke: "var(--seam)", "vector-effect": "non-scaling-stroke" })), ...quarters(values.length));
  const height = (v: number) => `${100 * Math.min(1, v / top)}%`;
  const last = values.at(-1) ?? null;
  const mark = el("i", { className: "newest", hidden: last === null });
  mark.style.bottom = height(last ?? 0);
  const dot = el("i");
  const cursor = el("span", { className: "cursor", hidden: true }, dot);
  const plot = el("div", { className: "rate-plot" }, graph, mark, cursor);
  const range = `last ${shown === 6 ? "hour" : `${shown / 6} hours`}`;
  const chart = el("div", { className: "rate-chart" }, head(`, ${range}`), plot,
    el("div", { className: "rate-scale", ariaHidden: "true" }, ...[top, top / 2, 0].map((v) => el("span", {}, tok(v).replace(".0", "")))),
    // A label at the left edge would hang over it.
    timeAxis(ticks.filter((t) => at(t.at) > 0.09), at));

  const spoken = (n: number) => { const v = values[n]; return `${typeof v === "number" ? `${tok(v)} tok/s` : `n/a, ${n >= values.length - ran ? "a long journal is not read that far back" : "none of these runs had started"}`}, ${span(n)}`; };
  const rest = () => {
    cursor.hidden = true;
    says.replaceChildren(...(peak > 0 ? ["Peak ", el("b", {}, tok(peak)), ` tok/s, ${span(values.indexOf(peak))}`] : ["No tokens from a finished review yet"]));
  };
  const show = (n: number) => {
    const v = values[n];
    cursor.hidden = false;
    cursor.style.left = `${100 * (n + 0.5) / values.length}%`;
    dot.hidden = typeof v !== "number";
    dot.style.bottom = height(v ?? 0);
    says.replaceChildren(...(typeof v === "number" ? [el("b", {}, tok(v)), ` tok/s, ${span(n)}`] : [spoken(n)]));
  };
  rest();
  const newest = values.length - 1;
  const inside = (n: number) => Math.max(0, Math.min(newest, n));
  let on = newest;
  const stand = (n: number) => {
    on = inside(n);
    plot.setAttribute("aria-valuenow", String(on));
    plot.setAttribute("aria-valuetext", spoken(on));
  };
  const keep = (n: number) => { stand(n); rateAt = newest - on; show(on); };
  const under = (e: PointerEvent) => {
    const box = plot.getBoundingClientRect();
    return inside(Math.floor(values.length * (e.clientX - box.left) / box.width));
  };
  plot.addEventListener("pointerdown", (e) => keep(under(e)));
  follow("rate", plot, under, (n) => show(inside(n)), () => { if (rateAt === null) rest(); else show(on); });
  plot.tabIndex = 0;
  plot.dataset.focusKey = "chart:rate";
  for (const [name, value] of Object.entries({ role: "slider", "aria-label": `Rate in ten-minute steps, ${range}, peak ${tok(peak)} tok/s`, "aria-valuemin": "0", "aria-valuemax": String(newest) })) plot.setAttribute(name, value);
  stand(on);
  plot.addEventListener("keydown", (e) => {
    const to = { ArrowRight: on + 1, ArrowUp: on + 1, ArrowLeft: on - 1, ArrowDown: on - 1, PageUp: on + 6, PageDown: on - 6, Home: 0, End: newest }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    keep(to);
  });
  // Read before the page drops the old chart, whose blur clears it.
  let resume = rateAt;
  plot.addEventListener("focus", () => { keep(newest - (rateAt ?? resume ?? 0)); resume = null; });
  plot.addEventListener("blur", () => { rateAt = null; rest(); });
  return chart;
}

/** How fast is the fleet, now and over the last hours? And what do the reviews add up to? */
function throughput(items: Item[], ctx: Context): HTMLElement[] {
  const { fleet, runs, tokRate, tok, sorters, shortName, since, select } = ctx;
  const byRate = (a: Item, b: Item) => sorters.rate(a, b) || codepoint(a.id, b.id);
  const rated = items.filter((i) => tokRate(i.id) !== null).sort(byRate);
  const unread = items.filter((i) => i.profile === "gauntlet" && i.machine === "running" && tokRate(i.id) === null);
  const all = rated.length + unread.length;
  if (!all) return [];
  const rates = rated.map((i) => tokRate(i.id) ?? 0);
  const sum = rates.reduce((a, b) => a + b, 0);
  const total: number | null = fleet ? fleet.live ?? fleet.tokPerS : rated.length && Number.isFinite(sum) ? sum : null;
  const pending = fleet === undefined && total === null;
  if (total === null && !pending) return [el("p", { className: "nominal wide" }, "Throughput n/a", dim(`No gauntlet rates yet from ${machines(all)}`))];
  const stats = rated.flatMap((i) => { const r = runs[i.id]; return r && !("error" in r) ? [r] : []; });
  const heard = fleet ? fleet.machines : rated.length;
  const count = heard < all ? `${heard} of ${machines(all)}` : machines(heard);
  const basis = pending ? `Reading the reviews of ${machines(all)}`
    : !fleet ? `${count} shown`
    : `${count}, ${fleet.live === null ? "counting reviews that finished in the last 10 minutes" : "live from gauntlet's token counters"}`;
  const open = (i: Item, key: string) => {
    const b = el("button", { type: "button", className: "link" }, shortName(i));
    b.dataset.focusKey = `${key}:${i.id}`;
    b.addEventListener("click", (e) => select(i.id, e.detail === 0));
    return b;
  };
  const fact = (name: string, value: string, ...who: HTMLElement[]) => el("div", {}, el("dt", {}, name), el("dd", {}, ...who, ...(value ? [el("b", {}, value)] : [])));
  const [fastest, slowest] = [rated[0], rated.at(-1)];
  // The map writes the rate of each of a few machines, so their range is enough here.
  const compared = all === 1 ? [fact("Machine", "", open(defined(fastest ?? unread[0]), "only"))]
    : pending ? (all <= NAMED ? ["Each machine"] : ["Fastest", "Median", "Slowest"]).map((name) => fact(name, "…"))
    : !fastest || !slowest ? []
    : all <= NAMED ? [fact("Each machine", spanOf(tok(rates.at(-1) ?? 0), tok(rates[0] ?? 0)))]
    : [fact("Fastest", tok(rates[0] ?? 0), open(fastest, "fastest")), fact("Median", tok(median(rates) ?? 0)), fact("Slowest", tok(rates.at(-1) ?? 0), open(slowest, "slowest"))];
  const hero = el("div", { className: "headline" },
    el("p", { className: total === null ? "hero missing" : "hero" }, ...(total === null ? ["…", el("small", {}, "tok/s")] : figure(`${tok(total)} tok/s`))),
    el("p", { className: "hint" }, `${basis}${fleet?.truncated ? ". A long journal counts only its newest reviews" : ""}`),
    el("dl", { className: "facts" }, ...compared, fact("In flight", pending ? "…" : String(fleet ? fleet.inFlight : stats.reduce((n, r) => n + r.inFlight, 0)))));

  const idle = items.filter((i) => {
    const r = runs[i.id];
    return isUp(i.machine) && r !== undefined && !("error" in r) && r.started !== null && r.inFlight === 0 && tokRate(i.id) === 0;
  });
  const title = "Throughput";
  const card = dashCard(title, el("div", { className: "flow" }, hero, rateChart(pending ? null : fleet ? fleet.trend : sumTrends(stats), Math.max(0, ...(fleet ? [fleet] : stats).map((r) => r.trendSpans)), ctx)));
  card.classList.add("wide");
  card.id = "totals";
  if (idle.length) {
    const list = idle.sort((a, b) => sorters.oldest(a, b) || codepoint(a.id, b.id));
    card.append(el("div", { className: "idle-line" }, el("span", {}, lampMark("caution"), `${machines(list.length)} idle with nothing in flight`),
      folding("Idle", "names", list, (i) => el("li", {}, open(i, "idle"), dim(` up ${since(i.created)}`)), DASH_ROWS, (rest) => `and ${rest} more`)));
  }
  if (fleet || pending) card.append(readings(fleet ?? null, ctx));
  return [card];
}

/** What the reviews of the whole fleet add up to. */
function readings(f: NonNullable<Context["fleet"]> | null, { tok, outcomes, linesChanged }: Context): HTMLElement {
  const reading = (name: string, value: string, sub = "") => el("div", {}, el("dt", {}, name), el("dd", {}, el("b", { className: value === "n/a" ? "missing" : "" }, value), ...(sub ? [dim(sub)] : [])));
  // Name breaks a token tie, so equal-token agents render in one order whatever order the JSON keys arrived in.
  const agents = Object.entries(f?.byAgent ?? {}).sort((a, b) => b[1].tokens - a[1].tokens || codepoint(a[0], b[0]));
  const top = agents[0]?.[1].tokens || 1;
  const buildAgent = ([name, a]: (typeof agents)[number]) => {
    const bar = el("span", { className: "track", "aria-hidden": "true" }, el("span"));
    (bar.firstElementChild as HTMLElement).style.width = `${100 * a.tokens / top}%`;
    return el("li", {}, el("span", { className: "name", title: name }, name), bar, el("span", { className: "num" }, tok(a.tokens)));
  };
  const list = (...rows: HTMLElement[]) => el("section", { className: "agents" }, el("h4", {}, "Tokens by agent"), ...rows);
  // The first answer takes some seconds. Its place is kept, so that nothing under it moves.
  if (!f) return el("div", { className: "tally" }, el("dl", {}, ...["Tokens", "Reviews done", "Lines changed"].map((name) => reading(name, "…", "\u00a0"))), list());
  return el("div", { className: "tally" },
    el("dl", {},
      reading("Tokens", tok(f.tokens), f.tokens > 0 ? `${Math.min(100, Math.round(100 * f.thinking / f.tokens))}% thinking` : ""),
      reading("Reviews done", f.reviews.toLocaleString(), outcomes(f)),
      reading("Lines changed", linesChanged(f))),
    list(agents.length ? folding("Tokens by agent", "", agents, buildAgent, 5, (rest) => `and ${rest} more`, "Fold to 5 agents") : el("p", { className: "hint" }, "None yet")));
}

/** One way to sort the fleet into groups. `states` rows are machine states, which carry their lamp. */
type Dimension = { title: string; rows: Breakdown[]; total: number; share?: boolean; states?: boolean; nameOf?: (key: string) => string; filterOf?: (key: string) => string; pick: (key: string) => void };

function groupButton(d: Dimension, r: Breakdown, className: string, ...content: (Node | string)[]): HTMLElement {
  const filter = d.filterOf?.(r.key) ?? r.key;
  const b = el("button", { type: "button", className }, ...content);
  const percent = (100 * r.total / d.total).toFixed(1);
  b.setAttribute("aria-label", d.share ? `${r.key}, ${r.total} of ${d.total}, ${Number(percent)} percent` : `${r.key}, ${machines(r.total)}, filter the fleet to ${filter}`);
  b.dataset.focusKey = `dash:${d.title}:${filter}`;
  b.addEventListener("click", () => d.pick(filter));
  return b;
}

const nameOf = (d: Dimension, r: Breakdown) => {
  const span = el("span", { className: "name" }, d.nameOf?.(r.key) ?? r.key);
  span.title = r.key;
  return span;
};
/** The mark of the worst machine in a group, when that one needs attention. */
const troubleOf = (r: Breakdown): HTMLElement[] => LAMP_ORDER.filter((l) => (l === "failed" || l === "caution") && r.lamps[l]).slice(0, 1).map(lampMark);

function bars(d: Dimension): HTMLElement {
  const h = head(d.rows, DASH_ROWS);
  const max = defined(d.rows[0]).total;
  return el("section", {}, el("h4", {}, d.title), folding(d.title, "dash-list", d.rows, (r) => el("li", {}, groupButton(d, r, "dash-row", ...(d.states ? [lampMark(lampOf(r.key))] : []), nameOf(d, r), stateBar(r, max),
    el("span", { className: "num" }, String(r.total)), ...(d.share ? [el("span", { className: "share" }, `${Number((100 * r.total / d.total).toFixed(1))}%`)] : []))), DASH_ROWS, () => `and ${h.restGroups} more with ${machines(h.restMachines)}`));
}

/** Groups of one size say nothing as bars: one line names them. */
function line(d: Dimension, of: number): HTMLElement {
  const each = defined(d.rows[0]).total;
  const one = d.rows.length === 1;
  return el("section", { className: "line" }, el("h4", {}, d.title),
    folding(d.title, "names", d.rows, (r) => el("li", {}, groupButton(d, r, "link", ...(one ? [] : troubleOf(r)), nameOf(d, r))), NAMES, (rest) => `and ${rest} more`, `Fold to ${NAMES} names`),
    dim(one ? each > 1 && each === of ? `all ${each} machines` : machines(each) : `${machines(each)} each`));
}

/** What is it working on? Every grouping of the fleet in one panel. */
function mix(items: Item[], { view, hubOf, hostOf, setFilter, changeView }: Context): HTMLElement {
  const total = items.length;
  const versions = breakdown(items.filter((i) => i.gauntlet_version), (i) => i.gauntlet_version ?? "n/a");
  const labels = breakdown(items.flatMap((i) => (i.labels ?? []).map((label) => ({ machine: i.machine, label }))), (x) => x.label);
  const gauntlet = items.filter((i) => i.profile === "gauntlet").length;
  const all: Dimension[] = [
    view ? { title: "States", rows: breakdown(items, (i) => i.machine), total, share: true, states: true, pick: setFilter }
      : { title: "Profiles", rows: breakdown(items, (i) => i.profile), total, share: true, pick: changeView },
    { title: "Backends", rows: breakdown(items, hubOf), total, nameOf: hostOf, filterOf: (k) => k.split(" ").pop() ?? k, pick: setFilter },
    { title: "Repositories", rows: breakdown(items, (i) => i.repo ?? "no repo"), total, pick: setFilter },
    { title: "Labels", rows: labels, total, pick: setFilter },
    { title: "Gauntlet versions", rows: versions, total: versions.reduce((n, r) => n + r.total, 0), pick: setFilter },
  ];
  const even = (d: Dimension) => d.rows.every((r) => r.total === defined(d.rows[0]).total);
  const known = all.filter((d) => d.rows.length);
  const uneven = known.filter((d) => !even(d));
  const card = dashCard("Fleet mix",
    ...(uneven.length ? [el("div", { className: "dimensions" }, ...uneven.map(bars))] : []),
    el("div", { className: "lines" }, ...known.filter(even).map((d) => line(d, total)),
      ...(gauntlet && !versions.length ? [el("section", { className: "line" }, el("h4", {}, "Gauntlet versions"), el("span", { className: "missing" }, "n/a"))] : [])));
  if (total > NAMED) card.classList.add("wide");
  return card;
}

/** Where the arrow keys left the chart cursor, while the chart has focus. Kept across the rebuild each poll makes. */
let cursorAt: number | null = null;

/** Every session as a line from its start to now, oldest first. */
function sessions(items: Item[], ctx: Context): HTMLElement {
  const { now, duration, since, sorters } = ctx;
  const title = "Sessions";
  const card = dashCard(title);
  const ages: number[] = [];
  const ageByItem = new Map<Item, number>();
  if (Number.isFinite(now)) {
    for (const i of items) {
      const age = ageOfItem(i.created, now);
      if (age !== undefined) { ages.push(age); ageByItem.set(i, age); }
    }
    ages.sort((a, b) => b - a);
  }
  const count = ages.length;
  const order = [...items].sort((a, b) => sorters.oldest(a, b) || codepoint(a.id, b.id));
  if (!count) {
    card.append(el("p", { className: "hint" }, "Start times n/a"), folding(title, "dash-list", order, (i) => machineRow(title, i, "n/a", ctx), DASH_ROWS, (rest) => `and ${rest} more`));
    return card;
  }
  const oldest = Math.max(60, defined(ages[0]));
  const place = (age: number) => 1 - age / oldest;
  const label = (age: number) => when(now - age * 1000, now);
  const middle = duration(median(ages) ?? 0);
  const detail = el("p", { className: "hint" }, `Median age ${middle} · ${count} ${count === 1 ? "start" : "starts"}${count === items.length ? "" : ` · ${items.length - count} undated`}`);
  const ticks = timeTicks(now - oldest * 1000, now, order.length <= NAMED ? 3 : 4);
  const axis = timeAxis(ticks, (at) => place((now - at) / 1000));
  card.append(detail);
  if (order.length <= NAMED) {
    // Started together, every line is as long as the next: the ages say it alone.
    const together = oldest - defined(ages[count - 1]) < oldest / 50;
    const rows = order.map((i) => {
      const age = ageByItem.get(i);
      const strip = el("span", { className: "strip", "aria-hidden": "true" }, ...(age === undefined ? [] : [el("span", { className: lampOf(i.machine) })]));
      if (age !== undefined) (strip.firstElementChild as HTMLElement).style.width = `${100 * age / oldest}%`;
      const start = age === undefined ? "start n/a" : `started ${label(age)}`;
      const row = machineRow(title, i, since(i.created), ctx, ...(together ? [] : [strip]), el("span", { className: "visually-hidden" }, `, ${start}, age `));
      (row.firstElementChild as HTMLElement).title = start;
      return row;
    });
    const list = el("ul", { className: together ? "dash-list" : "dash-list strips" }, ...rows);
    card.append(list);
    if (!together) list.append(el("li", { ariaHidden: "true" }, axis));
    return card;
  }
  const plot = svg("svg", { viewBox: "0 0 600 100", preserveAspectRatio: "none", "aria-hidden": "true" });
  const counts = el("div", { className: "ticks", "aria-hidden": "true" });
  for (const value of countTicks(count)) {
    const mark = el("span", {}, String(value));
    mark.style.top = `${100 * value / count}%`;
    counts.append(mark);
  }
  for (const t of ticks) {
    const x = 600 * place((now - t.at) / 1000);
    plot.append(svg("line", { x1: x, x2: x, y1: 0, y2: 100, stroke: "var(--seam)", "vector-effect": "non-scaling-stroke" }));
  }
  // One path per state: a thousand sessions stay four elements.
  const lines = new Map<Lamp, string[]>();
  let row = 0;
  for (const i of order) {
    const age = ageByItem.get(i);
    if (age === undefined) continue;
    const lamp = lampOf(i.machine);
    const seg = `M${(600 * place(age)).toFixed(1)} ${(100 * (row++ + 0.5) / count).toFixed(2)}H600`;
    const parts = lines.get(lamp);
    if (parts) parts.push(seg);
    else lines.set(lamp, [seg]);
  }
  for (const [lamp, parts] of lines) plot.append(svg("path", { class: `trace ${lamp}`, d: parts.join(""), fill: "none", "stroke-width": count > 60 ? 1.5 : count > 24 ? 2 : 4, "vector-effect": "non-scaling-stroke" }));
  const cursor = svg("line", { y1: 0, y2: 100, stroke: "var(--text)", "vector-effect": "non-scaling-stroke", visibility: "hidden" });
  plot.append(cursor);
  const summary = detail.textContent;
  let fraction = 0;
  const showAt = (next: number) => {
    fraction = Math.max(0, Math.min(1, next));
    const age = (1 - fraction) * oldest;
    const index = ages.findIndex((a) => a < age - 5e-4);
    const created = index < 0 ? count : index;
    cursor.setAttribute("visibility", "visible");
    cursor.setAttribute("x1", String(fraction * 600));
    cursor.setAttribute("x2", String(fraction * 600));
    const newest = order[created - 1];
    detail.textContent = `${label(age)} · ${created} of ${count} already started${newest ? `, last ${ctx.shortName(newest)}` : ""}`;
  };
  const leave = () => { detail.textContent = summary; cursor.setAttribute("visibility", "hidden"); };
  follow("starts", plot, (e) => {
    const rect = plot.getBoundingClientRect();
    return (e.clientX - rect.left) / rect.width;
  }, showAt, () => { if (cursorAt === null) leave(); else showAt(cursorAt); });
  // The keyboard moves the same cursor as the pointer (WCAG 2.1.1). The detail line is a live
  // region only while the chart holds focus, so pointer sweeps do not flood a screen reader.
  const chart = el("div", { className: "plot", role: "img" }, counts, plot);
  chart.tabIndex = 0;
  chart.dataset.focusKey = "chart:starts";
  chart.setAttribute("aria-label", `${count} sessions started between ${label(defined(ages[0]))} and ${label(defined(ages[count - 1]))}. Median age ${middle}. Arrow keys move through the starts.`);
  chart.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowUp") { e.preventDefault(); showAt(fraction + 1 / 40); }
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") { e.preventDefault(); showAt(fraction - 1 / 40); }
    else if (e.key === "Home") { e.preventDefault(); showAt(0); }
    else if (e.key === "End") { e.preventDefault(); showAt(1); }
    else if (e.key === "Escape") { leave(); cursorAt = null; return; }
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
  chart.addEventListener("blur", () => { detail.removeAttribute("role"); leave(); cursorAt = null; });
  card.classList.add("wide");
  card.append(el("div", { className: "starts" }, el("div", {}, chart, axis), folding(title, "dash-list", order, (i) => machineRow(title, i, since(i.created), ctx), DASH_ROWS, (rest) => `and ${rest} more`)));
  return card;
}

/** The page of a fleet without a machine: what to do first. */
export function firstSteps(): HTMLElement {
  const go = (id: string, text: string) => {
    const b = el("button", { type: "button" }, text);
    b.dataset.focusKey = `first:${id}`;
    b.addEventListener("click", () => byId(id).click());
    return b;
  };
  const step = (title: string, text: string, ...more: HTMLElement[]) => el("li", {}, el("h3", {}, title), el("p", { className: "hint" }, text), ...more);
  return el("section", { className: "first wide" },
    el("ol", {},
      step("Check a checkout", "Preflight tells whether a backend and profile can start from a repository on this computer.", go("open-doctor", "Open Preflight")),
      step("Launch a machine", "Pick the checkout, a backend and a profile. The machine starts with a copy of that repository.", go("open-launch", "Launch a machine")),
      step("Watch it here", "Its rate, state and age appear on this page. Open it for telemetry, a terminal and its files.")));
}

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

export function overview(items: Item[], feed: Omit<Context, "hostOf">): HTMLElement[] {
  const { view, runs, select } = feed;
  const hubs = [...new Set(items.map(feed.hubOf))];
  const hosts = new Map(hubs.map((hub) => [hub, calling(hub, hubs)[1]]));
  const ctx: Context = { ...feed, hostOf: (hub) => hosts.get(hub) ?? hub };
  keepScroll(view);
  return [
    attention(items, ctx),
    ...(view ? profilePanel(view, items, runs, select, ctx) : []),
    ...throughput(items, ctx),
    mix(items, ctx),
    sessions(items, ctx),
  ];
}

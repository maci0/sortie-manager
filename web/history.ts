import { defined } from "../defined.ts";
import { formatBytes } from "./bytes.ts";
import { meanStep } from "./mean.ts";
import { dateOf } from "./time.ts";
import panels from "./panels.css" with { type: "text" };
import { adoptStyles, dropPeriod, showDialogRestoringFocus } from "./dom.ts";
import { COLORS, GRID_ALPHA, canvasScale, watchScale } from "./viz/model.ts";
import { SERIES } from "./series.ts";
adoptStyles(panels);

type Result = {
  sessions: { id: string }[];
  workloads: { name: string }[];
  /** `value` is the average of the `count` readings in the bucket, `peak` the highest. */
  points: { id: string; bucket: number; count: number; value: number | null; peak: number | null }[];
  events: { at: number; id: string; kind: "disk-full" | "memory-pressure" | "oom" | "disconnect"; detail: string }[];
  start: number;
  step: number;
  buckets: number;
};

const hostMetrics = {
  cpu: "CPU busy %", memory: "Memory used %", diskRead: "Disk read", diskWrite: "Disk write",
  networkIn: "Network in", networkOut: "Network out", gpu: "GPU busy %",
  gpuMemory: "GPU memory used %", gpuTemperature: "Hottest GPU °C",
};
const workloadMetrics = { workloadCpu: "Process-group CPU % of one core", workloadMemory: "Process-group RSS % of RAM" };
/** Drawn against the full 0 to 100, as on the machine page: a scale up to the highest reading would draw 40% busy as if it were the limit. */
const percents = new Set(["cpu", "memory", "gpu", "gpuMemory"]);
const byteRates = new Set(["diskRead", "diskWrite", "networkIn", "networkOut"]);
const reading = (metric: string, v: number): string => byteRates.has(metric) ? formatBytes(v, "/s") : Number(v.toPrecision(3)).toLocaleString();
// Series colors come from web/series.ts (SERIES, derived from COLORS).

function make<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

function options(field: HTMLSelectElement, choices: [string, string][], selected: readonly string[]): void {
  const shown = [...field.options];
  if (shown.length === choices.length && shown.every((o, i) => o.value === choices[i]?.[0] && o.text === choices[i]?.[1])) {
    for (const o of shown) o.selected = selected.includes(o.value);
  } else field.replaceChildren(...choices.map(([value, text]) => new Option(text, value, false, selected.includes(value))));
}

function label(text: string, field: HTMLElement): HTMLLabelElement {
  const node = make("label", `${text} `);
  node.append(field);
  return node;
}

export function draw(canvas: HTMLCanvasElement, result: Result, ids: string[], max: number): void {
  const width = canvas.clientWidth;
  if (!Number.isFinite(width) || width <= 0) return;
  const height = 230;
  // Capped finite scale like the viz canvases (canvasScale, viz/model.ts): a non-finite ratio
  // reads as 1, never as a bitmap size. Round the bitmap like potato's fit(): a fractional
  // width*scale truncated by the canvas coerces the bitmap short of the CSS size, skewing
  // every x after the first fractional column.
  const scale = canvasScale();
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(scale, 0, 0, scale, 0, 0); // not ctx.scale: a repaint must not compound the transform
  // Opaque, like the Plain map: print drops the panel color behind the canvas, and some lines are near-white.
  ctx.fillStyle = COLORS.night;
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = COLORS.grid;
  ctx.globalAlpha = GRID_ALPHA;
  ctx.lineWidth = 1;
  for (const f of [0, 0.25, 0.5, 0.75, 1]) {
    const y = Math.round(3 + (height - 6) * f) + 0.5; // half pixel keeps a 1px line crisp
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  for (const [index, id] of ids.entries()) {
    ctx.fillStyle = ctx.strokeStyle = defined(SERIES[index]);
    ctx.lineWidth = 2;
    ctx.beginPath();
    let last = -2;
    let run = 0;
    let lastX = 0;
    let lastY = 0;
    // A segment with one reading has no line to stroke: mark it with a square.
    const markLone = () => { if (run === 1) ctx.fillRect(lastX - 2, lastY - 2, 4, 4); };
    for (const point of result.points) {
      // A non-finite value plots at NaN/Infinity and breaks the stroke past it (both scope
      // renderers skip such samples; load() filters them for scale/summary, so this guard
      // keeps draw() correct for any points it is handed, like the viz paths).
      if (point.id !== id || point.value === null || !Number.isFinite(point.value)) continue;
      const x = 2 + (width - 4) * point.bucket / Math.max(1, result.buckets - 1);
      const y = height - 3 - (height - 6) * (point.value / max);
      if (point.bucket !== last + 1) {
        markLone();
        run = 0;
        ctx.moveTo(x, y);
      } else ctx.lineTo(x, y);
      run++;
      last = point.bucket;
      lastX = x;
      lastY = y;
    }
    markLone();
    ctx.stroke();
  }
}

export function mountHistory(api: <T>(path: string) => Promise<T>, nameOf: (id: string) => string = (id) => id): (opener?: HTMLElement | null) => void {
  const dialog = make("dialog");
  const heading = make("h2", "Telemetry history");
  heading.id = "history-title";
  dialog.setAttribute("aria-labelledby", heading.id);
  const form = make("form");
  form.method = "dialog";
  const close = make("button", "Close");
  const sessions = make("select");
  sessions.multiple = true;
  sessions.size = 5;
  const range = make("select");
  options(range, [["1h", "Last hour"], ["24h", "Last day"], ["7d", "Last seven days"]], ["1h"]);
  const metric = make("select");
  options(metric, Object.entries(hostMetrics), ["cpu"]);
  const workload = make("select");
  options(workload, [["", "Whole machine"]], [""]);
  const refresh = make("button", "Refresh");
  refresh.type = "button";
  const status = make("p");
  status.className = "status-line";
  status.setAttribute("role", "status");
  const graph = make("canvas");
  graph.className = "history-graph";
  // Decorative only: the series summary list beside it carries the same values as text (WCAG 1.1.1).
  graph.setAttribute("aria-hidden", "true");
  // Reserve the chart's height before the first answer lands: `.history-graph`
  // sizes only a drawn canvas, so the summary and alerts below jumped down
  // once points arrived. 230 px matches draw()'s fixed height.
  graph.height = 230;
  graph.hidden = true;
  const summary = make("ul");
  summary.className = "history-list";
  summary.setAttribute("aria-label", "Series summary in selected units");
  const events = make("ul");
  events.className = "history-list";
  const head = make("div");
  head.className = "map-head";
  head.append(heading, close);
  const filters = make("div");
  filters.className = "row history-filters";
  filters.append(label("Range", range), label("Workload", workload), label("Metric", metric), refresh);
  form.append(head, label("Sessions (up to eight)", sessions), filters, status, graph, summary, make("h3", "Recent alerts"), events);
  dialog.append(form);
  document.body.append(dialog);

  let revision = 0;
  let paint: (() => void) | undefined;
  const observer = new ResizeObserver(() => paint?.());
  // Disconnect on close, re-observe on open (the opener below): a disconnected
  // observer never revives on its own, so a second open without re-observing
  // would silently lose graph repaints on resize. The scale watcher follows the
  // same span: a display-scale change fires no ResizeObserver, so without it the
  // bitmap kept the old scale (stretched soft) until the next load or resize.
  let unwatch: (() => void) | undefined;
  dialog.addEventListener("close", () => { revision++; observer.disconnect(); unwatch?.(); unwatch = undefined; });

  async function load(initial = false) {
    const generation = ++revision;
    let ids = [...sessions.selectedOptions].map((item) => item.value);
    if (ids.length > 8) {
      status.className = "status-line bad";
      status.textContent = `Select up to eight sessions. ${ids.length} are selected. Deselect the extra ${ids.length - 8}, then Refresh.`;
      // Clear the previous chart like a failed load does: keeping it would let the
      // blocked selection read as the series still on screen.
      summary.replaceChildren();
      events.replaceChildren();
      graph.hidden = true;
      paint = undefined;
      // Cleared on the way out like the success/error exits below: this blocked
      // load is also load()'s last act, so a Refresh left disabled/"Reading…"
      // from an in-flight load it superseded never recovered — the next
      // Refresh click was a dead button with no recovery named.
      refresh.disabled = false;
      refresh.removeAttribute("aria-busy");
      refresh.textContent = "Refresh";
      return;
    }
    status.className = "status-line";
    status.textContent = "Reading history…";
    // In-flight label like Doctor/Resources/Operations: the status line alone
    // left a slow Refresh reading as a click that changed nothing on the button.
    const refreshLabel = "Refresh";
    refresh.disabled = true;
    refresh.setAttribute("aria-busy", "true");
    refresh.textContent = "Reading…";
    const data = () => {
      const query = new URLSearchParams({ range: range.value, metric: metric.value, alerts: "1" });
      if (ids.length) query.set("ids", ids.join(","));
      if (workload.value) query.set("workload", workload.value);
      return api<Result>(`history?${query}`);
    };
    try {
      let result = await data();
      if (generation !== revision) return;
      if (initial && ids.length === 0 && result.sessions[0]) {
        ids = [result.sessions[0].id];
        result = await data();
        if (generation !== revision) return;
      }
      // The server lists the latest reading first, so its order changes from load to load: rows must not move under the pointer.
      const listed = new Set([...result.sessions.map(({ id }) => id), ...ids]);
      const choices = [...new Set([...[...sessions.options].map((o) => o.value).filter((id) => listed.has(id)), ...listed])];
      options(sessions, choices.map((id) => [id, nameOf(id)]), ids);
      const group = workload.value;
      const groups = [...new Set([...result.workloads.map(({ name }) => name), ...(group ? [group] : [])])];
      options(workload, [["", "Whole machine"], ...groups.map((name): [string, string] => [name, name])], [group]);
      // Non-finite points name no scale or average (SQLite AVG of extremes can
      // overflow to Infinity): they read as missing, never "Infinity".
      const points = result.points.filter(({ value }) => value !== null && Number.isFinite(value));
      // Loop max, not Math.max(...spread): spread can overflow the argument limit (and
      // allocates a values array) on a large point set; points are bounded server-side
      // today (<=8 ids x ~120 buckets), but the display must not depend on that bound.
      let max = percents.has(metric.value) ? 100 : 1;
      for (const { value } of points) if (value !== null && value > max) max = value;
      // `timeZoneName: "short"` keeps the fall-back repeated hour readable (1:30 AM EDT vs EST),
      // as `localTime` in app.ts already does; a bare `toLocaleString()` renders both instants alike.
      // An unnameable stored instant reads as no time (`dateOf` null), never "Invalid Date".
      const time = (at: number) => dateOf(at)?.toLocaleString(undefined, { timeZoneName: "short" }) ?? "n/a";
      status.textContent = points.length
        ? `${time(result.start)} to ${time(result.start + (result.buckets - 1) * result.step)} · ${metric.selectedOptions[0]?.text}, scale 0 to ${reading(metric.value, max)}`
        : !choices.length ? "No sessions have recorded telemetry yet. Launch a machine and wait for it to report, then Refresh." : !ids.length ? "Select a session to see its readings." : "No readings for the selected sessions, metric and range. Pick another session, metric or range, then Refresh.";
      // One pass over points groups them per id: filtering per id was O(ids x points)
      // (and a second spread-max scanned again). Mean, count and peak fold in the same
      // walk, fed only finite values exactly as the filter above kept them.
      const byId = new Map<string, { count: number; mean: number; peak: number }>();
      for (const { id: pid, count, value, peak } of points) {
        const v = defined(value);
        const agg = byId.get(pid) ?? { count: 0, mean: 0, peak: -Infinity };
        agg.count += count;
        agg.mean = meanStep(agg.mean, agg.count / count, v); // by its share of the readings: the first and last bucket are cut short
        agg.peak = Math.max(agg.peak, peak !== null && Number.isFinite(peak) ? peak : v);
        byId.set(pid, agg);
      }
      summary.replaceChildren(...ids.map((id, i) => {
        const agg = byId.get(id);
        const meanText = agg && Number.isFinite(agg.mean) ? reading(metric.value, agg.mean) : "n/a";
        return make("li", `Series ${i + 1} · ${nameOf(id)} · ${agg ? `average ${meanText} · peak ${reading(metric.value, agg.peak)}` : "n/a"}`);
      }));
      events.replaceChildren(...result.events.map(({ at, id, detail }) => make("li", `${time(at)} · ${nameOf(id)} · ${detail}`)));
      if (!result.events.length) {
        const empty = make("li", "No alerts in this selection.");
        empty.className = "hint";
        events.append(empty);
      }
      paint = () => draw(graph, result, ids, max);
      graph.hidden = !points.length;
      paint();
      for (const [index, row] of [...summary.children].entries()) {
        const key = make("span", "■ ");
        key.style.color = defined(SERIES[index]);
        key.setAttribute("aria-hidden", "true");
        row.prepend(key);
      }
    } catch (error) {
      if (generation !== revision) return;
      // A failed load keeps no stale chart: the graph, summary and alerts still described the
      // previous selections, so the next action after a failure read the wrong series as current.
      status.className = "status-line bad";
      status.textContent = `Could not load history: ${dropPeriod(error instanceof Error ? error.message : String(error))}. Press Refresh to try again.`;
      summary.replaceChildren();
      events.replaceChildren();
      graph.hidden = true;
      paint = undefined;
    } finally {
      // A superseded load must not re-enable Refresh mid-flight for the newer one.
      if (generation === revision) {
        refresh.disabled = false;
        refresh.removeAttribute("aria-busy");
        refresh.textContent = refreshLabel;
      }
    }
  }

  for (const field of [sessions, range, metric]) field.addEventListener("change", () => void load());
  workload.addEventListener("change", () => {
    const keys = Object.entries(workload.value ? workloadMetrics : hostMetrics);
    options(metric, keys, [defined(keys[0])[0]]);
    void load();
  });
  refresh.onclick = () => void load();
  return (opener?: HTMLElement | null) => {
    showDialogRestoringFocus(dialog, opener);
    observer.observe(graph);
    unwatch ??= watchScale(() => paint?.());
    void load(true);
  };
}

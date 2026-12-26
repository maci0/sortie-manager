import { defined } from "../defined.ts";
import { formatBytes } from "./bytes.ts";
import { meanStep } from "./mean.ts";
import { browserClocks, when } from "./time.ts";
import { mountDialog } from "./dialog.ts";
import styles from "./history.css" with { type: "text" };
import { adoptStyles, beginBusy, el, errMessage, showDialogRestoringFocus } from "./dom.ts";
import { bindSliderKeys, figure, timeAxis, timeTicks } from "./instrument.ts";
import { COLORS, GRID_ALPHA, canvasScale, watchScale } from "./viz/model.ts";
import { isWin2k, THEME_CHANGE_EVENT, WIN2K_SCOPE } from "./viz/model.ts";
adoptStyles(styles);

const markup = `<dialog id="history" class="history" aria-labelledby="history-title">
  <div class="dialog-head">
    <h2 id="history-title">Telemetry history</h2>
    <form method="dialog"><button class="shut">Close</button></form>
  </div>
  <div class="dialog-body"></div>
</dialog>`;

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
  cpu: "CPU busy", memory: "Memory used", diskRead: "Disk read", diskWrite: "Disk write",
  networkIn: "Network in", networkOut: "Network out", gpu: "GPU busy",
  gpuMemory: "GPU memory used", gpuTemperature: "Hottest GPU",
};
const workloadMetrics = { workloadCpu: "Process group CPU, share of one core", workloadMemory: "Process group memory, share of RAM" };
const ranges = { "1h": "Hour", "24h": "Day", "7d": "7 days" };
/** The server reads at most this many sessions at once. */
const MOST = 8;
/** Lanes of the first view: enough to compare, few enough to read. */
const FIRST = 4;
/** Drawn against the full 0 to 100, as on the machine page: a scale up to the highest reading would draw 40% busy as if it were the limit. */
const percents = new Set(["cpu", "memory", "gpu", "gpuMemory"]);
const byteRates = new Set(["diskRead", "diskWrite", "networkIn", "networkOut"]);
const reading = (metric: string, v: number): string => byteRates.has(metric) ? formatBytes(v, "/s") : `${Number(v.toPrecision(3)).toLocaleString()}${metric === "gpuTemperature" ? " °C" : "%"}`;
/** Alerts after which work is lost. The others are warnings. */
const grave = (kind: Result["events"][number]["kind"]): boolean => kind === "oom" || kind === "disk-full";
/** The time zone keeps the repeated hour of a clock change readable (1:30 AM EDT, then EST). An unnameable instant reads n/a, never "Invalid Date". */
const time = (at: number): string => when(at, browserClocks.wall(), true);
const span = (ms: number): string => ms < 60_000 ? `${Math.round(ms / 1000)} seconds` : `${Math.round(ms / 60_000)} ${Math.round(ms / 60_000) === 1 ? "minute" : "minutes"}`;

function options(field: HTMLSelectElement, choices: [string, string][], selected: readonly string[]): void {
  const shown = [...field.options];
  if (shown.length === choices.length && shown.every((o, i) => o.value === choices[i]?.[0] && o.text === choices[i]?.[1])) {
    for (const o of shown) o.selected = selected.includes(o.value);
  } else field.replaceChildren(...choices.map(([value, text]) => new Option(text, value, false, selected.includes(value))));
}

/** What one lane draws. Ticks and marks lie from 0 to 1 along it. */
export type Lane = {
  points: readonly { bucket: number; value: number | null; peak: number | null }[];
  buckets: number;
  max: number;
  ticks: readonly number[];
  marks: readonly { at: number; grave: boolean }[];
};
/** Pixels over the scale that hold the alert marks. */
const HEADROOM = 13;

export function draw(canvas: HTMLCanvasElement, lane: Lane): void {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!Number.isFinite(width) || width <= 0) return;
  if (!Number.isFinite(height) || height <= HEADROOM) return;
  // The bitmap is rounded: a canvas cuts a fractional size short, and the picture would be stretched over the rest.
  const scale = canvasScale();
  if (canvas.width !== Math.round(width * scale)) canvas.width = Math.round(width * scale);
  if (canvas.height !== Math.round(height * scale)) canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(scale, 0, 0, scale, 0, 0); // not ctx.scale: a repaint must not compound the transform
  const across = (at: number) => 1 + (width - 2) * at;
  const x = (bucket: number) => across(bucket / Math.max(1, lane.buckets - 1));
  const base = height - 1;
  const y = (v: number) => base - (base - HEADROOM) * (v / lane.max);
  // Opaque, like the Plain map: print drops the panel color behind the canvas, and some lines are near-white.
  ctx.fillStyle = COLORS.night;
  ctx.fillRect(0, 0, width, height);
  const win2k = isWin2k();
  if (win2k) {
    ctx.fillStyle = WIN2K_SCOPE.screen;
    ctx.fillRect(0, 0, width, height);
  }

  // A value that is not finite counts as no reading, as in the telemetry charts.
  const points = lane.points.flatMap((point) => point.value === null || !Number.isFinite(point.value) ? [] : [{ bucket: point.bucket, value: point.value, peak: point.peak !== null && Number.isFinite(point.peak) ? point.peak : point.value }]);
  const runs: (typeof points)[] = [];
  for (const point of points) {
    const run = runs.at(-1);
    if (run && run.at(-1)?.bucket === point.bucket - 1) run.push(point);
    else runs.push([point]);
  }
  ctx.fillStyle = win2k ? WIN2K_SCOPE.gap : COLORS.idle;
  ctx.globalAlpha = win2k ? 1 : 0.14;
  let from = 0;
  for (const run of runs) {
    const [first, last] = [defined(run[0]).bucket, defined(run.at(-1)).bucket];
    if (first > from) ctx.fillRect(x(from), HEADROOM, x(first) - x(from), base - HEADROOM);
    from = last;
  }
  // The newest bucket has only begun: it is no gap yet.
  if (from < lane.buckets - 2) ctx.fillRect(x(from), HEADROOM, x(lane.buckets - 1) - x(from), base - HEADROOM);

  ctx.strokeStyle = win2k ? WIN2K_SCOPE.grid : COLORS.grid;
  ctx.globalAlpha = win2k ? 1 : GRID_ALPHA;
  ctx.lineWidth = 1;
  const rule = (x0: number, y0: number, x1: number, y1: number) => {
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  };
  // Half pixels keep a 1px line on one pixel row.
  if (win2k) {
    const plotH = base - HEADROOM;
    const rows = Math.max(4, Math.round(plotH / 12));
    const cell = Math.max(10, Math.round(plotH / rows));
    for (let k = 0; k <= rows; k++) {
      const at = Math.floor(HEADROOM + (plotH * k) / rows) + 0.5;
      rule(0, at, width, at);
    }
    for (let gx = width - cell; gx > 0; gx -= cell) {
      const at = Math.floor(gx) + 0.5;
      rule(at, HEADROOM, at, base);
    }
    ctx.strokeStyle = WIN2K_SCOPE.baseline;
    for (const tick of lane.ticks) {
      const at = Math.floor(across(tick)) + 0.5;
      rule(at, HEADROOM, at, base);
    }
  } else {
    for (const f of [0, 0.5, 1]) {
      const at = Math.floor(y(lane.max * f)) + 0.5;
      rule(0, at, width, at);
    }
    for (const tick of lane.ticks) {
      const at = Math.floor(across(tick)) + 0.5;
      rule(at, HEADROOM, at, base);
    }
  }

  ctx.fillStyle = ctx.strokeStyle = win2k ? WIN2K_SCOPE.trace : COLORS.trace;
  for (const run of runs) {
    const [first, last] = [defined(run[0]), defined(run.at(-1))];
    if (run.length === 1) {
      // One reading has no line to stroke: mark it with a square.
      ctx.globalAlpha = 1;
      ctx.fillRect(x(first.bucket) - 2, y(first.value) - 2, 4, 4);
      continue;
    }
    ctx.globalAlpha = 0.22;
    ctx.beginPath();
    ctx.moveTo(x(first.bucket), base);
    for (const point of run) ctx.lineTo(x(point.bucket), Math.max(HEADROOM, y(point.peak)));
    ctx.lineTo(x(last.bucket), base);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x(first.bucket), y(first.value));
    for (const point of run.slice(1)) ctx.lineTo(x(point.bucket), y(point.value));
    ctx.stroke();
  }

  for (const mark of lane.marks) {
    const at = Math.min(width - 6, Math.max(6, across(mark.at)));
    ctx.fillStyle = ctx.strokeStyle = mark.grave ? (win2k ? WIN2K_SCOPE.alert : COLORS.red) : (win2k ? WIN2K_SCOPE.trace2 : COLORS.amber);
    ctx.globalAlpha = 0.6;
    ctx.lineWidth = 1;
    rule(Math.floor(at) + 0.5, HEADROOM - 1, Math.floor(at) + 0.5, base);
    ctx.globalAlpha = 1;
    ctx.beginPath();
    if (mark.grave) {
      ctx.moveTo(at, 1);
      ctx.lineTo(at + 5, 6);
      ctx.lineTo(at, 11);
      ctx.lineTo(at - 5, 6);
      ctx.fill();
    } else {
      ctx.lineWidth = 2;
      ctx.arc(at, 6, 4, 0, 2 * Math.PI);
      ctx.stroke();
    }
  }
}

type Row = { name: string; canvas: HTMLCanvasElement; cursor: HTMLElement; reading: HTMLElement; values: Map<number, number>; lane: Lane };

/** The sessions as lanes over one time axis, and a playhead that reads all of them at one moment. */
export function mountHistory(api: <T>(path: string) => Promise<T>, nameOf: (id: string) => string = (id) => id): (opener?: HTMLElement | null) => void {
  const dialog = mountDialog("history", markup);
  const named = (id: string): (Node | string)[] => nameOf(id) === id ? [el("b", {}, id)] : [el("b", {}, nameOf(id)), " ", el("span", { className: "session" }, id)];
  const picks = el("div", { className: "picks" });
  const picked = el("span", {});
  const boxes = () => [...picks.querySelectorAll<HTMLInputElement>("input")];
  const chosen = () => boxes().filter((box) => box.checked).map((box) => box.value);
  const range = Object.entries(ranges).map(([value, text]) => ({ text, box: el("input", { type: "radio", name: "history-range", value, checked: value === "1h" }) }));
  const metric = el("select");
  options(metric, Object.entries(hostMetrics), ["cpu"]);
  const workload = el("select");
  options(workload, [["", "Whole machine"]], [""]);
  const refresh = el("button", { type: "button" }, "Refresh");
  const status = el("p", { className: "status-line", role: "status" });
  const lanes = el("ul", { className: "history-list lanes", "aria-label": "Sessions, one lane each" });
  const axis = el("div", { className: "axis" });
  const flag = el("span", { className: "flag", "aria-hidden": "true" });
  const playhead = el("div", { className: "playhead", tabIndex: 0, role: "slider", "aria-label": "Moment to read", "aria-valuemin": "0" }, flag);
  const graph = el("div", { className: "recorder", hidden: true }, lanes, axis, playhead);
  const legend = el("p", { className: "hint key", hidden: true });
  const events = el("ul", { className: "history-list events" });
  const alerts = el("section", { hidden: true }, el("h3", {}, "Alerts"), events);
  defined(dialog.querySelector(".dialog-body")).append(
    el("div", { className: "row history-filters" },
      el("fieldset", { className: "render-mode" }, el("legend", {}, "Range"), ...range.map(({ text, box }) => el("label", {}, box, ` ${text}`))),
      el("label", {}, "Metric ", metric), el("label", {}, "Workload ", workload), refresh),
    el("fieldset", { className: "sessions" }, el("legend", {}, "Sessions ", picked), picks),
    status, graph, legend, alerts);

  let revision = 0;
  let paint: (() => void) | undefined;
  let rows: Row[] = [];
  /** The answer on screen. Its metric is not that of the list while the next one loads. */
  let shown: Pick<Result, "start" | "step" | "buckets"> & { of: string } = { start: 0, step: 1, buckets: 1, of: "" };
  /** Where the reader left the playhead, in epoch ms. `null` follows the newest reading. */
  let kept: number | null = null;
  let newest = 0;
  let step = 0;
  const last = () => Math.max(0, shown.buckets - 1);
  const along = (at: number) => Math.min(1, Math.max(0, (at - shown.start) / (Math.max(1, last()) * shown.step)));
  const rest = () => kept === null ? newest : Math.round(along(kept) * last());
  function read(bucket: number) {
    step = Math.min(last(), Math.max(0, bucket));
    const place = `${100 * step / Math.max(1, last())}%`;
    const at = time(shown.start + step * shown.step);
    flag.textContent = at;
    flag.style.left = place;
    // Slides past its own middle, so that it stays on the axis at both ends.
    flag.style.transform = `translateX(-${place})`;
    const spoken: string[] = [];
    for (const row of rows) {
      const value = row.values.get(step);
      const text = value === undefined ? "n/a" : reading(shown.of, value);
      row.cursor.style.left = place;
      const dot = row.cursor.firstElementChild;
      if (dot instanceof HTMLElement) {
        dot.hidden = value === undefined;
        dot.style.bottom = `${100 * (value ?? 0) / row.lane.max}%`;
      }
      row.reading.replaceChildren(...figure(text));
      row.reading.classList.toggle("missing", value === undefined);
      spoken.push(`${row.name} ${text}`);
    }
    playhead.setAttribute("aria-valuemax", String(last()));
    playhead.setAttribute("aria-valuenow", String(step));
    playhead.setAttribute("aria-valuetext", `${at}: ${spoken.join(", ")}`);
  }
  function keep(bucket: number) {
    kept = bucket >= newest ? null : shown.start + bucket * shown.step;
    read(bucket);
  }
  const under = (e: PointerEvent) => {
    const box = playhead.getBoundingClientRect();
    return Math.round(last() * (e.clientX - box.left) / Math.max(1, box.right - box.left));
  };
  playhead.addEventListener("pointermove", (e) => read(under(e)));
  playhead.addEventListener("pointerdown", (e) => keep(under(e)));
  playhead.addEventListener("pointerleave", () => read(rest()));
  bindSliderKeys(playhead, { current: () => step, max: last, page: () => Math.max(1, Math.round(last() / 10)), onMove: keep });

  const observer = new ResizeObserver(() => paint?.());
  const onTheme = () => paint?.();
  const hasWinEvents = typeof window !== "undefined" && typeof window.addEventListener === "function";
  // Both watchers rest while the dialog is closed, and the opener below starts them again: a disconnected observer
  // does not come back by itself. `watchScale` says why the observer alone is not enough.
  let unwatch: (() => void) | undefined;
  dialog.addEventListener("close", () => {
    revision++;
    observer.disconnect();
    unwatch?.(); unwatch = undefined;
    if (hasWinEvents) window.removeEventListener(THEME_CHANGE_EVENT, onTheme);
  });

  /** A chart of other readings than the ones the status line names would read as current. */
  function clear() {
    lanes.replaceChildren();
    events.replaceChildren();
    rows = [];
    graph.hidden = legend.hidden = alerts.hidden = true;
    paint = undefined;
  }

  /** At the limit the open boxes close, so a ninth cannot be ticked. */
  function limit() {
    const count = chosen().length;
    for (const box of boxes()) box.disabled = count >= MOST && !box.checked;
    picked.textContent = count >= MOST ? "Eight is the most at once. Clear one to tick another." : `${count} of ${boxes().length} shown, eight at most`;
  }

  /** Rows keep their nodes: a load must not take the box that has the focus or lies under the pointer. */
  function offer(ids: string[], ticked: string[]) {
    const known = new Map(boxes().map((box) => [box.value, box]));
    const same = ids.length === known.size && boxes().every((box, n) => box.value === ids[n]);
    if (!same) picks.replaceChildren(...ids.map((id) => {
      const kept = known.get(id)?.closest("label");
      if (kept) return kept;
      const box = el("input", { type: "checkbox", value: id });
      box.addEventListener("change", () => { limit(); void load(); });
      return el("label", {}, box, " ", el("span", {}, ...named(id)));
    }));
    for (const box of boxes()) box.checked = ticked.includes(box.value);
    limit();
  }

  async function load(initial = false) {
    const generation = ++revision;
    let ids = chosen();
    status.className = "status-line";
    status.textContent = "Reading history…";
    const endBusy = beginBusy(refresh, "Reading…", "Refresh");
    const data = () => {
      const query = new URLSearchParams({ range: range.find(({ box }) => box.checked)?.box.value ?? "1h", metric: metric.value, alerts: "1" });
      if (ids.length) query.set("ids", ids.join(","));
      if (workload.value) query.set("workload", workload.value);
      return api<Result>(`history?${query}`);
    };
    try {
      let result = await data();
      if (generation !== revision) return;
      if (initial && ids.length === 0 && result.sessions[0]) {
        ids = result.sessions.slice(0, FIRST).map(({ id }) => id);
        result = await data();
        if (generation !== revision) return;
      }
      // The server lists the latest reading first, so its order changes from load to load: rows must not move under the pointer.
      const listed = new Set([...result.sessions.map(({ id }) => id), ...ids]);
      const choices = [...new Set([...boxes().map((box) => box.value).filter((id) => listed.has(id)), ...listed])];
      offer(choices, ids);
      // Lanes stand in the order of the boxes, whichever was ticked first.
      ids = choices.filter((id) => ids.includes(id));
      const group = workload.value;
      const groups = [...new Set([...result.workloads.map(({ name }) => name), ...(group ? [group] : [])])];
      options(workload, [["", "Whole machine"], ...groups.map((name): [string, string] => [name, name])], [group]);
      // Points that are not finite count as missing: SQLite's AVG of extreme readings can overflow to Infinity.
      const points = result.points.filter(({ value }) => value !== null && Number.isFinite(value));
      let max = percents.has(metric.value) ? 100 : 1;
      const byId = new Map<string, { count: number; mean: number; peak: number; values: Map<number, number>; points: Result["points"] }>();
      newest = 0;
      for (const point of points) {
        const v = defined(point.value);
        const top = point.peak !== null && Number.isFinite(point.peak) ? point.peak : v;
        const agg = byId.get(point.id) ?? { count: 0, mean: 0, peak: -Infinity, values: new Map<number, number>(), points: [] };
        if (point.count > 0) {
          agg.count += point.count;
          agg.mean = meanStep(agg.mean, agg.count / point.count, v); // by its share of the readings: the first and last bucket are cut short
        }
        agg.peak = Math.max(agg.peak, top);
        agg.values.set(point.bucket, v);
        agg.points.push(point);
        byId.set(point.id, agg);
        // The shade of the highest readings needs its room as much as the line does.
        max = Math.max(max, top);
        newest = Math.max(newest, point.bucket);
      }
      shown = { ...result, of: metric.value };
      if (kept !== null && (kept < result.start || kept > result.start + last() * result.step)) kept = null;
      status.textContent = points.length
        ? `${time(result.start)} to ${time(result.start + last() * result.step)} · ${metric.selectedOptions[0]?.text}, scale 0 to ${reading(metric.value, max)}`
        : !choices.length ? "No sessions have recorded telemetry yet. Launch a machine and wait for it to report, then press Refresh." : !ids.length ? "Tick a session to see its readings." : "No readings for the selected sessions, metric and range. Pick another session, metric or range.";
      const marks = (id: string) => result.events.filter((e) => e.id === id).map((e) => ({ at: along(e.at), grave: grave(e.kind) })).sort((a, b) => Number(a.grave) - Number(b.grave));
      rows = ids.map((id) => {
        const agg = byId.get(id);
        const canvas = el("canvas", { className: "history-graph", "aria-hidden": "true" });
        const cursor = el("span", { className: "cursor", "aria-hidden": "true" }, el("i"));
        return { name: nameOf(id), canvas, cursor, reading: el("span", { className: "lane-reading" }), values: agg?.values ?? new Map<number, number>(), lane: { points: agg?.points ?? [], buckets: result.buckets, max, ticks: [], marks: marks(id) } };
      });
      lanes.replaceChildren(...rows.map((row, n) => {
        const agg = byId.get(defined(ids[n]));
        const facts = agg ? `average ${Number.isFinite(agg.mean) ? reading(metric.value, agg.mean) : "n/a"} · peak ${reading(metric.value, agg.peak)}` : "no readings";
        return el("li", {}, el("span", { className: "name" }, ...named(defined(ids[n]))),
          el("span", { className: "lane-plot" }, row.canvas, row.cursor, ...(n ? [] : [el("span", { className: "bounds", "aria-hidden": "true" }, el("span", {}, reading(metric.value, max)), el("span", {}, "0"))])),
          el("span", { className: "lane-facts" }, row.reading, " ", el("span", { className: "hint" }, facts)));
      }));
      lanes.dataset.lanes = rows.length > 4 ? "many" : rows.length > 1 ? "few" : "one";
      legend.textContent = `Line: average of ${span(result.step)}. Shade: highest reading. Gray: no readings. Red diamond: disk full or a process killed for memory. Amber ring: memory pressure or connection lost.`;
      events.replaceChildren(...result.events.map((e) => {
        const what = [el("span", { className: `lamp ${grave(e.kind) ? "failed" : "caution"}`, "aria-hidden": "true" }), el("span", { className: "when" }, time(e.at)), " ", el("span", {}, ...named(e.id)), " ", el("span", {}, e.detail)];
        if (!points.length) return el("li", { className: "event" }, ...what); // no lanes to show it in
        const jump = el("button", { type: "button", className: "event" }, ...what);
        jump.onclick = () => { keep(Math.floor(along(e.at) * last())); playhead.scrollIntoView({ block: "nearest" }); };
        return el("li", {}, jump);
      }));
      if (!result.events.length) events.append(el("li", { className: "hint" }, "No alerts in this selection."));
      paint = () => {
        const width = playhead.clientWidth || 600;
        const ticks = timeTicks(shown.start, shown.start + last() * shown.step, Math.max(2, Math.floor(width / 110)));
        axis.replaceChildren(timeAxis(ticks, along));
        for (const row of rows) draw(row.canvas, { ...row.lane, ticks: ticks.map((t) => along(t.at)) });
      };
      graph.hidden = legend.hidden = !points.length;
      alerts.hidden = !choices.length;
      paint();
      read(rest());
    } catch (error) {
      if (generation !== revision) return;
      clear();
      status.className = "status-line bad";
      status.textContent = `Could not load history: ${errMessage(error)}. Press Refresh to try again.`;
    } finally {
      // A superseded load must not re-enable Refresh mid-flight for the newer one.
      if (generation === revision) endBusy();
    }
  }

  for (const field of [metric, ...range.map(({ box }) => box)]) field.addEventListener("change", () => void load());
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
    if (hasWinEvents) window.addEventListener(THEME_CHANGE_EVENT, onTheme);
    void load(chosen().length === 0);
  };
}

/** Parts the start page, the workload views, the map and the history page draw with. Lazy chunks only: the entry never imports this. */
import { el, svg } from "./dom.ts";
import { LAMP_NAME, LAMP_ORDER, type Breakdown } from "./dashboard.ts";
import { dateOf } from "./time.ts";
import type { Run } from "./types.ts";

/** Minutes between two axis marks. */
const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10080];

export type Tick = { at: number; label: string; /** Starts a day, and is labelled with the date. */ day: boolean };

/** Reviews by outcome, without those that count zero. What went wrong keeps the color of its state. */
export function outcomes(r: Pick<Run, "ok" | "failed" | "timeouts" | "skipped" | "other">): (Node | string)[] {
  const parts = [["ok", r.ok, ""], ["failed", r.failed, "bad"], ["timed out", r.timeouts, "caution"], ["skipped", r.skipped, ""], ["other", r.other, ""]] as const;
  return parts.filter(([, n]) => n > 0).flatMap(([name, n, tone], k) => [k ? ", " : "", el("span", { className: `whole ${tone}` }, `${n.toLocaleString()} ${name}`)]);
}

/** Marks of a time axis at even local times (10:15, 10:30, or midnights) inside `start` to `end`, at most `most` of them. */
export function timeTicks(start: number, end: number, most: number): Tick[] {
  const first = dateOf(start);
  if (first === null || dateOf(end) === null || end <= start || most < 1) return [];
  const minutes = (end - start) / 60_000;
  let step = STEPS.find((s) => minutes / s < most) ?? 10080;
  while (minutes / step >= most) step *= 2;
  const ticks: Tick[] = [];
  // Counted from local midnight by calendar fields, so marks stay on the hour across a clock change.
  for (let n = 0; ticks.length < most; n++) {
    const mark = step < 1440 ? new Date(first.getFullYear(), first.getMonth(), first.getDate(), 0, n * step) : new Date(first.getFullYear(), first.getMonth(), first.getDate() + n * step / 1440);
    const at = mark.getTime();
    if (!(at <= end)) break;
    if (at < start) continue;
    const midnight = mark.getHours() === 0 && mark.getMinutes() === 0;
    ticks.push({ at, day: midnight, label: midnight ? mark.toLocaleDateString(undefined, { month: "short", day: "numeric" }) : mark.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) });
  }
  return ticks;
}

/** The labels of a time axis, each centred under its mark, which `at` places from 0 to 1. Where the sheet sets `--keep: 1`, none runs past an end. */
export function timeAxis(ticks: readonly Tick[], at: (ms: number) => number): HTMLElement {
  return el("div", { className: "time-axis", "aria-hidden": "true" }, ...ticks.map((t) => {
    const mark = el("span", { className: t.day ? "day" : "" }, t.label);
    const half = `var(--keep, 0) * ${0.3 * t.label.length}em`; // digits and capitals are 0.6em wide, or less
    mark.style.left = `clamp(${half}, ${100 * at(t.at)}%, 100% - ${half})`;
    return mark;
  }));
}

/** `ssh build-01.example.net` as its way in and its short name, where the short one is no other station's too. */
export function calling(name: string, all: readonly string[]): [string, string] {
  const [way, host] = name.split(" ");
  if (!host || (way !== "ssh" && way !== "provider")) return ["", name];
  // The first label of a host name; an address stays whole.
  const brief = (s: string) => /^(?:[^@]*@)?(?=[^.:@]*[a-z][^.:@]*(?:\.|$))[^.:@]+/i.exec(s)?.[0] ?? s;
  return [way, all.some((other) => other !== name && brief(other.split(" ")[1] ?? "") === brief(host)) ? host : brief(host)];
}

/** Values over time as steps: a 2px trace with its wash under it, and a gap where a value is null. `top` is the value at the
 *  full height. `under` is drawn first. Needs no sheet: the caller gives the size. `sparkline(run.trend)` is a run's rate. */
export function sparkline(values: readonly (number | null)[], top: number = Math.max(1, ...values.map((v) => v ?? 0)), ...under: SVGElement[]): SVGElement {
  let line = "", wash = "";
  values.forEach((v, i) => {
    if (v === null) return;
    const y = (100 - 100 * Math.min(1, v / top)).toFixed(2);
    line += `${typeof values[i - 1] === "number" ? "V" : `M${i} `}${y}H${i + 1}`;
    wash += `M${i} 100V${y}H${i + 1}V100Z`;
  });
  const chart = svg("svg", { viewBox: `0 0 ${Math.max(1, values.length)} 100`, preserveAspectRatio: "none", "aria-hidden": "true", "shape-rendering": "crispEdges" });
  chart.append(...under,
    svg("path", { d: wash, fill: "var(--cyan)", "fill-opacity": 0.16 }),
    svg("path", { d: line, fill: "none", stroke: "var(--cyan)", "stroke-width": 2, "vector-effect": "non-scaling-stroke" }));
  chart.style.overflow = "visible"; // the trace along an edge keeps its full width
  return chart;
}

/** Round figures whose half needs no more digits. */
const FULL = [1, 1.2, 1.6, 2, 2.4, 3, 4, 5, 6, 8, 10];
/** What the full height of a chart stands for: the next round figure at or above `peak`, at least 10. */
export function fullScale(peak: number): number {
  if (!(peak > 10)) return 10;
  const unit = 10 ** Math.floor(Math.log10(peak));
  // A value near the end of the number range has no round figure above it.
  return FULL.map((s) => s * unit).find((s) => s >= peak && Number.isFinite(s)) ?? peak;
}

/** The lowest and the highest reading of several, and one text when both read the same. */
export const spanOf = (least: string, most: string): string => least === most ? `all ${least}` : `${least} to ${most}`;

/** A reading with its number large and its unit small: "49%", "1.5 MiB/s", "852 tok/s". Text without a leading number stays whole. */
export function figure(text: string): (string | HTMLElement)[] {
  const [, value = "", unit = ""] = /^([+-]?[\d.,]+[kMBT]?)(\D.*)$/.exec(text) ?? [];
  return value ? [value, el("small", unit === "%" ? { className: "tight" } : {}, unit)] : [text];
}

/** Keyboard slider navigation (Arrow, Page, Home, End, optional Escape) shared by chart cursors and playheads. */
export function bindSliderKeys(
  target: HTMLElement,
  opts: { current: () => number; max: () => number; page: () => number; onMove: (next: number) => void; onEscape?: () => void },
): void {
  target.addEventListener("keydown", (e) => {
    const cur = opts.current(), hi = opts.max(), step = opts.page();
    let next: number | undefined;
    switch (e.key) {
      case "ArrowLeft": case "ArrowDown": next = cur - 1; break;
      case "ArrowRight": case "ArrowUp": next = cur + 1; break;
      case "PageDown": next = cur - step; break;
      case "PageUp": next = cur + step; break;
      case "Home": next = 0; break;
      case "End": next = hi; break;
      case "Escape": if (opts.onEscape) opts.onEscape(); return;
      default: return;
    }
    e.preventDefault();
    opts.onMove(Math.min(hi, Math.max(0, next)));
  });
}

/** A group's machines as one bar, split by state at the sweep, worst first. `max` fills the track. */
export function stateBar(r: Breakdown, max: number): HTMLElement {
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
  return el("span", { className: "track" }, bar);
}

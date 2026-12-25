/** Parts the start page, the workload views and the history page draw with. Lazy chunks only: the entry never imports this. */
import { el } from "./dom.ts";
import { LAMP_NAME, LAMP_ORDER, type Breakdown } from "./dashboard.ts";
import { dateOf } from "./time.ts";

/** Minutes between two axis marks. */
const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10080];

export type Tick = { at: number; label: string; /** Starts a day, and is labelled with the date. */ day: boolean };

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

/** The labels of a time axis, each centred under its mark, which `at` places from 0 to 1. */
export function timeAxis(ticks: readonly Tick[], at: (ms: number) => number): HTMLElement {
  return el("div", { className: "time-axis", "aria-hidden": "true" }, ...ticks.map((t) => {
    const mark = el("span", { className: t.day ? "day" : "" }, t.label);
    mark.style.left = `${100 * at(t.at)}%`;
    return mark;
  }));
}

/** The lowest and the highest reading of several, and one text when both read the same. */
export const spanOf = (least: string, most: string): string => least === most ? `all ${least}` : `${least} to ${most}`;

/** A reading with its number large and its unit small: "49%", "1.5 MiB/s", "852 tok/s". Text without a leading number stays whole. */
export function figure(text: string): (string | HTMLElement)[] {
  const [, value = "", unit = ""] = /^([+-]?[\d.,]+[kMBT]?)(\D.*)$/.exec(text) ?? [];
  return value ? [value, el("small", {}, unit)] : [text];
}

/** A group's machines as one bar, split by state at the sweep, worst first. `max` is the largest group. */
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

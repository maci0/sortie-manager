import { defined } from "../defined.ts";
import { pctOf } from "../pct.ts";
import { codepoint } from "../codepoint.ts";
import branches from "./branches.css" with { type: "text" };
import { mountPanes } from "./panes.ts";
import type { Item } from "./types.ts";
import { LAMP_NAME, LAMP_ORDER } from "./dashboard.ts";
import { adoptStyles, el, natural, share, svg } from "./dom.ts";
import type { Graph, MachineNode } from "./viz/model.ts";

adoptStyles(branches);

/** State lane titles: `LAMP_NAME` capitalized, in worst-first `LAMP_ORDER`. Capitalizes the
 * first code point, not UTF-16 unit: `charAt(0)` on an astral letter yields a lone surrogate,
 * whose `toUpperCase()` is a no-op, so the letter never capitalizes. */
const titleOf = (lamp: (typeof LAMP_ORDER)[number]): string => {
  const name = LAMP_NAME[lamp];
  const first = String.fromCodePoint(defined(name.codePointAt(0)));
  return first.toUpperCase() + name.slice(first.length);
};

// One layer per machine, three for the group. SVG scales with the available lane width.
function stack(layers: number): SVGElement {
  const mark = svg("svg", { class: "rack", viewBox: `0 0 48 ${26 + layers * 10}`, "aria-hidden": "true" });
  for (let j = layers - 1; j >= 0; j--) {
    const plate = svg("g", { transform: `translate(0 ${j * 10})`, "stroke-linejoin": "round" });
    plate.append(
      svg("path", { d: "M2 13v8l22 12 22-12v-8z", fill: "var(--face)", stroke: "currentColor" }),
      svg("path", { d: "M24 25v8l22-12v-8z", fill: "var(--night)", opacity: 0.4 }),
      svg("path", { d: "M2 13 24 1l22 12-22 12z", fill: "var(--lid)", stroke: "currentColor" }),
      svg("path", { d: "M6 19l2 1m2 1 2 1m19 3 11-6", fill: "none", stroke: "currentColor", "stroke-width": 2 }),
    );
    mark.append(plate);
  }
  return mark;
}

let laneSeq = 0;
/** The panel last filled and the inputs it was filled from. */
let drawn: { panel: HTMLElement; from: string } | undefined;

export function lanes(graph: Graph, items: Item[], select: (id: string, focus: boolean) => void, redraw: () => void, emptyFleet: string): void {
  const picker = defined(document.querySelector<HTMLSelectElement>("#map-view"));
  const panel = defined(document.getElementById("lanes"));
  const map = defined(document.getElementById("topology"));
  if (!picker.onchange) mountPanes();
  const expanded = new Set(Array.from(panel.querySelectorAll<HTMLButtonElement>('button[aria-expanded="true"]'), b => b.dataset.group));
  // Not only on a change: a reload in Firefox and Back in Chromium restore the picked view without that event.
  const show = () => {
    map.hidden = picker.value !== "links";
    panel.hidden = !map.hidden;
  };
  show();
  picker.onchange = () => {
    panel.scrollTop = 0;
    show();
    redraw();
  };

  const auto = items.some(i => i.profile !== items[0]?.profile) ? "profile" : "backend";
  defined(picker.options[0]).textContent = auto === "profile" ? "Auto · Workloads" : "Auto · Backends";
  if (panel.hidden) return;
  panel.style.overflow = "auto";
  // The group list scrolls; make the scroller itself keyboard-reachable (WCAG 2.1.1).
  panel.tabIndex = 0;
  const mode = picker.value === "auto" ? auto : picker.value;
  // Telemetry ticks redraw with only `activity` changed, which no tile shows. Rebuilding then
  // would drop a click held across the tick and focus the focused tile again.
  const from = JSON.stringify([mode, emptyFleet, graph.selected, graph.machines, items.map((i) => [i.profile, i.repo, i.machine])]);
  if (drawn?.panel === panel && drawn.from === from) return;
  const groups = new Map<string, MachineNode[]>();
  let peak = 0;
  // Label identity folds to NFC like the group names above: the same repo spelled NFD by one
  // machine and NFC by another ("cafe\u0301" vs "café") is one visible label, so the duplicate
  // check must compare the folded form or it strips the disambiguating id from neither tile.
  const labels = new Set<string>();
  const duplicates = new Set<string>();
  const states = new Map<string, string>();
  graph.machines.forEach((m, index) => {
    const i = defined(items[index]);
    states.set(m.id, i.machine);
    if (typeof m.rate === "number" && Number.isFinite(m.rate) && m.rate > peak) peak = m.rate;
    const name = (mode === "state" ? titleOf(m.lamp) : mode === "backend" ? m.backend :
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
  const active = document.activeElement;
  // Only draw branches when every machine fits in the preview. CSS also checks pane size.
  const preview = 4;
  const tree = rows.length > 0 && rows.length <= 2 && graph.machines.length <= 7 && rows.every(([, machines]) => machines.length <= preview + 1);
  const fragment = el("div", { className: tree ? "branches" : "" });
  if (tree) {
    // A one-tile lane spans 11rem to 18rem so its hub text fits. Other lanes get 13rem per tile.
    const weights = rows.map(([, machines]) => machines.length === 1 ? 18 / 13 : machines.length);
    fragment.style.setProperty("--lanes", weights.map(w => `minmax(${w < 2 ? "11rem" : 0}, ${w}fr)`).join(" "));
    fragment.style.setProperty("--total", String(weights.reduce((sum, w) => sum + w, 0)));
  }
  let focus: HTMLButtonElement | undefined;
  for (const [name, machines] of rows) {
    const counts = { running: 0, failed: 0, caution: 0, idle: 0 };
    for (const m of machines) counts[m.lamp]++;
    const bar = el("div", { className: "stack", "aria-hidden": "true" });
    const summary: string[] = [];
    for (const lamp of LAMP_ORDER) {
      if (!counts[lamp]) continue;
      const segment = el("span", { className: lamp });
      segment.style.width = `${100 * counts[lamp] / graph.machines.length}%`;
      bar.append(segment);
      summary.push(`${counts[lamp]}\u00a0${LAMP_NAME[lamp]}`);
    }
    const first = defined(machines[0]);
    const backend = mode === "profile" && machines.every(m => m.backend === first.backend) ? first.backend : "";
    const heading = el("div", { className: "group-headline" }, el("strong", { lang: "und", dir: "auto" }, name),
      backend ? el("span", { className: "hint" }, backend) : "", bar,
      el("div", { className: "hint" }, mode === "state" ? `${machines.length} of ${items.length}` : summary.join("\u00a0· ")));
    const tiles = el("div", { className: "nodes" });
    const group = `${mode}:${name}`;
    const extra: HTMLButtonElement[] = [];
    for (const m of machines) {
      const detail = duplicates.has(m.label.normalize("NFC")) ? m.id : backend ? "" : mode === "profile" ? m.backend : m.detail;
      const machine = defined(states.get(m.id));
      const title = [...new Set([m.label, m.backend, m.detail, machine, m.id])].join(" · ");
      const button = el("button", { type: "button", className: "mini", "aria-label": title,
        "aria-pressed": String(graph.selected === m.id) }, el("span", { className: `lamp ${m.lamp}`, "aria-hidden": "true" }), " ",
        m.label);
      // The dot tells the state by color alone, so a state other than running is spelled out, unless the lane is named after it.
      const state = m.lamp === "running" || (mode === "state" && machine === LAMP_NAME[m.lamp]) ? "" : machine;
      if (detail || state) button.append(el("br"));
      if (detail) button.append(el("span", { className: typeof m.rate === "number" && detail === m.detail ? "hint live" : "hint" }, detail));
      if (state) button.append(el("span", { className: "hint" }, detail ? `\u00a0· ${state}` : state));
      const percent = tree ? pctOf(m.rate, peak) : null;
      if (percent !== null && detail === m.detail) {
        button.append(share(percent / 100));
        button.setAttribute("aria-label", `${title} · ${Math.round(percent)}% of the fastest visible rate`);
      }
      button.dataset.machine = m.id;
      button.dataset.focusKey = `tile:${m.id}`;
      button.onclick = () => select(m.id, true);
      if (active instanceof HTMLElement && active.dataset.machine === m.id) focus = button;
      if (tiles.childElementCount >= preview && graph.selected !== m.id) extra.push(button);
      tiles.append(button);
    }
    if (extra.length > 1) {
      const more = el("button", { type: "button", className: "mini" });
      more.dataset.group = group;
      function show(open: boolean) {
        for (const tile of extra) tile.hidden = !open;
        more.setAttribute("aria-expanded", String(open));
        more.setAttribute("aria-controls", extra.map((t) => { if (!t.id) t.id = `lane-tile-${laneSeq++}`; return t.id; }).join(" "));
        more.textContent = open ? `Fold to ${machines.length - extra.length} tiles` : `+${extra.length} more tiles`;
        more.setAttribute("aria-label", `${more.textContent} in ${name}`);
      }
      show(expanded.has(group));
      more.onclick = () => show(more.getAttribute("aria-expanded") !== "true");
      if ((active instanceof HTMLElement && active.dataset.group === group) || focus?.hidden) focus = more;
      tiles.insertBefore(more, defined(extra[0]));
    }
    const row = el("div", { className: "lane" }, heading);
    if (tree) {
      heading.prepend(stack(3));
      const count = machines.length;
      row.style.setProperty("--nodes", String(count));
      const bus = svg("svg", { viewBox: `0 0 ${count * 100} 48`, preserveAspectRatio: "none", "aria-hidden": "true" });
      for (const [i, machine] of machines.entries()) {
        const x = i * 100 + 50;
        const center = count * 50;
        const wire = svg("path", { d: `M${center} 0 C${center} 28 ${x} 20 ${x} 48`, "vector-effect": "non-scaling-stroke", pathLength: 100 });
        const button = defined(tiles.children[i]);
        button.prepend(stack(1));
        const highlight = () => wire.classList.toggle("highlight", button.matches(":hover, :focus-visible"));
        for (const event of ["pointerenter", "pointerleave", "focus", "blur"]) button.addEventListener(event, highlight);
        if (machine.id === graph.selected) {
          wire.classList.add("selected");
          bus.append(wire);
        } else bus.prepend(wire);
      }
      row.append(bus);
    }
    row.append(tiles);
    fragment.append(row);
  }
  if (!rows.length) fragment.append(el("p", { className: "hint" }, stack(3), emptyFleet || "Clear filters to see the full topology."));
  panel.replaceChildren(fragment);
  drawn = { panel, from };
  focus?.focus({ preventScroll: true });
}

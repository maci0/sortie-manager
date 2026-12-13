import { defined } from "../defined.ts";
import { codepoint } from "../codepoint.ts";
import branches from "./branches.css" with { type: "text" };
import { mountPanes } from "./panes.ts";
import type { Item } from "./types.ts";
import { LAMP_NAME, LAMP_ORDER } from "./dashboard.ts";
import { el, natural, svg } from "./dom.ts";
import type { Graph, MachineNode } from "./viz/model.ts";

/** State lane titles: `LAMP_NAME` capitalized, in worst-first `LAMP_ORDER`. Capitalizes the
 * first code point, not UTF-16 unit: `charAt(0)` on an astral letter yields a lone surrogate,
 * whose `toUpperCase()` is a no-op, so the letter never capitalizes. */
const titleOf = (lamp: (typeof LAMP_ORDER)[number]): string => {
  const name = LAMP_NAME[lamp];
  const first = String.fromCodePoint(defined(name.codePointAt(0)));
  return first.toUpperCase() + name.slice(first.length);
};

let laneSeq = 0;

export function lanes(graph: Graph, items: Item[], select: (id: string, focus: boolean) => void, redraw: () => void): void {
  const picker = defined(document.querySelector<HTMLSelectElement>("#map-view"));
  const panel = defined(document.getElementById("lanes"));
  const map = defined(document.getElementById("topology"));
  if (!picker.onchange) {
    mountPanes();
    // Load the diagram styles with the lazy view. Older browsers keep compact rows.
    if ("adoptedStyleSheets" in document) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(branches);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    }
  }
  const expanded = new Set(Array.from(panel.querySelectorAll<HTMLButtonElement>('button[aria-expanded="true"]'), b => b.dataset.group));
  picker.onchange = () => {
    panel.scrollTop = 0;
    map.hidden = picker.value !== "links";
    panel.hidden = !map.hidden;
    redraw();
  };

  const auto = items.some(i => i.profile !== items[0]?.profile) ? "profile" : "backend";
  defined(picker.options[0]).textContent = auto === "profile" ? "Auto · Workloads" : "Auto · Backends";
  if (panel.hidden) return;
  panel.style.overflow = "auto";
  // The group list scrolls; make the scroller itself keyboard-reachable (WCAG 2.1.1).
  panel.tabIndex = 0;
  const mode = picker.value === "auto" ? auto : picker.value;
  const groups = new Map<string, MachineNode[]>();
  // Label identity folds to NFC like the group names above: the same repo spelled NFD by one
  // machine and NFC by another ("cafe\u0301" vs "café") is one visible label, so the duplicate
  // check must compare the folded form or it strips the disambiguating id from neither tile.
  const labels = new Set<string>();
  const duplicates = new Set<string>();
  graph.machines.forEach((m, index) => {
    const i = defined(items[index]);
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
      summary.push(`${counts[lamp]} ${LAMP_NAME[lamp]}`);
    }
    const first = defined(machines[0]);
    const backend = mode === "profile" && machines.every(m => m.backend === first.backend) ? first.backend : "";
    const heading = el("div", { className: "group-headline" }, el("strong", { lang: "und", dir: "auto" }, name),
      backend ? el("span", { className: "hint" }, ` · ${backend}`) : "", bar,
      el("div", { className: "hint" }, mode === "state" ? `${machines.length} of ${items.length}` : summary.join(" · ")));
    const tiles = el("div", { className: "nodes" });
    const group = `${mode}:${name}`;
    const extra: HTMLButtonElement[] = [];
    for (const m of machines) {
      const detail = duplicates.has(m.label.normalize("NFC")) ? m.id : backend ? "" : mode === "profile" ? m.backend : m.detail;
      const title = [...new Set([m.label, m.backend, m.detail, titleOf(m.lamp), m.id])].join(" · ");
      const button = el("button", { type: "button", className: "mini", "aria-label": title,
        "aria-pressed": String(graph.selected === m.id) }, el("span", { className: `lamp ${m.lamp}`, "aria-hidden": "true" }), " ",
        m.label);
      if (detail) button.append(el("br"), el("span", { className: "hint" }, detail));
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
        more.textContent = open ? `Fold ${name} to ${extra.length} tiles` : `+${extra.length} more tiles`;
        more.setAttribute("aria-label", `${more.textContent} in ${name}`);
      }
      show(expanded.has(group));
      more.onclick = () => show(more.getAttribute("aria-expanded") !== "true");
      if (active instanceof HTMLElement && active.dataset.group === group) focus = more;
      tiles.insertBefore(more, defined(extra[0]));
    }
    const row = el("div", { className: "lane" }, heading);
    if (tree) {
      const icon = svg("svg", { viewBox: "0 0 24 24", class: "icon", "aria-hidden": "true" });
      icon.append(svg("path", { d: "M3 3h18v7H3z M3 14h18v7H3z M6 6.5h2m-2 11h2" }));
      heading.prepend(icon);
      const count = machines.length;
      row.style.setProperty("--nodes", String(count));
      const bus = svg("svg", { viewBox: `0 0 ${count * 100} 48`, preserveAspectRatio: "none", "aria-hidden": "true" });
      for (const [i, machine] of machines.entries()) {
        const x = i * 100 + 50;
        const center = count * 50;
        bus.append(svg("path", { d: `M${center} 0 C${center} 30 ${x} 18 ${x} 48`, "vector-effect": "non-scaling-stroke",
          class: machine.id === graph.selected ? "selected" : "" }));
      }
      row.append(bus);
    }
    row.append(tiles);
    fragment.append(row);
  }
  if (!rows.length) fragment.append(el("p", { className: "hint" }, "No machines match the filter or state. Clear the filters above to see the fleet."));
  panel.replaceChildren(fragment);
  focus?.focus({ preventScroll: true });
}

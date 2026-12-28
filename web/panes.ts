import { defined } from "../defined.ts";
import { adoptStyles, el, svg } from "./dom.ts";
import shell from "./shell.css" with { type: "text" };

adoptStyles(shell);

/** Grid splitters sit in the seams between the panels without changing the panel order. Their look is in `shell.css`. */
export function mountPanes(): void {
  const deck = defined(document.querySelector<HTMLElement>(".deck"));
  const actions = defined(document.querySelector<HTMLElement>(".bar-actions"));
  const fleet = defined(document.querySelector<HTMLElement>(".fleet"));
  const dock = defined(document.querySelector<HTMLElement>(".dock"));
  const toasts = document.querySelector<HTMLElement>(".toasts");
  const compact = matchMedia("(max-width: 60rem), (max-height: 42rem)");
  const existing = document.querySelector<HTMLElement>('.bar [aria-label="Layout"]');
  const tools = existing ?? el("div", { role: "group", "aria-label": "Layout" });
  if (!existing) actions.after(tools);
  deck.style.position = "relative";
  /** The notices and terminals stand under the map and the machine, beside the list. */
  const dockHeight = () => compact.matches ? 0 : dock.getBoundingClientRect().height + (toasts?.getBoundingClientRect().height ?? 0);
  const share = () => { deck.style.setProperty("--dock", `${dockHeight()}px`); };
  const machine = defined(document.querySelector<HTMLElement>(".machine"));
  /** The machine's scroll bar stands in the margin of the page, so its width decides what is left of that. */
  const bar = () => { deck.style.setProperty("--bar", `${machine.offsetWidth - machine.clientWidth}px`); };

  function pane(target: HTMLElement, name: string, side: boolean) {
    const icon = svg("svg", { class: "icon", viewBox: "0 0 24 24", "aria-hidden": "true" });
    icon.append(svg("rect", { x: 3, y: 4, width: 18, height: 16, rx: 2 }),
      svg("path", { d: side ? "M10 4v16" : "M3 11h18" }));
    const toggle = el("button", { type: "button", className: "mini" }, icon);
    target.id ||= side ? "sidebar" : "fleet-map";
    toggle.setAttribute("aria-controls", target.id);
    tools.append(toggle);
    // The label names the keys, as keyboard and screen reader users do not reach a `title` (WCAG 4.1.2).
    const grip = el("div", { role: "separator", tabIndex: 0, "aria-label": `${name} panel resize. Arrow keys resize, Home resets, End maximizes.`,
      "aria-orientation": side ? "vertical" : "horizontal", "aria-controls": target.id });
    const axis = side ? "width" : "height";
    const template = side ? "--columns" : "--rows";
    const coordinate = side ? "clientX" : "clientY";
    const key = `sortie-manager.${name}`;
    let size = 0;
    // Anything but a size this code stored is no preference: "abc" would be NaN, "1e999" Infinity.
    try {
      const storedSize = Number(localStorage.getItem(key));
      if (Number.isFinite(storedSize) && storedSize > 0) size = storedSize;
    } catch (e) {
      // Said in the console, as in storeGet: storage can be blocked.
      console.warn(`sortie-manager: cannot load ${key}`, e);
    }
    grip.append(el("span"));
    deck.append(grip);
    const least = side ? 300 : 170;
    let min = least;
    let max = least;
    let usualSize = least;
    const clamp = (n: number) => Math.min(max, Math.max(min, n));
    /**
     * A resize leaves this panel `least` and the other 490 or 260 px. Where the default size leaves one of them less, as
     * the map's does with a terminal open, that is the limit. Not for `pointermove`: no drag changes it, and each call reflows.
     */
    function measure() {
      if (target.hidden) return;
      const set = deck.style.getPropertyValue(template);
      if (set) deck.style.removeProperty(template);
      const usual = target.getBoundingClientRect()[axis];
      usualSize = usual;
      min = Math.round(Math.min(least, usual));
      max = Math.round(Math.max(least, deck.getBoundingClientRect()[axis] - (side ? 490 : 260 + dockHeight()), usual));
      if (set) deck.style.setProperty(template, set);
    }
    function layout() {
      const hidden = target.hidden;
      toggle.setAttribute("aria-expanded", String(!hidden));
      // The name says the state: a `title` shows only on hover, and color alone fails WCAG 1.4.1.
      toggle.title = `${hidden ? "Show" : "Hide"} ${name} panel`;
      toggle.setAttribute("aria-label", toggle.title);
      target.style.display = hidden ? "none" : "";
      const gripHidden = hidden || compact.matches;
      grip.style.display = gripHidden ? "none" : "";
      // The hidden grip leaves the tab order and the accessibility tree (WCAG 2.4.3, 4.1.2), as some screen readers still list one that is only not displayed.
      grip.tabIndex = gripHidden ? -1 : 0;
      if (gripHidden) grip.setAttribute("aria-hidden", "true"); else grip.removeAttribute("aria-hidden");
      const set = size > 0 ? `${clamp(size)}px` : "";
      deck.style.setProperty(template, hidden ? `${side ? "" : "0 "}minmax(0, 1fr)` : set && `${set} minmax(0, 1fr)`);
      if (side) defined(actions.parentElement).style.setProperty("--side", hidden ? "auto" : set); // the brand keeps to the list's column
      if (hidden) return;
      grip.setAttribute("aria-valuemin", String(min));
      grip.setAttribute("aria-valuemax", String(max));
      const now = String(clamp(Math.round(size > 0 ? size : usualSize)));
      grip.setAttribute("aria-valuenow", now);
      grip.setAttribute("aria-valuetext", `${name} panel ${now} pixels ${side ? "wide" : "tall"}`);
    }
    function save() {
      try { localStorage.setItem(key, String(size)); } catch (e) {
        // The size stands for this page, but is gone after a reload.
        console.warn(`sortie-manager: cannot save ${key}`, e);
      }
    }
    function reset() { size = 0; layout(); save(); }
    function relayout() { measure(); layout(); }
    toggle.onclick = () => {
      target.hidden = !target.hidden;
      if (target.hidden) layout();
      else { target.style.display = ""; relayout(); }
    };
    grip.ondblclick = reset;
    grip.onkeydown = e => {
      if (e.key === "Home") { e.preventDefault(); reset(); return; }
      if (e.key === "End") { e.preventDefault(); measure(); size = max; layout(); save(); return; }
      const k = e.key;
      const dir = k === "PageDown" || k === (side ? "ArrowRight" : "ArrowDown") ? 1 : k === "PageUp" || k === (side ? "ArrowLeft" : "ArrowUp") ? -1 : 0;
      if (!dir) return;
      e.preventDefault();
      measure();
      size = clamp(target.getBoundingClientRect()[axis] + dir * (k[0] === "P" ? 240 : 24));
      layout(); save();
    };
    let offset = 0;
    grip.onpointerdown = e => {
      if (e.button !== 0) return;
      measure();
      offset = e[coordinate] - target.getBoundingClientRect()[axis];
      grip.setPointerCapture(e.pointerId);
    };
    grip.onpointermove = e => {
      if (!grip.hasPointerCapture(e.pointerId)) return;
      size = clamp(e[coordinate] - offset);
      layout();
    };
    grip.onlostpointercapture = save;
    const sizes = new ResizeObserver(() => {
      if (!side) { share(); bar(); }
      relayout();
    });
    sizes.observe(deck);
    if (!side) {
      sizes.observe(dock);
      if (toasts) sizes.observe(toasts);
    }
    // The map's default height differs where nothing climbs (`#lanes.low`).
    if (!side) new MutationObserver(relayout).observe(defined(document.getElementById("lanes")), { attributeFilter: ["class"] });
    compact.addEventListener("change", relayout);
    relayout();
    if (side) {
      const reveal = () => { if (target.hidden) toggle.click(); };
      defined(document.querySelector('a[href="#fleet-filter"]')).addEventListener("click", reveal);
      document.addEventListener("keydown", e => {
        if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        if (e.key === "/" && e.target instanceof Element && !e.target.closest("input,textarea,select,dialog,.dock,[contenteditable]")) reveal();
      }, true);
    }
  }
  // Its place in the search field is in `shell.css`.
  document.getElementById("open-palette")?.removeAttribute("hidden");
  addEventListener("sortie-theme-change", bar);
  pane(fleet, "Machines", true);
  pane(defined(document.querySelector<HTMLElement>(".map")), "Topology", false);
}

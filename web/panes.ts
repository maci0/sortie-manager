import { defined } from "../defined.ts";
import { el, svg } from "./dom.ts";

/** Grid splitters occupy the existing gaps without changing the panel order. */
export function mountPanes(): void {
  const deck = defined(document.querySelector<HTMLElement>(".deck"));
  const actions = defined(document.querySelector<HTMLElement>(".bar-actions"));
  const fleet = defined(document.querySelector<HTMLElement>(".fleet"));
  const compact = matchMedia("(max-width: 60rem), (max-height: 42rem)");
  const tools = el("div", { role: "group", "aria-label": "Layout" });
  actions.after(tools);
  deck.style.position = "relative";

  function pane(target: HTMLElement, name: string, side: boolean) {
    const icon = svg("svg", { class: "icon", viewBox: "0 0 24 24", "aria-hidden": "true" });
    icon.append(svg("rect", { x: 3, y: 4, width: 18, height: 16, rx: 2 }),
      svg("path", { d: side ? "M10 4v16" : "M3 11h18" }));
    const toggle = el("button", { type: "button", className: "mini" }, icon);
    target.id ||= side ? "sidebar" : "fleet-map";
    toggle.setAttribute("aria-controls", target.id);
    tools.append(toggle);
    const grip = el("div", { role: "separator", tabIndex: 0, "aria-label": `${name} panel resize`,
      "aria-orientation": side ? "vertical" : "horizontal", "aria-controls": target.id,
      });
    // Window splitter pattern (WCAG 4.1.2): announce keys in the label, not only in a
    // hover title a keyboard/SR user never reaches; aria-valuenow/text below carry the value.
    grip.setAttribute("aria-label", `${name} panel resize. Arrow keys resize, Home resets, End maximizes.`);
    const axis = side ? "width" : "height";
    const template = side ? "--columns" : "--rows";
    const coordinate = side ? "clientX" : "clientY";
    const key = `sortie-manager.${name}`;
    let size = 0;
    // Stored size is a plain pixel count this code wrote; anything else (a stale
    // or hand-edited value) is no preference. `Number()` alone reads "abc" as NaN,
    // which then poisons `clamp`/`aria-valuenow`, and "1e999" as Infinity.
    try {
      const storedSize = Number(localStorage.getItem(key));
      if (Number.isFinite(storedSize) && storedSize > 0) size = storedSize;
    } catch (e) {
      // Name the failure like storeGet/storeSet so a private-mode/quota
      // failure is diagnosable, not a resize that mysteriously never persists.
      console.warn(`sortie-manager: cannot load ${key}`, e);
    }
    Object.assign(grip.style, {
      position: "absolute", inset: side ? "0 0 0 auto" : "auto 0 0 0",
      gridColumn: side ? "1 / 2" : "-2 / -1", gridRow: side ? "1 / -1" : "1 / 2",
      justifySelf: side ? "end" : "stretch", alignSelf: side ? "stretch" : "end",
      transform: side ? "translateX(calc(50% + var(--gap) / 2))" : "translateY(calc(50% + var(--gap) / 2))",
      [axis]: "max(var(--gap), 1.5rem)", zIndex: "1", display: "grid", placeItems: "center",
      cursor: side ? "col-resize" : "row-resize", touchAction: "none",
    });
    const mark = el("span");
    Object.assign(mark.style, { width: side ? "4px" : "3rem", height: side ? "3rem" : "4px",
      background: "currentColor" });
    grip.append(mark);
    deck.append(grip);
    const min = side ? 300 : 170;
    const max = () => Math.max(min, deck.getBoundingClientRect()[axis] - (side ? 490 : 260));
    const clamp = (n: number) => Math.min(max(), Math.max(min, n));
    function layout() {
      // Read the deck size once before any write below: `clamp`/`max` re-read it per
      // call, so a drag `pointermove` paid deck-rect reads after the template/display
      // writes dirtied layout (a forced reflow per read site). The deck's own rect is
      // viewport-driven and unchanged by the template write, so one pre-write read
      // serves every clamp and the aria-valuemax in this call.
      const deckMax = max();
      const clampNow = (n: number) => Math.min(deckMax, Math.max(min, n));
      const hidden = target.hidden;
      toggle.setAttribute("aria-expanded", String(!hidden));
      // State in the accessible name, not title+color alone: title is hover-only and
      // color alone fails WCAG 1.4.1; aria-expanded already carries it for AT.
      toggle.title = `${hidden ? "Show" : "Hide"} ${name} panel`;
      toggle.setAttribute("aria-label", toggle.title);
      target.style.display = hidden ? "none" : "";
      const gripHidden = hidden || compact.matches;
      grip.style.display = gripHidden ? "none" : "grid";
      // A hidden grip leaves tab order and the AT tree with its panel (WCAG 2.4.3/4.1.2):
      // display:none alone still lists the separator in some virtual cursors until paint.
      grip.tabIndex = gripHidden ? -1 : 0;
      if (gripHidden) grip.setAttribute("aria-hidden", "true"); else grip.removeAttribute("aria-hidden");
      if (!side) fleet.style.gridRow = hidden && !compact.matches ? "1" : "";
      deck.style.setProperty(template, hidden ? "minmax(0, 1fr)"
        : size > 0 ? `${clampNow(size)}px minmax(0, 1fr)` : "");
      grip.setAttribute("aria-valuemin", String(min));
      grip.setAttribute("aria-valuemax", String(deckMax));
      const now = String(clampNow(Math.round(target.getBoundingClientRect()[axis])));
      grip.setAttribute("aria-valuenow", now);
      grip.setAttribute("aria-valuetext", `${name} panel ${now} pixels ${side ? "wide" : "tall"}`);
    }
    function save() {
      try { localStorage.setItem(key, String(size)); } catch (e) {
        // Named like storeSet: the in-memory size stands for
        // this page, but a failed save must not silently lose the resize on reload.
        console.warn(`sortie-manager: cannot save ${key}`, e);
      }
    }
    function reset() { size = 0; layout(); save(); }
    toggle.onclick = () => { target.hidden = !target.hidden; layout(); };
    grip.ondblclick = reset;
    grip.onkeydown = e => {
      if (e.key === "Home") { e.preventDefault(); reset(); return; }
      if (e.key === "End") { e.preventDefault(); size = max(); layout(); save(); return; }
      const k = e.key;
      const dir = k === "PageDown" || k === (side ? "ArrowRight" : "ArrowDown") ? 1 : k === "PageUp" || k === (side ? "ArrowLeft" : "ArrowUp") ? -1 : 0;
      if (!dir) return;
      e.preventDefault();
      size = clamp(target.getBoundingClientRect()[axis] + dir * (k[0] === "P" ? 240 : 24));
      layout(); save();
    };
    let offset = 0;
    grip.onpointerdown = e => {
      if (e.button !== 0) return;
      offset = e[coordinate] - target.getBoundingClientRect()[axis];
      grip.setPointerCapture(e.pointerId);
    };
    grip.onpointermove = e => {
      if (!grip.hasPointerCapture(e.pointerId)) return;
      size = clamp(e[coordinate] - offset);
      layout();
    };
    grip.onlostpointercapture = save;
    new ResizeObserver(layout).observe(deck);
    compact.addEventListener("change", layout);
    layout();
    if (side) {
      const reveal = () => { if (target.hidden) toggle.click(); };
      defined(document.querySelector('a[href="#fleet-filter"]')).addEventListener("click", reveal);
      document.addEventListener("keydown", e => {
        if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        if (e.key === "/" && e.target instanceof Element && !e.target.closest("input,textarea,select,dialog,.dock,[contenteditable]")) reveal();
      }, true);
    }
  }
  pane(fleet, "Machines", true);
  pane(defined(document.querySelector<HTMLElement>(".map")), "Topology", false);
}

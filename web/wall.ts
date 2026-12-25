import { isUp } from "../machinestate.ts";
import { el } from "./dom.ts";
import type { Item } from "./types.ts";

/**
 * The desktops wall: live view-only previews on the start page. Lazy-loaded by
 * `app.ts` on the first dashboard paint and kept out of the entry chunk (every
 * visit parses that before first paint; no wall stream connects until the user
 * presses "Show desktops"). All fleet state arrives as injected deps, so this
 * leaf never imports the entry back.
 */
export type WallDeps = {
  checked: Set<string>;
  items: () => Item[];
  visibleItems: () => Item[];
  shortName: (i: Item) => string;
  select: (id: string, focusDetail?: boolean) => void;
  openDesktop: (title: string, id: string) => void;
  showDesktopLazy: (target: HTMLElement, id: string, thumbnail: boolean) => Promise<() => void>;
};

/** Desktops shown at once on the start page: each is its own `sortie ssh` stream and a full-size framebuffer. */
const WALL_MAX = 8;
const wall = { card: null as HTMLElement | null, ends: [] as (() => void)[] };

export function hideWall(): void {
  for (const end of wall.ends.splice(0)) end();
  wall.card?.querySelector(".wall")?.replaceChildren();
  const b = wall.card?.querySelector<HTMLButtonElement>("button");
  if (b) { b.textContent = "Show desktops"; b.disabled = false; b.removeAttribute("aria-busy"); b.setAttribute("aria-expanded", "false"); }
}

/** Live view-only desktops of the first running machines the fleet list shows. Click one to open it. */
export function wallCard({ checked, items, visibleItems, shortName, select, openDesktop, showDesktopLazy }: WallDeps): HTMLElement {
  if (wall.card) return wall.card;
  const grid = el("div", { className: "wall" });
  const toggle = el("button", { type: "button" }, "Show desktops");
  toggle.setAttribute("aria-expanded", "false");
  toggle.dataset.focusKey = "wall-toggle";
  toggle.addEventListener("click", () => {
    if (wall.ends.length) return hideWall();
    toggle.disabled = true;
    toggle.setAttribute("aria-busy", "true");
    toggle.textContent = "Connecting to live desktops…";
    // Ticked machines when any are ticked, else the fleet list as filtered and sorted.
    const running = (checked.size ? items().filter((i) => checked.has(i.id)) : visibleItems()).filter((i) => isUp(i.machine));
    for (const i of running.slice(0, WALL_MAX)) {
      // Thumbnails are view-only previews; the Open button beside each names it. The
      // stream (incl. noVNC's focusable canvas) must leave tab order and the AT tree
      // together: inert covers the canvas noVNC appends after this div is built,
      // aria-hidden alone would hide focusable content (WCAG 4.1.2). showDesktop
      // sets inert on its own screen; this wrapper keeps the wall tile inert too.
      // No `aria-hidden` on the tile (WCAG 4.1.2): `inert` removes the focusable
      // canvas from tab order and AT; the sibling "Open desktop" button is the
      // tile's only stop, and its name is the text alternative (thumbnail stream
      // is unlabelled bitmap, WCAG 1.1.1).
      const screen = el("div", { className: "wall-screen", tabIndex: -1, inert: true });
      const open = el("button", { type: "button", className: "wall-open" }, shortName(i));
      open.setAttribute("aria-label", `Open desktop of ${shortName(i)}`);
      open.addEventListener("click", (e) => {
        select(i.id, e.detail === 0);
        openDesktop(`desktop ${shortName(i)}`, i.id);
      });
      grid.append(el("div", { className: "wall-tile" }, screen, open));
      const endPromise = showDesktopLazy(screen, i.id, true);
      // Register a stopper now; the loaded view's own stop runs when it arrives, unless Hide beat it.
      let stop: (() => void) | null = null;
      let ended = false;
      const entry = () => {
        if (stop) stop();
        else if (!ended) void endPromise.then((loaded) => loaded(), (e: unknown) => console.warn("sortie-manager: desktop view stop failed", e));
      };
      wall.ends.push(entry);
      void endPromise.then(
        (loaded) => {
          stop = loaded;
        },
        (e: unknown) => {
          ended = true;
          console.warn("sortie-manager: desktop view failed to load", e);
          // The tile stays a black box with a working button and no reason: say the
          // thumbnail failed and name the way in (the button, which loads the full view).
          screen.replaceChildren(el("p", { className: "hint" }, `Desktop preview unavailable. Press “Open desktop of ${shortName(i)}” below to open it.`));
        },
      );
    }
    if (!running.length) {
      // Empty-state retry in place: Hide first (so the toggle's end-count guard
      // reads the empty wall), then press Show.
      const checkAgain = el("button", { type: "button", className: "mini" }, "Check again");
      checkAgain.addEventListener("click", () => {
        hideWall(); toggle.click();
        // The pressed button is gone: focus its replacement, or the toggle once desktops show.
        (grid.querySelector<HTMLElement>(".mini") ?? toggle).focus({ preventScroll: true });
      });
      grid.append(el("p", { className: "hint" }, checked.size ? "None of the ticked machines is running. Tick one that is, or clear the ticks, then press Check again." : "No running machine in the fleet list. Start a machine, then press Check again."), checkAgain);
    }
    else if (running.length > WALL_MAX) grid.append(el("p", { className: "hint" }, `Showing the first ${WALL_MAX} of ${running.length} running machines. Tick or filter in the fleet list to wall the others.`));
    toggle.textContent = "Hide desktops";
    toggle.disabled = false;
    toggle.removeAttribute("aria-busy");
    toggle.setAttribute("aria-expanded", "true");
    if (!running.length) wall.ends.push(() => {});
  });
  const bar = el("div", { className: "row wall-bar" }, el("h3", {}, "Desktops"), el("p", { className: "hint" }, `Live view-only screens of up to ${WALL_MAX} running machines`), toggle);
  wall.card = el("section", { className: "card wide wall-card" }, bar, grid);
  return wall.card;
}

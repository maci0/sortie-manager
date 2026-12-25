import { isUp } from "../machinestate.ts";
import { el } from "./dom.ts";
import type { Item } from "./types.ts";

/**
 * The desktops wall: live view-only previews on the start page. `app.ts` loads it with the first dashboard,
 * outside the entry chunk that every visit parses before its first paint. No stream connects until "Show desktops"
 * is pressed. The fleet comes in through these functions, so this module never imports the entry back.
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
/** Grace period before disconnecting wall previews in a hidden tab so quick tab switches avoid reconnect churn. */
const HIDDEN_GRACE_MS = 15_000;
const wall = {
  card: null as HTMLElement | null,
  ends: [] as (() => void)[],
  paused: false,
  hideTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  start: null as (() => void) | null,
};

function clearHideTimer(): void {
  if (wall.hideTimer !== undefined) clearTimeout(wall.hideTimer);
  wall.hideTimer = undefined;
}

function stopStreams(): void {
  for (const end of wall.ends.splice(0)) end();
  wall.card?.querySelector(".wall")?.replaceChildren();
}

function onWallVisibility(): void {
  if (document.hidden) {
    if (!wall.ends.length || wall.paused || wall.hideTimer !== undefined) return;
    wall.hideTimer = setTimeout(() => {
      wall.hideTimer = undefined;
      if (!document.hidden || !wall.ends.length) return;
      stopStreams();
      wall.paused = true;
    }, HIDDEN_GRACE_MS);
  } else {
    clearHideTimer();
    if (wall.paused && wall.card?.isConnected) {
      wall.paused = false;
      wall.start?.();
    }
  }
}

export function hideWall(): void {
  clearHideTimer();
  wall.paused = false;
  if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
    document.removeEventListener("visibilitychange", onWallVisibility);
  }
  stopStreams();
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
  const connectWall = () => {
    toggle.disabled = true;
    toggle.setAttribute("aria-busy", "true");
    toggle.textContent = "Connecting to live desktops…";
    // Ticked machines when any are ticked, else the fleet list as filtered and sorted.
    const running = (checked.size ? items().filter((i) => checked.has(i.id)) : visibleItems()).filter((i) => isUp(i.machine));
    for (const i of running.slice(0, WALL_MAX)) {
      // `inert` takes the focusable canvas that noVNC adds later out of the tab order and hides it from screen
      // readers. `aria-hidden` would leave it focusable (WCAG 4.1.2). The button under it is the tile's only stop,
      // and its name is the text alternative of the picture (WCAG 1.1.1).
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
          // The button still works: it loads the full view.
          screen.inert = false; // for a screen reader to find these words
          screen.replaceChildren(el("p", { className: "hint" }, "Desktop preview unavailable. Press the button below for the full desktop."));
        },
      );
    }
    if (!running.length) {
      // Hides first: the toggle shows desktops only while `wall.ends` is empty.
      const checkAgain = el("button", { type: "button", className: "mini" }, "Check again");
      checkAgain.addEventListener("click", () => {
        hideWall(); toggle.click();
        // The pressed button is gone: focus its replacement, or the toggle once desktops show.
        (grid.querySelector<HTMLElement>(".mini") ?? toggle).focus({ preventScroll: true });
      });
      grid.append(el("p", { className: "hint" }, checked.size ? "None of the ticked machines is running. Tick one that is, or clear the ticks, then press Check again." : "No running machine in the fleet list. Launch a machine, then press Check again."), checkAgain);
    }
    else if (running.length > WALL_MAX) grid.append(el("p", { className: "hint" }, `Showing the first ${WALL_MAX} of ${running.length} running machines. Tick or filter in the fleet list to show the others.`));
    toggle.textContent = "Hide desktops";
    toggle.disabled = false;
    toggle.removeAttribute("aria-busy");
    toggle.setAttribute("aria-expanded", "true");
    if (!running.length) wall.ends.push(() => {});
  };
  wall.start = connectWall;
  toggle.addEventListener("click", () => {
    if (wall.ends.length || wall.paused) return hideWall();
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onWallVisibility);
    }
    connectWall();
  });
  const bar = el("div", { className: "row wall-bar" }, el("h3", {}, "Desktops"), el("p", { className: "hint" }, `Live view-only screens of up to ${WALL_MAX} running machines`), toggle);
  wall.card = el("section", { className: "card wide wall-card" }, bar, grid);
  return wall.card;
}

/** The command palette: one field that finds the machines, what can be done on them, and the dialogs, views and switches of the page. It presses the page's own controls, so their questions, refusals and messages stay theirs. */
import { LAMP_ORDER, shortName } from "./dashboard.ts";
import { lamp, mountDialog } from "./dialog.ts";
import { byId, el, natural, remoteText, showDialogRestoringFocus, svg, valueUnit } from "./dom.ts";
import type { Item } from "./types.ts";
import { lampOf } from "./viz/model.ts";

/** One line of the palette. */
export type Command = {
  /** The heading it stands under. */
  group: string;
  label: string;
  /** Shown dim behind the label, and searched. */
  detail?: string;
  /** Searched, not shown. */
  words?: string;
  /** What Enter does, for the line at the foot. */
  about: string;
  mark: () => Element;
  /** At the end of the line: a count or a state, and in the color of measures a rate. */
  tail?: string;
  rate?: string | undefined;
  /** Set on the choice in force: the word that says so. */
  on?: string | undefined;
  /** Pressing it only gives the reason. */
  refused?: boolean;
  danger?: boolean;
  /** Text of a machine, in a language the page does not know. */
  remote?: boolean;
  run: () => void;
};

export type PaletteDeps = {
  /** The case folding of the list's filter. */
  fold: (text: string) => string;
  items: () => Item[];
  current: () => Item | undefined;
  /** "830 tok/s", undefined without a reading. */
  rate: (id: string) => string | undefined;
  /** Repository, branch, hub and profile as one line. */
  origin: (i: Item) => string;
  /** Whether the page has the action `act` for this machine. */
  offers: (i: Item, act: string) => boolean;
  /** Why the page would refuse `act` on this machine now, "" where it would not. */
  refusal: (i: Item, act: string) => string;
  open: (id: string) => void;
  act: (id: string, act: string) => void;
};

const MACHINES = 8;
const FOUND = 20;

const drawn = (d: string) => (): SVGElement => {
  const mark = svg("svg", { class: "icon", viewBox: "0 0 24 24", "aria-hidden": "true" });
  mark.append(svg("path", { d }));
  return mark;
};
const DOT = drawn("M9 6l6 6-6 6");
const FUNNEL = drawn("M4 5h16l-6 7.5V19l-4-2v-4.5z");
const STACK = drawn("M12 3 2 8l10 5 10-5z M2 12.5l10 5 10-5M2 17l10 5 10-5");
const ORDER = drawn("M7 4v16m-4-4 4 4 4-4M14 6h7M14 11h5M14 16h3");
const GAUGE = drawn("M4 17a8.5 8.5 0 1 1 16 0M12 15l4-5");

/** The actions of a machine in the order they are listed, with what Enter does. An action of the page that is not here still shows, last. */
const ACTIONS: Record<string, [icon: () => Element, about: string, words?: string]> = {
  attach: [drawn("m4 5 7 7-7 7m9 0h7"), "Opens a terminal attached to the run.", "terminal connect"],
  shell: [drawn("M3 4h18v16H3z M7 9l3 3-3 3M12.5 15H17"), "Opens a shell on the machine.", "terminal ssh console"],
  "session-shell": [drawn("M3 5h6l2 2.5h10V19H3z M7.5 11l2.5 2.5L7.5 16M12.5 16H17"), "Opens a shell in the directory of the session.", "terminal ssh console checkout"],
  desktop: [drawn("M3 4h18v12H3z M8 20h8M12 16v4"), "Shows the graphical desktop of the machine.", "vnc screen"],
  logs: [drawn("M4 6h16M4 10h16M4 14h10M4 18h13"), "Follows the log of the run.", "output tail"],
  artifacts: [drawn("M12 3l8 4.5v9L12 21l-8-4.5v-9z M4 7.5l8 4.5 8-4.5M12 12v9"), "Lists the files of the session.", "files preview download"],
  telemetry: [drawn("M2 12h5l3-9 4 18 3-9h5"), "Scrolls to the live charts.", "charts cpu memory disk network"],
  dmesg: [drawn("M7 7h10v10H7z M10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4"), "Follows the kernel log of the machine.", "dmesg"],
  pull: [drawn("M12 4v11m-5-5 5 5 5-5M4 20h16"), "Pulls the commits of the machine into your checkout.", "commits git fetch"],
  clone: [drawn("M9 9h11v11H9z M15 5.5V4H4v11h1.5"), "Opens the launch form with this machine's settings.", "copy launch again"],
  pause: [drawn("M8 5v14M16 5v14"), "Ends the turn of the agent and leaves the machine up. Asks first."],
  resume: [drawn("M7 5l11 7-11 7z"), "Starts the next turn of the agent.", "continue"],
  "git-login": [drawn("M14 10a4 4 0 1 0-4 4l1.5-1.5H14V10z M13 13l7 7v-3h-2v-2h-2"), "Starts a short agent turn and ends it, if GitHub refuses the machine's login. A new login lasts about an hour. Asks first.", "git token fetch push"],
  recover: [drawn("M4 4v5h5M4.5 9a8.5 8.5 0 1 1-1 4.5"), "Tries to bring the session back.", "restore"],
  rename: [drawn("M4 20l1-4L16 5l3 3L8 19z M14 7l3 3"), "Asks for a new name."],
  check: [drawn("M4 12.5l5 5L20 6.5"), "Looks for newer versions of gauntlet and microagent.", "version"],
  update: [drawn("M12 20V8m-5 5 5-5 5 5M4 4h16"), "Installs the latest gauntlet and microagent. Asks first.", "upgrade version"],
  release: [drawn("M12 3v8M7 5.8a8 8 0 1 0 10 0"), "Stops the run and deletes the deploy key. Asks first.", "stop delete remove kill rm"],
};

/** Controls of the page by id: label, what Enter does, further words. One that is hidden or absent is not listed. */
const PLACES: [id: string, label: string, about: string, words?: string][] = [
  ["open-launch", "Launch machine", "Opens the launch form.", "new run start create"],
  ["overview", "Fleet summary", "Shows the whole fleet and closes the open machine.", "home start page overview dashboard back"],
  ["open-resources", "Resources", "Compares the load of the listed machines.", "cpu processor memory disk network usage"],
  ["open-provisioning", "Provisioning queue", "Lists the launches that wait, run or have failed.", "launches copies jobs"],
  ["open-profiles", "Profiles", "Edits the scripts a launch can run.", "scripts custom"],
  ["open-nomad", "Nomad", "Submits and stops the jobs of the catalog.", "jobs allocations"],
  ["open-doctor", "Preflight", "Checks whether a launch from a checkout can start.", "doctor check recover"],
  ["open-history", "History", "Charts the recorded metrics of the last hours and days.", "metrics past charts"],
];

/** How well `token` fits `text`: 0 begins it, 1 begins a word in it, 2 is inside a word, Infinity is not there. */
function fit(text: string, token: string): number {
  let best = Infinity;
  for (let at = text.indexOf(token); at >= 0 && best > 1; at = text.indexOf(token, at + 1)) {
    best = Math.min(best, at === 0 ? 0 : /[\p{L}\p{N}]/u.test(text[at - 1] ?? "") ? 2 : 1);
  }
  return best;
}

/** The sum over all tokens of the best place each is found in, 0 at best: the start of a word in the label, in the detail, in the unseen words, then the inside of a word that shows. Infinity when a token is nowhere. An unseen word counts from its start and from three letters on, as a line without a mark would puzzle. */
export function rank({ label, detail = "", words = "" }: Pick<Command, "label" | "detail" | "words">, tokens: string[], fold: PaletteDeps["fold"]): number {
  const [l, d, w] = [fold(label), fold(detail), fold(words)];
  // The whole label typed out stands before a longer label that begins with it.
  const whole = l === tokens.join(" ") ? -1 : 0;
  return whole + tokens.reduce((sum, t) => sum + Math.min(fit(l, t), fit(d, t) + 0.5, t.length > 2 && fit(w, t) < 2 ? 1.6 : Infinity), 0);
}

/** `text` with the parts that `tokens` match marked. Text whose folded form has another length stays unmarked, as places in it would be off. */
export function marked(text: string, tokens: string[], fold: PaletteDeps["fold"]): (Node | string)[] {
  const folded = fold(text);
  if (folded.length !== text.length) return [text];
  const hit = new Uint8Array(text.length);
  for (const t of tokens) for (let at = t ? folded.indexOf(t) : -1; at >= 0; at = folded.indexOf(t, at + 1)) hit.fill(1, at, at + t.length);
  const parts: (Node | string)[] = [];
  for (let from = 0, to = 0; from < text.length; from = to) {
    while (to < text.length && hit[to] === hit[from]) to++;
    const part = text.slice(from, to);
    parts.push(hit[from] ? el("mark", {}, part) : part);
  }
  return parts;
}

const inUse = (yes: boolean): string | undefined => (yes ? "in use" : undefined);
const press = (id: string) => () => { byId(id).click(); };
const pressed = (id: string): boolean => byId(id).getAttribute("aria-pressed") === "true";
/** Copies the icon of a control, so that both look the same. */
const iconOf = (id: string) => (): Element => (document.querySelector(`#${id} .icon`)?.cloneNode(true) as Element | undefined) ?? DOT();
const shown = (id: string): HTMLElement | null => {
  const found = document.getElementById(id);
  return found && !found.hidden && !(found as HTMLButtonElement).disabled ? found : null;
};

/** Places and switches of the page. */
function pageCommands(open: Item | undefined): Command[] {
  const list: Command[] = [];
  const add = (group: string, label: string, about: string, mark: () => Element, run: () => void, rest: Partial<Command> = {}) => { list.push({ group, label, about, mark, run, ...rest }); };
  for (const [id, label, about, words = ""] of PLACES) {
    if (shown(id)) add("Go to", label, about, iconOf(id), press(id), { words, on: inUse(id === "overview" && !open) });
  }
  const unfold = (id: string) => () => {
    const card = byId<HTMLDetailsElement>(id);
    card.open = true;
    card.scrollIntoView({ block: "start" });
    card.querySelector("summary")?.focus({ preventScroll: true });
  };
  if (open && shown("job-timeline")) add("Go to", "Job timeline", "Lists what happened to this machine.", drawn("M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0"), unfold("job-timeline"), { words: "events" });
  if (shown("log-search")) add("Go to", "Manager logs", "Searches the recent log of this manager.", drawn("M4 6h16M4 10h9M4 14h6M19.5 15.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0M18.5 18l3 3"), unfold("log-search"), { words: "errors warnings" });

  if (shown("clear-filters") && !byId("fleet-scope").hidden) add("Page", "Clear filters", "Lists the whole fleet again.", FUNNEL, press("clear-filters"), { words: "reset all" });
  if (shown("refresh-fleet")) add("Page", "Refresh fleet", "Reads the fleet and its figures now.", iconOf("refresh-fleet"), press("refresh-fleet"), { words: "reload" });
  if (shown("theme-toggle")) add("Page", "Windows 2000 theme", pressed("theme-toggle") ? "Returns to the dark theme." : "Dresses the page as Windows 2000.", iconOf("theme-toggle"), press("theme-toggle"), { on: inUse(pressed("theme-toggle")), words: "win2k dark appearance classic" });
  for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="render"]')) {
    const full = radio.value === "auto";
    add("Page", full ? "Full graphics" : "Plain graphics", full ? "Draws the map and charts with the graphics card." : "Draws the map and charts without the graphics card.", GAUGE, () => { radio.click(); }, { on: inUse(radio.checked), words: "renderer gpu webgpu canvas potato" });
  }
  for (const toggle of document.querySelectorAll<HTMLButtonElement>('.bar [aria-label="Layout"] [aria-expanded]')) {
    const label = toggle.getAttribute("aria-label") ?? "";
    add("Page", label, "Gives its room to the rest of the page, or takes it.", () => (toggle.querySelector(".icon")?.cloneNode(true) as Element | undefined) ?? DOT(), () => { toggle.click(); }, { words: "layout sidebar list map" });
  }
  const dock = shown("dock-toggle");
  if (dock) add("Page", dock.textContent.trim(), "Opens or folds the panel of the terminals.", drawn("M3 4h18v16H3z M3 14h18"), press("dock-toggle"), { words: "dock tabs" });
  const notify = document.getElementById("activity-notify") as HTMLInputElement | null;
  if (notify) add("Page", "Notify when a run ends", "Sends a browser notification when a run ends.", drawn("M6 16V11a6 6 0 1 1 12 0v5l2 2H4zM10 21h4"), () => { notify.click(); }, { on: notify.checked ? "on" : undefined, words: "bell alerts" });
  if (shown("prune")) add("Page", "Prune old sessions", "Forgets archived and cancelled sessions. Asks first.", drawn("M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13"), press("prune"), { words: "clean up delete" });
  return list;
}

/** What the list and the map show and how. There are many, so they come only when searched for. */
function viewCommands(): Command[] {
  const list: Command[] = [];
  for (const chip of document.querySelectorAll<HTMLButtonElement>("#state-chips button")) {
    const on = chip.getAttribute("aria-pressed") === "true";
    const count = chip.querySelector(".n")?.textContent ?? "";
    const state = chip.textContent.trim().slice(count.length).trim();
    list.push({ group: "Machine list", label: `Only ${state}`, about: on ? "Lists all states again." : `Lists only the machines that are ${state}.`, mark: () => lamp(chip.dataset.lamp ?? ""), tail: count, on: inUse(on), words: "filter state show machines", run: () => { chip.click(); } });
  }
  const choices = (id: string, group: string, mark: () => Element, name: (text: string, value: string) => string, about: string, words: string) => {
    const select = byId<HTMLSelectElement>(id);
    for (const { value, text } of select.options) {
      list.push({
        group, label: name(text, value), about, mark, words, on: inUse(select.value === value),
        run: () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); },
      });
    }
  };
  choices("fleet-view", "Machine list", FUNNEL, (text) => (text === "All profiles" ? text : `Profile ${text}`), "Lists the machines of this profile and shows its board.", "filter workload view show");
  choices("fleet-group", "Machine list", STACK, (text) => (text === "No groups" ? text : `Group ${text.toLowerCase()}`), "Sets the headings of the machine list.", "group");
  choices("fleet-sort", "Machine list", ORDER, (text) => `Sort ${text.toLowerCase()}`, "Sets the order of the machine list.", "sort order");
  // The page renames its automatic option after the view that is chosen.
  choices("map-view", "Map", iconOf("map-title"), (text, value) => `Map: ${value === "auto" ? "automatic" : text.toLowerCase()}`, "Sets what the stations of the map stand for.", "topology view");
  return list;
}

/** What stands under one heading, and how many more there are than it lists. */
export type Section = { heading: string; commands: Command[]; more: number };

/** The commands for `query`, best group first. An empty query gives a start: the open machine's actions, some machines, and the places and switches of the page. */
export function find(query: string, deps: PaletteDeps): Section[] {
  const tokens = deps.fold(query).split(/\s+/).filter(Boolean);
  const open = deps.current();
  const worst = (i: Item) => LAMP_ORDER.indexOf(lampOf(i.machine));
  const fleet = [...deps.items()].sort((a, b) => worst(a) - worst(b) || natural(shortName(a), shortName(b)) || natural(a.id, b.id));
  const traits = (i: Item): string => [i.id, i.machine, lampOf(i.machine), i.host, ...(i.labels ?? [])].filter(Boolean).join(" ");

  const machine = (i: Item): Command => ({
    group: "Machines", label: shortName(i), detail: deps.origin(i), words: traits(i), about: `Opens ${shortName(i)} (${i.id}).`,
    mark: () => lamp(lampOf(i.machine)), tail: i.machine, rate: lampOf(i.machine) === "running" ? deps.rate(i.id) : undefined, on: i.id === open?.id ? "open" : undefined, remote: true,
    run: () => { deps.open(i.id); },
  });
  const order = Object.keys(ACTIONS);
  const place = (act: string) => (order.indexOf(act) + 1 || order.length);
  const buttons = [...document.querySelectorAll<HTMLButtonElement>("[data-act], #jump-telemetry")]
    .map((b) => ({ act: b.dataset.act ?? "telemetry", label: b.textContent.trim() }))
    .sort((a, b) => place(a.act) - place(b.act));
  const actions = (i: Item, group: string, detail = ""): Command[] => buttons.filter(({ act }) => deps.offers(i, act)).map(({ act, label }) => {
    const [mark, about, words = ""] = ACTIONS[act] ?? [DOT, ""];
    const refusal = deps.refusal(i, act);
    return {
      group, label, detail, words: `${words} ${shortName(i)} ${deps.origin(i)} ${traits(i)}`, mark, about: refusal || about, refused: Boolean(refusal), danger: act === "release",
      run: () => { deps.act(i.id, act); },
    };
  });
  const near = (i: Item) => actions(i, `On ${shortName(i)}`);

  const all: Command[] = [];
  let elsewhere = "";
  if (tokens.length) {
    const meant = fleet.filter((i) => tokens.every((t) => [shortName(i), deps.origin(i), traits(i)].some((text) => fit(deps.fold(text), t) < 2)));
    // The only machine meant, or else the open one, has its actions under its own name.
    const lone = meant.length === 1 ? meant[0] : open;
    elsewhere = lone ? "On other machines" : "On a machine";
    // Elsewhere an action is found by its own name, with or without the machine's behind it: "logs led".
    const named = (label: string) => tokens.some((t) => fit(deps.fold(label), t) < 2);
    all.push(...fleet.map(machine), ...(lone ? near(lone) : []), ...pageCommands(open),
      ...fleet.filter((i) => i.id !== lone?.id).flatMap((i) => actions(i, elsewhere, shortName(i)).filter((c) => named(c.label))), ...viewCommands());
  } else {
    const others = fleet.filter((i) => i.id !== open?.id);
    all.push(...(open ? near(open) : []), ...others.map(machine), ...pageCommands(open));
  }

  const groups = new Map<string, { c: Command; score: number }[]>();
  for (const c of all) {
    const score = rank(c, tokens, deps.fold);
    if (score === Infinity) continue;
    const group = groups.get(c.group);
    if (group) group.push({ c, score });
    else groups.set(c.group, [{ c, score }]);
  }
  // Both sorts are stable: what fits equally well stays in the order above.
  return [...groups].map(([heading, hits]) => ({ heading, hits: hits.sort((a, b) => a.score - b.score) }))
    .sort((a, b) => (a.hits[0]?.score ?? 0) - (b.hits[0]?.score ?? 0))
    .map(({ heading, hits }) => {
      const most = heading === "Machines" && tokens.length ? FOUND : heading === "Machines" || heading === elsewhere ? MACHINES : hits.length;
      return { heading, commands: hits.slice(0, most).map(({ c }) => c), more: Math.max(0, hits.length - most) };
    });
}

const MARKUP = `<dialog id="palette" aria-labelledby="palette-title">
  <div class="dialog-head">
    <h2 id="palette-title">Commands</h2>
    <button type="button" class="shut" id="palette-close">Close</button>
  </div>
  <div class="palette-field">
    <input id="palette-query" type="text" role="combobox" aria-expanded="true" aria-controls="palette-list" aria-autocomplete="list" aria-label="Find a machine, action or view" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go" placeholder="Machine, action or view…" data-autofocus>
  </div>
  <div class="dialog-body" id="palette-list" role="listbox" aria-label="Commands" tabindex="-1"></div>
  <p class="visually-hidden" id="palette-count" role="status"></p>
  <div class="dialog-foot">
    <p class="hint" id="palette-about"></p>
    <p class="keys" aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> choose <kbd>Enter</kbd> run <kbd>Esc</kbd> close</p>
  </div>
</dialog>`;

/** Adds the palette to the page and returns what opens it. */
export function mountPalette(deps: PaletteDeps): (opener: HTMLElement) => void {
  const dialog = mountDialog("palette", MARKUP);
  const input = byId<HTMLInputElement>("palette-query");
  const list = byId("palette-list");
  const about = byId("palette-about");
  const count = byId("palette-count");
  let rows: { row: HTMLElement; command: Command }[] = [];
  let at = 0;

  function choose(next: number, scroll = true) {
    rows[at]?.row.setAttribute("aria-selected", "false");
    at = next;
    const chosen = rows[at];
    about.textContent = chosen?.command.about ?? "";
    if (!chosen) { input.removeAttribute("aria-activedescendant"); return; }
    chosen.row.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", chosen.row.id);
    // The first row brings its heading into view.
    if (scroll) { if (at) chosen.row.scrollIntoView({ block: "nearest" }); else list.scrollTop = 0; }
  }

  function run(command: Command | undefined) {
    if (!command) return;
    // First, so that the focus is back in the page when the action moves it, or opens a dialog of its own.
    dialog.close();
    command.run();
  }

  function draw() {
    const tokens = deps.fold(input.value).split(/\s+/).filter(Boolean);
    rows = [];
    const sections = find(input.value, deps);
    list.replaceChildren(...sections.map(({ heading, commands, more }, g) => {
      const title = el("h3", { id: `palette-group-${g}` }, heading);
      title.setAttribute("role", "presentation");
      const group = el("div", { "aria-labelledby": title.id }, title);
      group.setAttribute("role", "group");
      for (const command of commands) {
        const label = el("span", { className: "label" }, ...marked(command.label, tokens, deps.fold));
        const row = el("div", { id: `palette-row-${rows.length}`, className: `choice${command.refused ? " refused" : ""}${command.danger ? " danger" : ""}`, "aria-selected": "false", "aria-describedby": about.id }, command.mark(), label);
        row.setAttribute("role", "option");
        if (command.refused) row.setAttribute("aria-disabled", "true");
        if (command.remote) remoteText(label);
        if (command.detail) row.append(remoteText(el("span", { className: "detail" }, ...marked(command.detail, tokens, deps.fold))));
        const tail = command.rate ?? command.tail;
        if (tail) row.append(el("span", { className: command.rate ? "tail rate" : "tail" }, ...(command.rate ? valueUnit(tail) : [tail])));
        if (command.on) row.append(el("span", { className: "in-use" }, command.on));
        const n = rows.length;
        row.addEventListener("pointermove", () => { if (n !== at) choose(n, false); });
        row.addEventListener("click", () => { run(command); });
        rows.push({ row, command });
        group.append(row);
      }
      if (more) group.append(el("p", { className: "hint more" }, `${more} more. Type part of a name to find them.`));
      return group;
    }));
    if (!rows.length) list.append(el("p", { className: "hint none" }, "Nothing matches. Try a machine, a state, or a word such as logs or sort."));
    count.textContent = rows.length === 1 ? "1 result" : `${rows.length || "No"} results`;
    choose(0);
  }

  input.addEventListener("input", draw);
  // A press on a row must not take the focus from the field.
  list.addEventListener("pointerdown", (e) => { if (e.pointerType === "mouse") e.preventDefault(); });
  input.addEventListener("keydown", (e) => {
    if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 8, PageUp: -8 }[e.key];
    if (step && rows.length) {
      e.preventDefault();
      // One step goes round at the ends, a page stops there.
      choose(Math.abs(step) === 1 ? (at + step + rows.length) % rows.length : Math.min(rows.length - 1, Math.max(0, at + step)));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (!e.repeat) run(rows[at]?.command);
    }
  });
  byId("palette-close").addEventListener("click", () => { dialog.close(); });
  // A press beside the card closes it; text dragged out of the field does not.
  let beside = false;
  dialog.addEventListener("pointerdown", (e) => { beside = e.target === dialog; });
  dialog.addEventListener("click", (e) => { if (beside && e.target === dialog) dialog.close(); });

  return (opener) => {
    input.value = "";
    // Opened by the keys, it gives the focus back to where it was.
    const active = document.activeElement;
    showDialogRestoringFocus(dialog, active instanceof HTMLElement && active !== document.body ? active : opener);
    draw();
  };
}

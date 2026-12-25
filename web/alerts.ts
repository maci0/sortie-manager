import { defined } from "../defined.ts";
import { DISK_FULL_PCT, MEMORY_PRESSURE_PCT } from "../pct.ts";
/** Fleet change events: what moved between two `sortie ls` polls, the activity strip, toasts and notifications. */
import { byId, el } from "./dom.ts";
import { dateOf, when } from "./time.ts";
import { lampOf } from "./viz/model.ts";
import { REAL_BROWSER_TIMERS, type BrowserTimers } from "./timers.ts";

export type FleetEntry = { id: string; name: string; machine: string };
type FleetEvent =
  | { kind: "changed"; id: string; name: string; from: string; to: string }
  | { kind: "appeared"; id: string; name: string; to: string }
  | { kind: "disappeared"; id: string; name: string; from: string };

const LOG_MAX = 200;
// 20s: time to read and tab to dismiss; focus/hover pauses it (WCAG 2.2.1).
// Under reduced motion the toast stays until dismissed: motion-sensitive users
// are the ones most likely to need the extra reading time (WCAG 2.2.1, 2.3.3).
const TOAST_MS = 20_000;
const toastHold = (): number => (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches ? Number.POSITIVE_INFINITY : TOAST_MS);
const TOASTS_MAX = 3;
const NOTIFY_KEY = "sortie-manager.notify";
const TITLE = "sortie manager";

/** Changes of lamp from `prev` to `cur`, in the words of `sortie ls`. The first poll (`prev` null) emits nothing.
 * Ids compare NFC-folded: one machine re-spelled NFD/NFC between polls is a change, not gone+appeared. */
export function diffFleet(prev: FleetEntry[] | null, cur: FleetEntry[]): FleetEvent[] {
  if (!prev) return [];
  const before = new Map(prev.map((m) => [m.id.normalize("NFC"), m]));
  const events: FleetEvent[] = [];
  for (const m of cur) {
    const key = m.id.normalize("NFC");
    const was = before.get(key);
    if (!was) events.push({ kind: "appeared", id: m.id, name: m.name, to: m.machine });
    else if (lampOf(was.machine) !== lampOf(m.machine)) events.push({ kind: "changed", id: m.id, name: m.name, from: was.machine, to: m.machine });
    before.delete(key);
  }
  for (const m of before.values()) events.push({ kind: "disappeared", id: m.id, name: m.name, from: m.machine });
  return events;
}

/** A machine that went to failed, or stopped running without failing. */
export const needsAttention = (e: FleetEvent): boolean => e.kind === "changed" && (lampOf(e.to) === "failed" || (lampOf(e.from) === "running" && lampOf(e.to) === "caution"));

export function describe(e: FleetEvent): string {
  if (e.kind === "appeared") return `appeared, ${e.to}`;
  if (e.kind === "disappeared") return `gone, was ${e.from}`;
  return `${e.from} to ${e.to}`;
}

type Toast = { text: string; severity: "failed" | "caution"; id?: string };
/** Attention lines in the state the text names, each with its machine while there are few enough to say one by one. */
export function toastLines(events: FleetEvent[]): Toast[] {
  const hits = events.filter((e) => e.kind === "changed" && needsAttention(e)) as Extract<FleetEvent, { kind: "changed" }>[];
  if (hits.length <= TOASTS_MAX) return hits.map((e) => ({ text: `${e.name}: ${e.to}, was ${e.from}`, severity: lampOf(e.to) === "failed" ? "failed" : "caution", id: e.id }));
  const failed = hits.filter((e) => lampOf(e.to) === "failed").length;
  return [{ text: `${hits.length} machines need attention, ${failed} failed`, severity: failed ? "failed" : "caution" }];
}

type Logged = { at: Date | null; event: FleetEvent };

const MAX_CARRIED_DISKS = 32;
export type Health = { fs: { mount: string; sizeKiB: number; usedKiB: number }[]; psiMemory: number | null; oomKills: number | null };

/**
 * What is wrong in one telemetry sample, by a key that stays the same while the condition lasts.
 * A key in `carry` stays, with an empty text, while its signal has no reading (`null`, or a disk that is not listed,
 * as when `df` had to leave some out): dropping it would announce the same condition again with a later sample.
 */
export function troubles(m: Health, prevOomKills: number | null, carry?: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  const listed = new Set(m.fs.map((f) => `disk:${f.mount.normalize("NFC")}`));
  for (const key of carry ?? []) if (key.startsWith("disk:") && !listed.has(key) && out.size < MAX_CARRIED_DISKS) out.set(key, "");
  for (const f of m.fs) {
    if (!Number.isFinite(f.sizeKiB) || !Number.isFinite(f.usedKiB)) continue;
    // Ratio first: `100 * usedKiB` overflows to Infinity near 1e308 (malformed df counters), which the guard below drops, silencing a full disk.
    // The ratio itself can still overflow x100 past a ratio of ~1e306, so fullness is decided on the ratio and the
    // displayed percent saturates at MAX_SAFE_INTEGER there instead of reading "Infinity% full" or vanishing.
    // Key folds NFC (one trouble per mount); the message keeps the mount as reported.
    const ratio = f.sizeKiB > 0 ? f.usedKiB / f.sizeKiB : 0;
    const pct = ratio * 100;
    if (ratio >= DISK_FULL_PCT / 100) out.set(`disk:${f.mount.normalize("NFC")}`, `${f.mount} is ${Number.isFinite(pct) ? Math.floor(pct) : Number.MAX_SAFE_INTEGER}% full`);
  }
  if (m.psiMemory !== null && Number.isFinite(m.psiMemory) && m.psiMemory >= MEMORY_PRESSURE_PCT) out.set("psi", `memory pressure ${m.psiMemory}%`);
  else if (m.psiMemory === null && carry?.has("psi")) out.set("psi", "");
  if (m.oomKills !== null && prevOomKills !== null && Number.isFinite(m.oomKills) && Number.isFinite(prevOomKills) && m.oomKills > prevOomKills) out.set(`oom:${m.oomKills}`, `the kernel killed a process for memory, ${m.oomKills} since boot`);
  return out;
}

/** Toast-dismiss timer seam, mirroring `CollectTimers` in `src/timers.ts` (web never imports src/): production real timers; a seeded harness passes its simulated queue so one seed replays toast expiry instead of waiting real 20 s. */
type ToastTimers = BrowserTimers;
const REAL_TOAST_TIMERS: ToastTimers = REAL_BROWSER_TIMERS;

/** Owns #activity and #toasts; `select` is called with an id still in the fleet. */
export class Activity {
  private readonly select: (id: string) => void;
  private readonly atMs: () => number;
  private readonly timers: ToastTimers;
  private prev: FleetEntry[] | null = null;
  private log: Logged[] = [];
  private unseen = 0;
  private readonly toggle = byId<HTMLButtonElement>("activity-toggle");
  private readonly list = byId<HTMLOListElement>("activity-list");
  private readonly notify = byId<HTMLInputElement>("activity-notify");
  private readonly toastTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
  /** Starts the clock of each toast on screen; a shown page calls them all. */
  private readonly toastStarts = new Map<HTMLElement, () => void>();

  constructor(
    select: (id: string) => void,
    /** Epoch-ms source for event stamps: the server-anchored clock (`ServerClock` in app.ts) when given, else the wall clock. A skewed/stepped browser clock must not stamp a fleet event hours away from the instants `since` ages (see web/time.ts), in particular across a DST fall-back repeat. */
    atMs: () => number = () => Date.now(),
    /** Toast timer queue; production real timers, a seeded harness its simulated queue (see `ToastTimers`). */
    timers: ToastTimers = REAL_TOAST_TIMERS,
  ) {
    this.select = select;
    this.atMs = atMs;
    this.timers = timers;
    this.toggle.addEventListener("click", () => {
      const open = this.toggle.getAttribute("aria-expanded") !== "true";
      this.toggle.setAttribute("aria-expanded", String(open));
      this.list.hidden = !open;
      if (open) this.unseen = 0;
      this.renderHead();
    });
    const supported = "Notification" in window;
    this.notify.disabled = !supported;
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(NOTIFY_KEY);
    } catch (e) {
      console.warn("sortie-manager: cannot read the notification preference", e);
    }
    this.notify.checked = supported && stored === "on" && Notification.permission === "granted";
    this.notify.addEventListener("change", () => void this.setNotify(this.notify.checked));
    document.addEventListener("visibilitychange", () => { for (const start of this.toastStarts.values()) start(); });
    this.renderHead();
  }

  update(fleet: FleetEntry[]): void {
    const events = diffFleet(this.prev, fleet);
    this.prev = fleet;
    const failed = fleet.filter((m) => lampOf(m.machine) === "failed").length;
    document.title = failed ? `(${failed} failed) ${TITLE}` : TITLE;
    if (!events.length) return;
    const at = dateOf(this.atMs());
    this.log = [...events.map((event) => ({ at, event })), ...this.log].slice(0, LOG_MAX);
    if (this.list.hidden) this.unseen += events.length;
    this.renderHead();
    const buttons = () => [...this.list.querySelectorAll("button")];
    const focused = buttons().indexOf(document.activeElement as HTMLButtonElement);
    this.renderList(new Set(fleet.map((m) => m.id.normalize("NFC"))));
    if (focused >= 0) buttons()[focused + events.length]?.focus({ preventScroll: true }); // the same entry, further down
    const lines = toastLines(events);
    for (const line of lines) this.toast(line.text, line.severity, line.id);
    if (lines.length) this.notification(lines.map((l) => l.text).join("\n"));
  }

  /** Tells the system too, where the operator has asked for it. */
  notification(body: string): void {
    if (!this.notify.checked || Notification.permission !== "granted") return;
    try {
      new Notification(TITLE, { body });
    } catch (e) {
      console.warn("sortie-manager: notification failed", e);
    }
  }

  private async setNotify(on: boolean) {
    let granted = false;
    try {
      granted = on && (Notification.permission === "granted" || (await Notification.requestPermission()) === "granted");
    } catch (e) {
      console.warn("sortie-manager: notification permission request failed", e);
    }
    this.notify.checked = granted;
    if (on && !granted) this.toast("The browser does not allow notifications from this page.", "caution");
    try {
      localStorage.setItem(NOTIFY_KEY, granted ? "on" : "off");
    } catch (e) {
      console.warn("sortie-manager: cannot save the notification preference", e);
    }
  }

  private renderHead() {
    const newest = this.log[0];
    const head = defined(this.toggle.querySelector<HTMLElement>(".activity-newest"));
    const count = defined(this.toggle.querySelector<HTMLElement>(".activity-unseen"));
    head.replaceChildren(...(newest ? entry(newest, this.atMs()) : ["No changes yet"]));
    // The head line is one clipped span (.activity-newest): its full text rides
    // the head itself, like the activity-name span in entry() and every other
    // clipped fleet/dashboard label now carrying a tooltip.
    head.title = newest ? `${newest.event.name}: ${describe(newest.event)}` : "";
    count.textContent = `${this.unseen} new`;
    count.hidden = this.unseen === 0;
  }

  private renderList(present: Set<string>) {
    this.list.replaceChildren(
      ...this.log.map((l) => {
        const b = document.createElement("button");
        b.type = "button";
        b.append(...entry(l, this.atMs()));
        b.disabled = !present.has(l.event.id.normalize("NFC"));
        if (b.disabled) b.setAttribute("aria-label", `${l.event.name}: ${describe(l.event)}, no longer in the fleet`);
        b.addEventListener("click", () => this.select(l.event.id));
        const li = document.createElement("li");
        li.append(b);
        return li;
      }),
    );
  }

  private clearToastTimer(el: HTMLElement) {
    const timer = this.toastTimers.get(el);
    if (timer !== undefined) { this.timers.clearTimeout(timer); this.toastTimers.delete(el); }
  }

  private removeToast(t: HTMLElement) {
    this.clearToastTimer(t);
    this.toastStarts.delete(t);
    t.remove();
  }

  /** `text` starts with what it is about, up to a colon. `offer` is the machine its button opens, or a button of its own: a later toast with the same `key` takes the place of this one. */
  toast(text: string, severity: "failed" | "caution" | "plain" = "plain", offer?: string | { key: string; label: string; run: () => void }): void {
    const box = byId("toasts");
    const dismissOf = (e: Element | null) => e?.querySelector<HTMLElement>(".shut");
    // Said again, it takes the place of the one still on screen, unless the keyboard is in that one.
    const own = typeof offer === "string" ? { key: `${offer} ${text}`, label: "Open", run: () => { this.select(offer); } } : offer;
    const said = own?.key ?? text;
    const twin = [...box.children].find((e) => (e as HTMLElement).dataset.said === said);
    if (twin?.contains(document.activeElement)) return;
    if (twin) this.removeToast(twin as HTMLElement);
    while (box.children.length >= TOASTS_MAX) {
      const gone = defined(box.firstElementChild);
      if (gone.contains(document.activeElement)) dismissOf(gone.nextElementSibling)?.focus();
      this.removeToast(gone as HTMLElement);
    }
    const [, about, rest] = /^(.+?)(: .+)$/s.exec(text) ?? [];
    const dismiss = el("button", { type: "button", className: "shut", "aria-label": "Dismiss notification" }, "Dismiss");
    const t = el("div", { className: `toast ${severity}` },
      ...(severity === "plain" ? [] : [el("span", { className: `lamp ${severity}`, "aria-hidden": "true" })]),
      el("p", {}, ...(about && rest ? [el("strong", {}, about), rest] : [text])),
      ...(own ? [el("button", { type: "button", onclick: () => { this.removeToast(t); own.run(); } }, own.label)] : []),
      dismiss);
    t.dataset.said = said;
    box.append(t);
    // The clock runs while the page is seen and the toast is neither hovered nor focused.
    // Under reduced motion it never starts (`setTimeout(Infinity)` would fire at once).
    let hovered = false;
    let focused = false;
    const start = () => {
      this.clearToastTimer(t);
      const hold = toastHold();
      if (document.hidden || hovered || focused || !Number.isFinite(hold)) return;
      this.toastTimers.set(t, this.timers.setTimeout(() => this.removeToast(t), hold));
    };
    let from: HTMLElement | null = null; // where the keyboard came from, to go back there
    dismiss.addEventListener("click", () => {
      const next = dismissOf(t.nextElementSibling ?? t.previousElementSibling) ?? from;
      const held = document.activeElement === dismiss;
      this.removeToast(t);
      if (held) next?.focus({ preventScroll: true });
    });
    t.addEventListener("mouseenter", () => { hovered = true; start(); });
    t.addEventListener("mouseleave", () => { hovered = false; start(); });
    t.addEventListener("focusin", (e) => {
      const last = e.relatedTarget as HTMLElement | null;
      if (last && !box.contains(last)) from = last;
      focused = true;
      start();
    });
    t.addEventListener("focusout", () => { focused = false; start(); });
    this.toastStarts.set(t, start);
    start();
  }
}

/** The lamp of the new state (stopped when gone), name, change and time, which is clipped first; all text via textContent. An unnameable clock reading (`at` null) shows no time instead of throwing on `toISOString()` mid-render. */
function entry({ at, event }: Logged, now: number): Node[] {
  const time = document.createElement("time");
  if (at !== null) {
    time.dateTime = at.toISOString();
    time.textContent = when(at.getTime(), now);
  }
  const lamp = document.createElement("span");
  lamp.className = `lamp ${event.kind === "disappeared" ? "idle" : lampOf(event.to)}`;
  lamp.setAttribute("aria-hidden", "true");
  const name = document.createElement("span");
  name.className = "activity-name";
  name.textContent = event.name;
  name.title = event.name;
  const what = document.createElement("span");
  what.className = "activity-what";
  what.textContent = describe(event);
  return [lamp, name, what, time];
}

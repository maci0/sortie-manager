import { DISK_FULL_PCT, pctOf } from "../pct.ts";

/** Compares two texts for a list: numbers by value, case and accents ignored. */
export const natural: (a: string, b: string) => number = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;

/** `text` without one final period, for error text whose caller adds its own; an ellipsis stays. */
export const dropPeriod = (text: string): string => text.replace(/(?<!\.)\.$/, "");

/** `e` as a displayable message without trusting its shape: Error message, else String(e). No final period: callers add their own. A failed `import()` gives only the browser's words and a URL; an updated server no longer has the chunks of a page loaded before. */
export const errMessage = (e: unknown): string => {
  const text = e instanceof Error ? e.message : String(e);
  return /imported module|module script/.test(text) ? "this part of the page did not load; if sortie-manager was updated, reload the page" : dropPeriod(text);
};

/** `text` with no-break spaces inside each comma-separated item, so it wraps only after a comma. */
export const keepItems = (text: string): string => text.replace(/(?<!,) /g, "\u00a0");

/** The class that dims `text` when it is a missing reading. */
export const missing = (text: string): string => text === "n/a" ? "missing" : "";

/** A numeric table cell. */
export const num = (text: string): HTMLElement => el("td", { className: `num ${missing(text)}` }, text);

/** A fact value. */
export const dd = (text: string): HTMLElement => el("dd", { className: missing(text) }, text);

/** Fills the body of table `id` with `rows`, or one dim n/a cell across every header column. */
export function fillRows(id: string, rows: HTMLElement[]): void {
  const table = byId(id);
  table.querySelector("tbody")?.replaceChildren(...(rows.length ? rows : [el("tr", {}, el("td", { className: "hint", colSpan: table.querySelectorAll("th").length }, "n/a"))]));
}

/** Whether the lines are the process columns of `processCard` (`src/probes.ts`). */
export const isProcessList = (lines: string[]): boolean => /^ *PID +AGE +COMMAND$/.test(lines[0] ?? "");

/** The element `id`, as `T`: the cast is not checked. Throws when there is none, as each caller names an id of the page or of markup it has just added. */
export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`missing #${id}`);
  return found as T;
}

type ElProps<K extends keyof HTMLElementTagNameMap> = Partial<HTMLElementTagNameMap[K]> & Record<`aria-${string}`, string>;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props?: ElProps<K>, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e: HTMLElementTagNameMap[K] = document.createElement(tag);
  if (props) {
    for (const k in props) {
      if (!Object.hasOwn(props, k)) continue;
      const v = props[k as keyof ElProps<K>];
      if (v === undefined) continue;
      if (k.startsWith("aria-")) e.setAttribute(k, String(v));
      else (e as unknown as Record<string, unknown>)[k] = v;
    }
  }
  if (kids.length) e.append(...kids);
  return e;
}

/** A plain proportion bar; `tone` is a `.bar-meter` modifier class. */
export function share(fraction: number, tone = ""): HTMLElement {
  const m = el("span", { className: `bar-meter ${tone}`, "aria-hidden": "true" });
  const fill = el("span");
  const f = pctOf(fraction, 1) ?? 0;
  fill.style.width = `${f.toFixed(1)}%`;
  m.append(fill);
  return m;
}

/** How full a filesystem is: red where the alerts call it full. A busy processor and memory in use are no trouble, so they take `share`. The figure beside it carries the value. `kind` adds a class. */
export function meter(fraction: number, kind = ""): HTMLElement {
  return share(fraction, kind + (Number.isFinite(fraction) && fraction >= DISK_FULL_PCT / 100 ? "failed" : ""));
}

/** A reading as its bold number and quiet unit ("18 GiB", "74%"). Anything else ("2h 0m", "n/a") stays whole. */
export function valueUnit(text: string): (Node | string)[] {
  const m = /^([-+]?[\d.,]+[kMGT]?)( ?)(%|(?<= )[a-zA-Z].*)?$/.exec(text);
  return m ? [el("b", {}, m[1] ?? ""), ...(m[3] ? [m[2] ?? "", el("span", { className: "unit" }, m[3])] : [])] : [text];
}

/**
 * Hands focus back to `before` after a rebuild detached it (WCAG 2.4.3): to the element itself when it
 * was put back, else to the control in `container` with its focus key. Never scrolls: the user may have
 * scrolled away from it. `gone` takes the focus when no control has that key any more.
 */
export function refocus(before: HTMLElement | null, container: ParentNode, gone?: HTMLElement): void {
  if (!before || before === document.activeElement) return;
  const key = before.isConnected ? null : before.getAttribute("data-focus-key");
  const to = key ? container.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(key)}"]`) ?? gone : before;
  if ((to as HTMLButtonElement | null | undefined)?.disabled) parked = to as HTMLElement; // takes no focus yet: `keepFocus` gives it once it is enabled
  to?.focus({ preventScroll: true });
}

/** The control that held focus when it was disabled, or that `refocus` found disabled. */
let parked: HTMLElement | undefined;
/** Disabling the focused control drops keyboard focus to body (WCAG 2.4.3): hand it back once the control, or its successor from a rebuild meanwhile, is enabled, unless focus moved on. */
export function keepFocus(): void {
  new MutationObserver((records) => {
    for (const { target } of records) {
      const t = target as HTMLButtonElement;
      if (t.disabled) {
        if (t === document.activeElement) parked = t;
      } else if (t === parked || (t.dataset.focusKey && t.dataset.focusKey === parked?.dataset.focusKey)) {
        parked = undefined;
        if (document.activeElement === document.body) t.focus({ preventScroll: true });
      }
    }
  }).observe(document, { subtree: true, attributeFilter: ["disabled"] });
}

/**
 * Runs `fn`, which opens `dialog` with showModal, and gives the focus back to the opener on close
 * (WCAG 2.4.3): a dialog that opens after an await has no opener for the browser to return to. If a
 * poll rebuilt the opener, its successor with the same focus key gets it. Focus that has gone
 * elsewhere while the dialog was open stays there.
 */
export async function withRestoredFocus<T>(dialog: HTMLDialogElement, fn: () => T | Promise<T>, openerArg?: HTMLElement | null): Promise<T> {
  const opener = openerArg instanceof HTMLElement ? openerArg : document.activeElement instanceof HTMLElement ? document.activeElement : null;
  // Added before `fn` runs, as `fn` can last until the dialog has closed (`ask`).
  const restore = () => {
    const active = document.activeElement;
    if (opener && (!active || active === document.body || dialog.contains(active))) {
      if ((opener as HTMLButtonElement).disabled) (active as HTMLElement | null)?.blur(); // still the closed dialog's button until the next frame
      refocus(opener, document);
    }
  };
  dialog.addEventListener("close", restore, { once: true });
  try {
    return await fn();
  } catch (e) {
    dialog.removeEventListener("close", restore);
    throw e;
  }
}

/** Guarded showModal: captures the opener before opening, restores it on close (WCAG 2.4.3). */
export function showDialogRestoringFocus(dialog: HTMLDialogElement, openerArg?: HTMLElement | null): void {
  if (dialog.open) return;
  // showModal can throw, for example when the dialog is not in the page.
  void withRestoredFocus(dialog, () => {
    dialog.showModal();
    focusDialogFirstControl(dialog);
  }, openerArg).catch((e: unknown) => {
    console.warn("sortie-manager: cannot open dialog", e);
  });
}

/**
 * Puts the focus on the first field of a dialog that was just opened (WCAG 2.4.3); the browser
 * would take the first control, often Close. In this order: `data-autofocus`, the first input,
 * select or textarea, the first control that is not a Close, the first control, each only if it is
 * enabled and visible. Returns what got the focus, or null.
 */
export function focusDialogFirstControl(dialog: HTMLDialogElement): HTMLElement | null {
  const isUsable = (e: HTMLElement): boolean => {
    if (e.tabIndex < 0 || e.closest("[hidden]")) return false;
    const c = e as HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
    if ("disabled" in c && c.disabled) return false;
    if (e instanceof HTMLInputElement && e.type === "hidden") return false;
    return true;
  };
  const preferred = dialog.querySelector<HTMLElement>("[data-autofocus]");
  if (preferred && isUsable(preferred)) {
    preferred.focus({ preventScroll: true });
    return preferred;
  }
  const usable = [...dialog.querySelectorAll<HTMLElement>("input, select, textarea, button, [tabindex]")].filter(isUsable);
  const target =
    usable.find((e) => e.hasAttribute("data-autofocus")) ??
    usable.find((e) => e.matches("input, select, textarea")) ??
    usable.find((e) => e.tagName !== "BUTTON" || !/^(close|×)$/i.test((e.textContent ?? "").trim())) ??
    usable[0] ??
    null;
  target?.focus({ preventScroll: true });
  return target;
}

export function svg(tag: string, attrs: Record<string, string | number>): SVGElement {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

/** Marks remote or log text as of unknown language and direction (WCAG 1.3.2, 3.1.2). */
export function remoteText<E extends HTMLElement>(e: E, label?: string): E {
  e.setAttribute("lang", "und");
  e.setAttribute("dir", "auto");
  if (label) {
    e.setAttribute("role", "region");
    e.setAttribute("aria-label", label);
    if (!e.hasAttribute("tabindex")) e.tabIndex = 0;
  }
  return e;
}

/** Marks `btn` disabled and `aria-busy` with a temporary label; returns a restore function. */
export function beginBusy(btn: HTMLButtonElement, busyLabel: string, idleLabel: string = btn.textContent): () => void {
  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  btn.textContent = busyLabel;
  return () => {
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
    btn.textContent = idleLabel;
  };
}

/** Install one or more lazy view stylesheets once in a single adoptedStyleSheets update. */
const adopted = new Set<string>();
export function adoptStyles(...sheets: string[]): void {
  if (typeof document === "undefined" || !("adoptedStyleSheets" in document)) return;
  const fresh: CSSStyleSheet[] = [];
  for (const css of sheets) {
    if (adopted.has(css)) continue;
    adopted.add(css);
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    fresh.push(sheet);
  }
  if (fresh.length) document.adoptedStyleSheets = [...document.adoptedStyleSheets, ...fresh];
}

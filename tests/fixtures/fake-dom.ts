/**
 * Just enough DOM to run the lazily loaded dialogs (`web/nomad.ts`, `web/artifacts.ts`, ...)
 * against their real markup: a tree, simple selectors, bubbling events, `<dialog>` and
 * `<select>` state, and focus. Focus follows Chromium: a disabled, hidden, closed or
 * detached element cannot hold it, and losing the focused element drops focus to `body`.
 */
type Listener = (event: FakeEvent) => unknown;
type Child = FakeElement | string;
export type FakeEvent = { type: string; target: FakeElement; preventDefault(): void } & Record<string, unknown>;

type ClassList = { contains(name: string): boolean; add(name: string): void; remove(name: string): void; toggle(name: string, on?: boolean): boolean };

const VOID = new Set(["INPUT", "BR", "HR", "IMG"]);
const kebab = (key: string) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

export class FakeElement {
  readonly tagName: string;
  readonly childNodes: Child[] = [];
  parentElement: FakeElement | null = null;
  readonly style: Record<string, string> = {};
  /** `<dialog>`, `<details>`. */
  open = false;
  scrollLeft = 0;
  onclick: Listener | null = null;
  onchange: Listener | null = null;
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, { fn: Listener; once: boolean }[]>();
  private typed: string | undefined;
  private chosen = false;
  readonly owner: FakeDocument;

  constructor(owner: FakeDocument, tag: string) {
    this.owner = owner;
    this.tagName = tag.toUpperCase();
  }

  // Attributes
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  hasAttribute(name: string): boolean { return this.attrs.has(name); }
  setAttribute(name: string, value: string): void { this.attrs.set(name, String(value)); this.owner.settleFocus(); }
  removeAttribute(name: string): void { this.attrs.delete(name); }
  private flag(name: string, on: boolean) { if (on) this.setAttribute(name, ""); else this.removeAttribute(name); }
  get id(): string { return this.getAttribute("id") ?? ""; }
  set id(v: string) { this.setAttribute("id", v); }
  get className(): string { return this.getAttribute("class") ?? ""; }
  set className(v: string) { this.setAttribute("class", v); }
  get role(): string | null { return this.getAttribute("role"); }
  set role(v: string) { this.setAttribute("role", v); }
  get type(): string { return this.getAttribute("type") ?? ""; }
  set type(v: string) { this.setAttribute("type", v); }
  get hidden(): boolean { return this.hasAttribute("hidden"); }
  set hidden(on: boolean) { this.flag("hidden", on); }
  get disabled(): boolean { return this.hasAttribute("disabled"); }
  set disabled(on: boolean) { this.flag("disabled", on); }
  get tabIndex(): number { return Number(this.getAttribute("tabindex") ?? (/^(BUTTON|INPUT|SELECT|TEXTAREA)$/.test(this.tagName) ? 0 : -1)); }
  set tabIndex(n: number) { this.setAttribute("tabindex", String(n)); }
  get dataset(): Record<string, string | undefined> {
    return new Proxy({}, {
      get: (_t, key) => this.getAttribute(`data-${kebab(String(key))}`) ?? undefined,
      set: (_t, key, value) => { this.setAttribute(`data-${kebab(String(key))}`, String(value)); return true; },
    });
  }
  get classList(): ClassList {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    const list: ClassList = {
      contains: (name: string) => names().includes(name),
      add: (name: string) => { if (!list.contains(name)) this.className = [...names(), name].join(" "); },
      remove: (name: string) => { this.className = names().filter((n) => n !== name).join(" "); },
      toggle: (name: string, on = !list.contains(name)) => { if (on) list.add(name); else list.remove(name); return on; },
    };
    return list;
  }

  // Tree
  get children(): FakeElement[] { return this.childNodes.filter((c) => c instanceof FakeElement); }
  get nextElementSibling(): FakeElement | null { return this.sibling(1); }
  get previousElementSibling(): FakeElement | null { return this.sibling(-1); }
  private sibling(step: number): FakeElement | null {
    const all = this.parentElement?.children ?? [];
    return all[all.indexOf(this) + step] ?? null;
  }
  get isConnected(): boolean { return this === this.owner.body || (this.parentElement?.isConnected ?? false); }
  get textContent(): string { return this.childNodes.map((c) => typeof c === "string" ? c : c.textContent).join(""); }
  set textContent(text: string) { this.replaceChildren(...(text ? [text] : [])); }
  /** This element, then each ancestor. */
  get lineage(): FakeElement[] { return [this, ...(this.parentElement?.lineage ?? [])]; }
  contains(other: FakeElement | null): boolean { return other?.lineage.includes(this) ?? false; }
  remove(): void {
    const siblings = this.parentElement?.childNodes;
    if (siblings) siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
    this.owner.settleFocus();
  }
  private insert(at: number, kids: Child[]): void {
    for (const k of kids) if (k instanceof FakeElement) { k.remove(); k.parentElement = this; }
    this.childNodes.splice(at, 0, ...kids);
  }
  append(...kids: Child[]): void { this.insert(this.childNodes.length, kids); }
  prepend(...kids: Child[]): void { this.insert(0, kids); }
  after(...kids: Child[]): void { const p = this.parentElement; if (p) p.insert(p.childNodes.indexOf(this) + 1, kids); }
  before(...kids: Child[]): void { const p = this.parentElement; if (p) p.insert(p.childNodes.indexOf(this), kids); }
  /** `<tbody>`. */
  get rows(): FakeElement[] { return this.children; }
  replaceChildren(...kids: Child[]): void {
    for (const c of this.childNodes.splice(0)) if (c instanceof FakeElement) c.parentElement = null;
    this.append(...kids);
    this.owner.settleFocus();
  }
  insertAdjacentHTML(_where: "beforeend", html: string): void {
    const stack: FakeElement[] = [this];
    for (const [, text, close, tag, attrs] of html.matchAll(/([^<]+)|<(\/?)([a-z][a-z0-9]*)((?:\s[^>]*)?)>/g)) {
      const top = stack.at(-1) as FakeElement;
      if (text !== undefined) { if (text.trim()) top.append(text); continue; }
      if (close) { stack.pop(); continue; }
      const e = this.owner.createElement(tag as string);
      for (const [, name, value] of (attrs ?? "").matchAll(/([a-z-]+)(?:="([^"]*)")?/g)) e.setAttribute(name as string, value ?? "");
      top.append(e);
      if (!VOID.has(e.tagName)) stack.push(e);
    }
  }

  // Selectors: comma lists of descendant compounds made of tag, #id, .class, :active and [attr], [attr=v], [attr^=v]
  matches(selector: string): boolean {
    return selector.split(",").some((s) => {
      const parts = s.trim().split(/\s+/);
      if (!this.compound(parts.pop() as string)) return false;
      let e = this.parentElement;
      for (const part of parts.reverse()) {
        while (e && !e.compound(part)) e = e.parentElement;
        if (!e) return false;
        e = e.parentElement;
      }
      return true;
    });
  }
  private compound(part: string): boolean {
    if (part.endsWith(":active")) return (this.owner.pressed?.lineage.includes(this) ?? false) && this.compound(part.slice(0, -7));
    for (const [, id, cls, attr, op, value, tag] of part.matchAll(/#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:(\^?=)["']?([^"'\]]*)["']?)?\]|([\w-]+)/g)) {
      if (id !== undefined ? this.id !== id
        : cls !== undefined ? !this.classList.contains(cls)
        : attr !== undefined ? !(op === undefined ? this.hasAttribute(attr) : op === "=" ? this.getAttribute(attr) === value : this.getAttribute(attr)?.startsWith(value ?? ""))
        : this.tagName !== tag?.toUpperCase()) return false;
    }
    return true;
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.children.flatMap((c) => [...(c.matches(selector) ? [c] : []), ...c.querySelectorAll(selector)]);
  }
  querySelector(selector: string): FakeElement | null { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector: string): FakeElement | null { return this.lineage.find((e) => e.matches(selector)) ?? null; }

  // Form state
  get options(): FakeElement[] { return this.querySelectorAll("option"); }
  /** `<form>`. */
  get elements(): { namedItem(name: string): FakeElement | null } { return { namedItem: (name) => this.querySelector(`[name="${name}"]`) }; }
  get selectedOptions(): FakeElement[] { return this.options.filter((o) => o.chosen); }
  get length(): number { return this.options.length; }
  get selected(): boolean { return this.chosen; }
  get text(): string { return this.textContent; }
  set selected(on: boolean) { this.chosen = on; }
  get value(): string {
    if (this.tagName === "SELECT") return (this.options.findLast((o) => o.chosen) ?? this.options[0])?.value ?? "";
    return this.typed ?? this.getAttribute("value") ?? (this.tagName === "OPTION" ? this.textContent : "");
  }
  set value(v: string) {
    if (this.tagName === "SELECT") for (const o of this.options) o.chosen = o.value === v;
    else this.typed = v;
  }

  // Events and focus
  addEventListener(type: string, fn: Listener, opts?: { once?: boolean }): void {
    const list = this.listeners.get(type) ?? [];
    if (!list.some((l) => l.fn === fn)) list.push({ fn, once: opts?.once ?? false });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((l) => l.fn !== fn));
  }
  /** Fires `type` here and, unless `bubbles` is false, on every ancestor. */
  fire(type: string, init: Record<string, unknown> = {}, bubbles = true): void {
    const event: FakeEvent = { type, target: this, preventDefault() {}, ...init };
    for (const e of bubbles ? this.lineage : [this]) {
      if (type === "click") e.onclick?.(event);
      if (type === "change") e.onchange?.(event);
      for (const l of [...(e.listeners.get(type) ?? [])]) { if (l.once) e.removeEventListener(type, l.fn); l.fn(event); }
    }
  }
  click(): void {
    if (this.disabled) return;
    this.fire("click");
    if (this.tagName === "BUTTON" && this.type !== "button" && this.closest("form")?.getAttribute("method") === "dialog") this.closest("dialog")?.close();
  }
  dispatchEvent(event: { type: string }): void { this.fire(event.type); }
  /** Picks `value` like a user: the value changes, then `change` fires. */
  choose(value: string): void { this.value = value; this.fire("input"); this.fire("change"); }
  showModal(): void { if (this.open) throw new Error("dialog already open"); this.open = true; }
  close(): void {
    if (!this.open) return;
    this.open = false;
    this.owner.settleFocus();
    this.fire("close", {}, false);
  }
  get focusable(): boolean {
    if (!this.isConnected || this.disabled || (this.tabIndex < 0 && !this.hasAttribute("tabindex"))) return false;
    return !this.lineage.some((e) => e.hidden || (e.tagName === "DIALOG" && !e.open) || this.owner.concealed(e));
  }
  focus(): void { if (this.focusable) this.owner.moveFocus(this); }
  /** Nothing is laid out here: a test that needs positions supplies its own. */
  getBoundingClientRect(): { left: number; right: number } { return { left: 0, right: 0 }; }
  scrollIntoView(): void {}
}

export class FakeDocument {
  /** What the pointer holds down: it and what it is in match `:active`. */
  pressed: FakeElement | null = null;
  readonly body: FakeElement;
  readonly head: FakeElement;
  hidden = false;
  activeElement: FakeElement;
  hasFocus(): boolean { return true; }
  /** Extra "not rendered" rule a stylesheet would supply. */
  concealed: (e: FakeElement) => boolean = () => false;
  private readonly events: FakeElement;
  constructor() {
    this.body = new FakeElement(this, "body");
    this.head = new FakeElement(this, "head");
    this.events = new FakeElement(this, "document");
    this.activeElement = this.body;
  }
  createElement(tag: string): FakeElement { return new FakeElement(this, tag); }
  createElementNS(_namespace: string, tag: string): FakeElement { return new FakeElement(this, tag); }
  getElementById(id: string): FakeElement | null { return this.body.querySelectorAll("[id]").find((e) => e.id === id) ?? null; }
  querySelector(s: string): FakeElement | null { return this.body.querySelector(s); }
  querySelectorAll(s: string): FakeElement[] { return this.body.querySelectorAll(s); }
  addEventListener(type: string, fn: Listener): void { this.events.addEventListener(type, fn); }
  removeEventListener(type: string, fn: Listener): void { this.events.removeEventListener(type, fn); }
  fire(type: string): void { this.events.fire(type); }
  moveFocus(to: FakeElement): void {
    const from = this.activeElement;
    if (from === to) return;
    this.activeElement = to;
    from.fire("focusout", { relatedTarget: to });
    to.fire("focusin", { relatedTarget: from });
  }
  settleFocus(): void {
    if (this.activeElement && this.activeElement !== this.body && !this.activeElement.focusable) this.activeElement = this.body;
  }
}

const tagged = (...tags: string[]) => ({ [Symbol.hasInstance]: (e: unknown) => e instanceof FakeElement && (!tags.length || tags.includes(e.tagName)) });

/** Replaces the DOM globals for one test; `restore` puts back what was there. */
export function installDom(extra: Record<string, unknown> = {}): { document: FakeDocument; get(id: string): FakeElement; restore(): void } {
  const document = new FakeDocument();
  const values: Record<string, unknown> = {
    document,
    HTMLElement: tagged(),
    HTMLButtonElement: tagged("BUTTON"),
    HTMLInputElement: tagged("INPUT"),
    CSS: { escape: (s: string) => s },
    Option: function (text: string, value: string, _default = false, selected = false) { const o = document.createElement("option"); o.textContent = text; o.value = value; o.selected = selected; return o; },
    ...extra,
  };
  const g = globalThis as Record<string, unknown>;
  const before = Object.keys(values).map((k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const);
  for (const [k, value] of Object.entries(values)) Object.defineProperty(g, k, { value, configurable: true, writable: true });
  return {
    document,
    get(id) {
      const found = document.getElementById(id);
      if (!found) throw new Error(`missing #${id}`);
      return found;
    },
    restore() {
      for (const [k, d] of before) { if (d) Object.defineProperty(g, k, d); else delete g[k]; }
    },
  };
}

/** Lets settled promises run their continuations. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** A promise settled by hand, for holding a response in flight. */
export function held<T>(): { promise: Promise<T>; resolve(v: T): void; reject(e: unknown): void } {
  return Promise.withResolvers<T>();
}

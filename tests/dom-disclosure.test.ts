// Behaviour tests for web/dom.ts and web/disclosure.ts, which had no direct test:
// run the real exports against a minimal fake document (Bun lacks one, as in
// distro.test.ts) rather than the source-grep checks in a11y/ux tests, which pass
// even if el() assigns aria-* as properties (invisible to AT) or disclosure()
// loses the folded state across a dashboard rebuild.

import { afterAll, expect, test } from "bun:test";
import { disclosure } from "../web/disclosure.ts";
import { el, keepFocus, keepItems, refocus, svg, withRestoredFocus } from "../web/dom.ts";
import { type FakeElement, installDom } from "./fixtures/fake-dom.ts";

type FakeEl = {
  tag: string;
  attrs: Record<string, string>;
  assigned: Record<string, unknown>;
  children: unknown[];
  dataset: Record<string, string>;
  style: Record<string, string>;
  listeners: Record<string, () => void>;
  className: string;
  title: string;
  open: boolean;
  isConnected: boolean;
  setAttribute(k: string, v: string): void;
  append(...c: unknown[]): void;
  addEventListener(n: string, f: () => void): void;
};

function fakeEl(tag: string): FakeEl {
  const e: FakeEl = {
    tag,
    attrs: {},
    assigned: {},
    children: [],
    dataset: {},
    style: {},
    listeners: {},
    className: "",
    title: "",
    open: false,
    isConnected: true,
    setAttribute(k, v) {
      this.attrs[k] = v;
    },
    append(...c) {
      this.children.push(...c);
    },
    addEventListener(n, f) {
      this.listeners[n] = f;
    },
  };
  // Object.assign(e, {[k]: v}) lands ordinary props on the element; record them
  // without shadowing the fake's own fields/methods above.
  return new Proxy(e, {
    set(target, prop, value) {
      if (prop === "className" || prop === "title" || prop === "open" || prop === "isConnected") {
        (target as unknown as Record<string, unknown>)[prop] = value;
      } else {
        target.assigned[String(prop)] = value;
      }
      return true;
    },
  }) as FakeEl;
}

const g = globalThis as { document?: unknown };
const prevDocument = g.document;
const created: Array<{ ns: string | null; tag: string }> = [];
g.document = {
  createElement: (tag: string) => {
    created.push({ ns: null, tag });
    return fakeEl(tag);
  },
  createElementNS: (ns: string, tag: string) => {
    created.push({ ns, tag });
    return fakeEl(tag);
  },
};
afterAll(() => {
  if (prevDocument === undefined) delete g.document;
  else g.document = prevDocument;
});

test("el assigns aria-* via setAttribute and every other prop as a property, then appends kids", () => {
  const kid = fakeEl("span");
  const d = el("div", { className: "card", title: "hello", "aria-label": "Card", "aria-hidden": "true" }, kid as unknown as Node, "text") as unknown as FakeEl;
  expect(d.tag).toBe("div");
  expect(d.attrs).toEqual({ "aria-label": "Card", "aria-hidden": "true" });
  expect((d as unknown as FakeEl).assigned).toEqual({});
  expect(d.className).toBe("card");
  expect(d.title).toBe("hello");
  expect(d.children).toEqual([kid, "text"]);
  // A non-string aria value is stringified by setAttribute, never assigned raw.
  const n = el("span", { "aria-valuenow": 3 as unknown as string }) as unknown as FakeEl;
  expect(n.attrs["aria-valuenow"]).toBe("3");
  expect((el("br") as unknown as FakeEl).children).toEqual([]);
});

test("svg creates in the SVG namespace and stringifies every attribute", () => {
  created.length = 0;
  const node = svg("path", { d: "M0 0", "stroke-width": 2, fill: "none" }) as unknown as FakeEl;
  expect(created).toEqual([{ ns: "http://www.w3.org/2000/svg", tag: "path" }]);
  expect(node.attrs).toEqual({ d: "M0 0", "stroke-width": "2", fill: "none" });
});

test("disclosure remembers a folded card across rebuilds, by title, until re-opened", () => {
  const first = disclosure("DomTest Card", el("p", {}, "body") as unknown as HTMLElement) as unknown as FakeEl;
  expect(first.tag).toBe("details");
  expect(first.className).toBe("card");
  expect(first.open).toBe(true);
  const summary = first.children[0] as FakeEl;
  expect(summary.tag).toBe("summary");
  expect(summary.dataset.focusKey).toBe("card:DomTest Card");
  expect(summary.style.lineHeight).toBe("1.6rem");
  const heading = summary.children[0] as FakeEl;
  expect(heading.tag).toBe("h3");
  expect(heading.style.display).toBe("inline");
  expect(heading.children).toEqual(["DomTest Card"]);
  expect((first.children[1] as FakeEl).tag).toBe("p");

  // Fold it: a rebuild with the same title comes back folded; another title does not.
  first.open = false;
  first.listeners.toggle?.();
  expect((disclosure("DomTest Card") as unknown as FakeEl).open).toBe(false);
  expect((disclosure("DomTest Other") as unknown as FakeEl).open).toBe(true);

  // Re-open: the folded memory clears.
  const folded = disclosure("DomTest Card") as unknown as FakeEl;
  folded.open = true;
  folded.listeners.toggle?.();
  expect((disclosure("DomTest Card") as unknown as FakeEl).open).toBe(true);

  // A toggle fired after detach (rebuild replaced the card) must not rewrite memory.
  const detached = disclosure("DomTest Card") as unknown as FakeEl;
  detached.isConnected = false;
  detached.open = false;
  detached.listeners.toggle?.();
  expect((disclosure("DomTest Card") as unknown as FakeEl).open).toBe(true);

  // The folded memory key folds to NFC: the same title spelled NFD on one rebuild and NFC
  // on the next is one card, so a fold recorded under either spelling carries across.
  const nfdFolded = disclosure("DomTest Cafe\u0301") as unknown as FakeEl;
  nfdFolded.open = false;
  nfdFolded.listeners.toggle?.();
  expect((disclosure("DomTest Caf\u00e9") as unknown as FakeEl).open).toBe(false);
});

test("keepItems wraps only after a comma, never inside an item", () => {
  expect(keepItems("216 ok, 6 timed out, 18 skipped")).toBe("216\u00a0ok, 6\u00a0timed\u00a0out, 18\u00a0skipped");
  expect(keepItems("")).toBe("");
});

test("a disabled control gets focus back once enabled, unless focus moved on", async () => {
  type Control = { name: string; disabled: boolean; isConnected: boolean; dataset: { focusKey?: string }; focus(): void };
  const body = { name: "body" };
  const page: { body: unknown; activeElement: unknown } = { body, activeElement: body };
  let fire = (_: { target: unknown }[]): void => {};
  const control = (name: string, focusKey?: string): Control => ({ name, disabled: false, isConnected: true, dataset: focusKey ? { focusKey } : {}, focus() { if (!this.disabled) page.activeElement = this; } });
  // The browser drops focus from a disabled control after the observer has run.
  const set = (c: Control, disabled: boolean) => {
    c.disabled = disabled;
    fire([{ target: c }]);
    if (disabled && page.activeElement === c) page.activeElement = body;
  };
  const names = ["document", "MutationObserver", "HTMLElement", "CSS"] as const;
  const had = names.map((n) => Object.getOwnPropertyDescriptor(globalThis, n));
  const fakes = { document: page, MutationObserver: class { constructor(f: typeof fire) { fire = f; } observe() {} }, HTMLElement: Object, CSS: { escape: String } };
  for (const n of names) Object.defineProperty(globalThis, n, { configurable: true, writable: true, value: fakes[n] });
  try {
    keepFocus();
    const [refresh, other] = [control("refresh"), control("other")];
    refresh.focus();
    set(refresh, true);
    set(other, true);
    set(other, false);
    expect(page.activeElement).toBe(body);
    set(refresh, false);
    expect(page.activeElement).toBe(refresh);
    // Focus the user moved meanwhile stays where it is, now and at the next cycle.
    set(refresh, true);
    other.focus();
    set(refresh, false);
    expect(page.activeElement).toBe(other);
    page.activeElement = body;
    set(refresh, true);
    set(refresh, false);
    expect(page.activeElement).toBe(body);
    // A button that disables itself and then asks: the dialog closes while it is still disabled.
    let close = (): void => {};
    const cancel = { name: "cancel", blur() { page.activeElement = body; } };
    const dialog = { contains: (e: unknown) => e === cancel, addEventListener: (_: string, f: () => void) => { close = f; } };
    refresh.focus();
    refresh.disabled = true;
    await withRestoredFocus(dialog as unknown as HTMLDialogElement, () => { page.activeElement = cancel; });
    fire([{ target: refresh }]);
    // Focus is still on the closed dialog's button here.
    close();
    set(refresh, false);
    expect(page.activeElement).toBe(refresh);
    // A telemetry sample replaces the End button while its kill runs: only the new button of that process takes focus.
    const [end, next, rebuilt] = [control("end", "end-7"), control("next", "end-8"), control("rebuilt", "end-7")];
    end.focus();
    set(end, true);
    end.isConnected = false;
    next.disabled = rebuilt.disabled = true;
    set(next, false);
    expect(page.activeElement).toBe(body);
    set(rebuilt, false);
    expect(page.activeElement).toBe(rebuilt);
    // The worker filter comes back disabled from a rebuild, until its first check ends.
    page.activeElement = body;
    const filter = control("filter", "worker-filter");
    filter.disabled = true;
    refocus({ isConnected: false, getAttribute: () => "worker-filter" } as unknown as HTMLElement, { querySelector: () => filter } as unknown as ParentNode);
    expect(page.activeElement).toBe(body);
    set(filter, false);
    expect(page.activeElement).toBe(filter);
  } finally {
    names.forEach((n, k) => {
      const d = had[k];
      if (d) Object.defineProperty(globalThis, n, d);
      else Reflect.deleteProperty(globalThis, n);
    });
  }
});

test("a dialog hands focus back to the control a poll rebuilt behind it, and only to that one", async () => {
  const dom = installDom();
  try {
    const { document } = dom;
    const row = (key: string) => {
      const b = document.createElement("button");
      b.dataset.focusKey = key;
      return b;
    };
    const table = document.createElement("div");
    const dialog = document.createElement("dialog");
    const cancel = document.createElement("button");
    dialog.append(cancel);
    document.body.append(table, dialog);
    const ask = (key: string) => {
      table.replaceChildren(row("end-1"), row(key));
      table.querySelector(`[data-focus-key="${key}"]`)?.focus();
      return withRestoredFocus(dialog as unknown as HTMLDialogElement, () => { dialog.showModal(); cancel.focus(); });
    };
    await ask("end-7");
    const rebuilt = row("end-7");
    table.replaceChildren(row("end-1"), rebuilt);
    dialog.close();
    expect(document.activeElement).toBe(rebuilt);
    // Its process is gone: no other button may take the focus, or Enter would end the wrong one.
    await ask("end-7");
    table.replaceChildren(row("end-1"));
    dialog.close();
    expect(document.activeElement).toBe(document.body);
  } finally { dom.restore(); }
});

test("refocus returns to a control that was put back even when it has no focus key", () => {
  const dom = installDom();
  try {
    const { document } = dom;
    const [page, card, open] = ["div", "section", "button"].map((tag) => document.createElement(tag)) as [FakeElement, FakeElement, FakeElement];
    card.append(open);
    page.append(card);
    document.body.append(page);
    open.focus();
    page.replaceChildren();
    page.append(card);
    expect(document.activeElement).toBe(document.body);
    refocus(open as unknown as HTMLElement, page as unknown as HTMLElement);
    expect(document.activeElement).toBe(open);
  } finally { dom.restore(); }
});

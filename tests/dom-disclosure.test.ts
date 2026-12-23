// Behaviour tests for web/dom.ts and web/disclosure.ts, which had no direct test:
// run the real exports against a minimal fake document (Bun lacks one, as in
// distro.test.ts) rather than the source-grep checks in a11y/ux tests, which pass
// even if el() assigns aria-* as properties (invisible to AT) or disclosure()
// loses the folded state across a dashboard rebuild.

import { afterAll, expect, test } from "bun:test";
import { disclosure } from "../web/disclosure.ts";
import { el, keepItems, svg } from "../web/dom.ts";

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

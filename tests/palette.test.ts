import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { find, marked, mountPalette, rank, type PaletteDeps } from "../web/palette.ts";
import type { Item } from "../web/types.ts";
import { type FakeElement, installDom } from "./fixtures/fake-dom.ts";

// The palette runs against the page's own markup: what it lists is what `web/index.html` has.
const page = /<body>([\s\S]*)<\/body>/.exec(readFileSync("web/index.html", "utf8"))?.[1]?.replace(/<svg[\s\S]*?<\/svg>/g, "") ?? "";

let dom: ReturnType<typeof installDom>;
beforeEach(() => {
  dom = installDom();
  dom.document.body.insertAdjacentHTML("beforeend", page);
});
afterEach(() => dom.restore());

const fold = (s: string) => s.toLowerCase();
const item = (name: string, more: Partial<Item> = {}): Item => ({
  name, id: `20261229-${[...name].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 900_000, 0) + 100_000}`, backend: "grok", machine: "running", repo: `acme/${name}`, branch: "main", profile: "gauntlet",
  created: "2026-12-29T10:00:00Z", sortie_version: null, gauntlet_version: null, microagent_version: null, ...more,
});

function palette(items: Item[], open?: string, over: Partial<PaletteDeps> = {}) {
  const did: string[] = [];
  const deps: PaletteDeps = {
    fold, items: () => items, current: () => items.find((i) => i.name === open), rate: (id) => (id ? "1.1k tok/s" : undefined),
    origin: (i) => [i.repo, i.backend, i.branch, i.profile].join(" · "),
    offers: (_i, act) => act !== "pause", refusal: (i, act) => (i.machine === "failed" && act === "shell" ? `${i.name} is failed; this needs a running machine.` : ""),
    open: (id) => did.push(`open ${id}`), act: (id, act) => did.push(`${act} ${id}`), ...over,
  };
  const lines = (query: string) => find(query, deps).map(({ heading, commands }) => [heading, ...commands.map((c) => (c.detail && heading !== "Machines" ? `${c.label} ${c.detail}` : c.label))]);
  return { deps, did, lines };
}

test("a token fits the start of a word best, and an unseen word only from its start", () => {
  const at = (label: string, query: string, words = "") => rank({ label, words }, query.split(" "), fold);
  expect(at("Logs", "logs")).toBeLessThan(at("Logs of all", "logs"));
  expect(at("Logs", "lo")).toBeLessThan(at("Manager logs", "lo"));
  expect(at("Session shell", "sh")).toBeLessThan(at("Finished", "sh"));
  expect(at("Attach", "terminal", "terminal")).toBeLessThan(at("Only failed", "led"));
  expect(at("Attach", "minal", "terminal")).toBe(Infinity);
  expect(at("Attach", "te", "terminal")).toBe(Infinity);
  expect(at("Attach", "attach nothing")).toBe(Infinity);
  expect(at("Anything", "")).toBe(0);
});

test("the matched letters are marked, and text whose folded form has another length is left whole", () => {
  const parts = (text: string, tokens: string[], how = fold) => marked(text, tokens, how).map((p) => (typeof p === "string" ? p : `[${p.textContent}]`)).join("");
  expect(parts("Sort failed first", ["sort", "fail"])).toBe("[Sort] [fail]ed first");
  expect(parts("aaa", ["aa"])).toBe("[aaa]");
  expect(parts("ledger", [])).toBe("ledger");
  expect(parts("Straße", ["s"], (s) => s.toLowerCase().replaceAll("ß", "ss"))).toBe("Straße");
});

test("an empty field offers the open machine's actions, the others with failed ones first, and the page's places", () => {
  const fleet = [item("web"), item("api"), item("docs", { machine: "failed" })];
  const closed = palette(fleet).lines("");
  expect(closed.map(([heading]) => heading)).toEqual(["Machines", "Go to", "Page"]);
  expect(closed[0]).toEqual(["Machines", "docs", "api", "web"]);
  // Marked as the page that shows, as in the header, not left out: its name must find it.
  const summary = (open?: string) => find("fleet summary", palette(fleet, open).deps)[0]?.commands[0];
  expect([summary()?.label, summary()?.on, summary("api")?.on]).toEqual(["Fleet summary", "in use", undefined]);
  // `#open-nomad` is hidden until a catalog is set, `#open-history` is not there without a history file.
  expect(closed[1]).toEqual(["Go to", "Launch machine", "Fleet summary", "Resources", "Provisioning queue", "Profiles", "Preflight", "Manager logs"]);
  dom.get("open-nomad").hidden = false;
  const open = palette(fleet, "api").lines("");
  expect(open.map(([heading]) => heading)).toEqual(["On api", "Machines", "Go to", "Page"]);
  expect(open[0]?.at(1)).toBe("Attach");
  expect(open[0]?.at(-1)).toBe("Release");
  expect(open[0]).not.toContain("Pause");
  expect(open[1]).toEqual(["Machines", "docs", "web"]);
  expect(open[2]).toContain("Fleet summary");
  expect(open[2]).toContain("Nomad");
});

test("a long fleet is cut and says by how many", () => {
  const { deps } = palette(Array.from({ length: 30 }, (_, n) => item(`node-${n}`, { id: `20261229-1000${String(n).padStart(2, "0")}` })));
  const machines = (query: string) => find(query, deps).find(({ heading }) => heading === "Machines");
  expect(machines("")).toMatchObject({ more: 22, commands: { length: 8 } });
  expect(machines("node")).toMatchObject({ more: 10, commands: { length: 20 } });
  expect(machines("node-7")).toMatchObject({ more: 0, commands: { length: 1 } });
});

test("a query finds an action by its name with a machine's behind it, and the actions of the only machine it means", () => {
  const { lines } = palette([item("ledger"), item("storefront"), item("search")]);
  expect(lines("logs led")).toEqual([["On a machine", "Logs ledger"]]);
  expect(lines("led logs")).toEqual([["On a machine", "Logs ledger"]]);
  expect(lines("logs")[0]).toEqual(["On a machine", "Logs ledger", "Logs search", "Logs storefront"]);
  expect(lines("ledger").map(([heading]) => heading)).toEqual(["Machines", "On ledger"]);
  // The inside of a name means no machine: "re" is not about sto-re-front.
  expect(lines("re")[0]).toEqual(["Go to", "Resources", "Preflight"]);
  expect(lines("re").flat()).not.toContain("On storefront");
  expect(lines("nothing like it")).toEqual([]);
});

test("filters, groups, orders and map views come only when searched for, and change the page's own controls", () => {
  const { deps, lines } = palette([item("web")]);
  expect(lines("").flat()).not.toContain("Sort newest first");
  expect(lines("sort")).toEqual([["Machine list", "Sort failed first", "Sort newest first", "Sort oldest first", "Sort fastest first", "Sort by name"]]);
  const sort = dom.get("fleet-sort");
  let changes = 0;
  sort.addEventListener("change", () => { changes++; });
  const [first, second] = find("sort", deps)[0]?.commands ?? [];
  expect([first?.on, second?.on]).toEqual(["in use", undefined]);
  second?.run();
  expect([sort.value, changes]).toEqual(["created", 1]);
  dom.document.querySelector('#map-view [value="auto"]')?.replaceChildren("Auto · Backends");
  expect(lines("map automatic")).toEqual([["Map", "Map: automatic"]]);
  expect(lines("only failed")).toEqual([["Machine list", "Only failed"]]);
  let pressed = "";
  dom.document.querySelector('#state-chips [data-lamp="caution"]')?.addEventListener("click", (e) => { pressed = e.target.textContent; });
  expect(lines("only finished")).toEqual([["Machine list", "Only finished or unknown"]]);
  find("only finished", deps)[0]?.commands[0]?.run();
  expect(pressed).toContain("finished or unknown");
});

test("every action of the page is listed with what it does", () => {
  const { deps } = palette([item("web", { machine: "failed" })], "web", { offers: () => true });
  const acts = dom.document.querySelectorAll("[data-act]");
  const own = find("", deps)[0]?.commands ?? [];
  expect(acts.length).toBeGreaterThan(14);
  expect(own).toHaveLength(acts.length + 1); // Telemetry is a jump on the page
  for (const c of find("", deps).flatMap(({ commands }) => commands)) expect(c.about, c.label).toMatch(/^\S.*\.$/);
  // One that the page would refuse says why instead, and can still be pressed for the same answer.
  expect(own.filter((c) => c.refused).map((c) => [c.label, c.about])).toEqual([["Shell", "web is failed; this needs a running machine."]]);
  expect(own.filter((c) => c.danger).map((c) => c.label)).toEqual(["Release"]);
});

function opened(fleet: Item[], open?: string) {
  const p = palette(fleet, open);
  const show = mountPalette(p.deps);
  const input = dom.get("palette-query");
  const rows = () => dom.get("palette-list").querySelectorAll('[role="option"]');
  const chosen = () => rows().filter((r) => r.getAttribute("aria-selected") === "true");
  const key = (name: string, init: Record<string, unknown> = {}) => { input.fire("keydown", { key: name, ...init }); };
  const type = (text: string) => { input.value = text; input.fire("input"); };
  return { ...p, show: () => { show(dom.get("open-palette") as unknown as HTMLElement); }, input, rows, chosen, key, type };
}
const named = (row: FakeElement | undefined) => row?.querySelector(".label")?.textContent;

test("the arrow keys go round, Enter runs the chosen line once and only after the palette has closed", () => {
  const p = opened([item("api"), item("web")]);
  const back = dom.get("fleet-filter");
  back.focus();
  p.show();
  expect(dom.document.activeElement).toBe(p.input);
  expect(p.chosen().map(named)).toEqual(["api"]);
  expect(p.input.getAttribute("aria-activedescendant")).toBe(p.chosen()[0]?.id ?? "");
  expect(dom.get("palette-about").textContent).toBe(`Opens api (${item("api").id}).`);
  p.key("ArrowUp");
  expect(p.chosen()).toEqual(p.rows().slice(-1));
  p.key("ArrowDown");
  p.key("ArrowDown");
  expect(p.chosen().map(named)).toEqual(["web"]);
  p.key("PageUp");
  expect(p.chosen().map(named)).toEqual(["api"]);
  p.key("Enter", { isComposing: true });
  p.key("Enter", { repeat: true });
  expect(p.did).toEqual([]);
  p.type("artifacts web");
  expect(p.rows().map(named)).toEqual(["Artifacts"]);
  p.key("Enter");
  expect(p.did).toEqual([`artifacts ${item("web").id}`]);
  expect(dom.get("palette").open).toBe(false);
  expect(dom.document.activeElement).toBe(back);
  // The next time it starts afresh.
  p.show();
  expect(p.input.value).toBe("");
  expect(p.rows().length).toBeGreaterThan(5);
});

test("a click runs a line, the pointer chooses one, and an empty result says so and runs nothing", () => {
  const p = opened([item("api"), item("web")]);
  p.show();
  const web = p.rows().find((r) => named(r) === "web");
  // The figure with its thousands apart from its unit, as in the list.
  expect(web?.querySelector(".rate b")?.textContent).toBe("1.1k");
  web?.fire("pointermove");
  expect(p.chosen()).toEqual(web ? [web] : []);
  p.type("zzz");
  expect(p.rows()).toEqual([]);
  expect(dom.get("palette-count").textContent).toBe("No results");
  expect(dom.get("palette-list").textContent).toContain("Nothing matches.");
  expect(p.input.hasAttribute("aria-activedescendant")).toBe(false);
  p.key("ArrowDown");
  p.key("Enter");
  expect(p.did).toEqual([]);
  p.type("web");
  expect(dom.get("palette-count").textContent).toMatch(/^\d+ results$/);
  p.rows()[0]?.click();
  expect(p.did).toEqual([`open ${item("web").id}`]);
});

test("a press beside the card closes the palette, a press that began inside it does not", () => {
  const p = opened([item("api")]);
  p.show();
  const card = dom.get("palette");
  p.input.fire("pointerdown");
  card.fire("click");
  expect(card.open).toBe(true);
  card.fire("pointerdown");
  card.fire("click");
  expect(card.open).toBe(false);
});

test("the keys of the palette leave terminals, other dialogs and the text fields of macOS alone", () => {
  const app = readFileSync("web/app.ts", "utf8");
  const listener = app.slice(app.indexOf("const mac = "), app.indexOf('$("back-to-summary").onclick'));
  expect(listener).toContain('.closest(".dock")) return;');
  expect(listener).toContain('!document.querySelector("dialog[open]")');
  expect(listener).toContain("e.ctrlKey === mac || e.metaKey !== mac");
});

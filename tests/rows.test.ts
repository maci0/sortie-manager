import { expect, test } from "bun:test";
import { rowLine, sharedLine, sharedTraits, traits } from "../web/rows.ts";

const m = (repo: string | null, hub = "grok", branch: string | null = "main", profile = "gauntlet") => traits({ repo, branch, profile }, hub);
const nameOf = (t: string[]) => t[0]?.split("/").pop() ?? "";
const lines = (all: string[][], group = "") => [sharedLine(sharedTraits(all)), ...all.map((t) => rowLine(t, sharedTraits(all), nameOf(t), group))];

test("what every machine shares is said once above the rows, and a row says only what differs", () => {
  expect(lines([m("acme/ledger"), m("acme/infra", "ssh box-a")])).toEqual(["all acme · main · gauntlet", "grok", "ssh box-a"]);
  expect(lines([m("acme/ledger"), m("acme/infra")])).toEqual(["all acme · grok · main · gauntlet", "", ""]);
  expect(lines([m("acme/ledger"), m("acme/ledger", "ssh box-a")])).toEqual(["all acme/ledger · main · gauntlet", "grok", "ssh box-a"]);
});

test("one machine shares nothing, and neither do machines with nothing in common", () => {
  expect(lines([m("acme/ledger")])).toEqual(["", "acme/ledger · grok · main · gauntlet"]);
  expect(lines([m("acme/a", "grok", "main", "gauntlet"), m("umbrella/b", "agy", "dev", "shell")])).toEqual(["", "acme/a · grok · main · gauntlet", "umbrella/b · agy · dev · shell"]);
  expect(sharedTraits([])).toEqual([]);
  expect(sharedLine([])).toBe("");
});

test("two repositories of the same name keep their owners", () => {
  expect(lines([m("acme/web"), m("umbrella/web")])).toEqual(["all grok · main · gauntlet", "acme/web", "umbrella/web"]);
});

test("a machine with its own name still says its repository", () => {
  const all = [m("acme/ledger"), m("acme/infra")];
  expect(rowLine(m("acme/ledger"), sharedTraits(all), "worker-1")).toBe("ledger");
  expect(rowLine(m("acme/ledger"), [], "worker-1")).toBe("acme/ledger · grok · main · gauntlet");
});

test("a missing repository or branch is left out, never shared as an empty word", () => {
  expect(lines([m(null, "grok", null), m(null, "agy", null)])).toEqual(["all gauntlet", "grok", "agy"]);
});

test("a row leaves out what its group heading says, and adds the id it is given", () => {
  const all = [m("acme/a"), m("acme/b", "agy")];
  expect(rowLine(m("acme/a"), sharedTraits(all), "a", "grok")).toBe("");
  expect(rowLine(m("acme/a"), sharedTraits(all), "a", "", "20261101-090000")).toBe("grok · 20261101-090000");
});

test("one spelling: a composed and a decomposed name are the same trait", () => {
  expect(lines([m("caf\u00e9/a"), m("cafe\u0301/b")])[0]).toBe("all caf\u00e9 · grok · main · gauntlet");
});

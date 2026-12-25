import { defined } from "../defined.ts";
import { afterAll, expect, test } from "bun:test";
import { distroIcon } from "../web/distro.ts";

// The real `distroIcon`, over a document that only makes elements and records their attributes.

type FakeEl = {
  tag: string;
  attrs: Record<string, string>;
  children: FakeEl[];
  setAttribute(k: string, v: string): void;
  append(c: FakeEl): void;
};
const el = (tag: string): FakeEl => ({
  tag,
  attrs: {},
  children: [],
  setAttribute(k, v) {
    this.attrs[k] = v;
  },
  append(c) {
    this.children.push(c);
  },
});

const g = globalThis as { document?: unknown };
const prevDocument = g.document;
g.document = { createElementNS: (_ns: string, tag: string) => el(tag) };
afterAll(() => {
  if (prevDocument === undefined) delete g.document;
  else g.document = prevDocument;
});

function mark(os: string): { svg: FakeEl; path: FakeEl } {
  const svg = distroIcon(os) as unknown as FakeEl;
  // All attributes: a mark has the page's color, never one of its brand.
  expect(svg.tag).toBe("svg");
  expect(svg.attrs).toEqual({ viewBox: "0 0 24 24", class: "distro", "aria-hidden": "true" });
  expect(svg.children).toHaveLength(1);
  const path = defined(svg.children[0]);
  expect(path.tag).toBe("path");
  expect(path.attrs).toEqual({ d: expect.any(String) as string, fill: "var(--dim)" });
  expect(defined(path.attrs.d).length).toBeGreaterThan(20);
  return { svg, path };
}

test("each known system has a mark of its own, and any other name gets the Linux mark", () => {
  const named: [string, string][] = [
    ["Ubuntu 24.04.1 LTS", "Ubuntu"],
    ["Debian GNU/Linux 12 (bookworm)", "Debian"],
    ["Fedora Linux 40 (Workstation Edition)", "Fedora"],
    ["Arch Linux", "Arch"],
    ["Alpine Linux v3.20", "Alpine"],
    ["NixOS 24.05 (Uakari)", "NixOS"],
    ["Rocky Linux release 9.4 (Blue Onyx)", "Rocky"],
    ["AlmaLinux release 9.4 (Electric Cheetah)", "AlmaLinux"],
    ["CentOS Linux release 7.9.2009 (Core)", "CentOS"],
    ["openSUSE Leap 15.6", "openSUSE"],
    ["openSUSE Tumbleweed", "openSUSE"],
    ["SLES 15 SP6", "fallback"], // no pattern matches "SLES"; adding one changes this line
    ["SUSE Linux Enterprise Server 15", "SUSE"],
    ["Red Hat Enterprise Linux release 9.4 (Plow)", "Red Hat"],
    ["RHEL 9.4", "Red Hat"],
    ["Gentoo/Linux", "Gentoo"],
    ["Plan 9 from User Space", "fallback"],
    ["", "fallback"],
  ];
  const marks = new Map<string, Set<string>>();
  for (const [os, family] of named) marks.set(family, (marks.get(family) ?? new Set()).add(defined(mark(os).path.attrs.d)));
  // One mark in each family, and no mark in two of them: a dropped pattern or another order puts two families on one.
  for (const [family, drawn] of marks) expect(drawn.size, family).toBe(1);
  expect(new Set([...marks.values()].flatMap((drawn) => [...drawn])).size).toBe(marks.size);
});

test("openSUSE is told from SUSE in any spelling", () => {
  // The pattern for SUSE matches both names, so openSUSE stands before it in the table.
  const openSuse = mark("openSUSE Leap 15.6").path.attrs.d;
  const suse = mark("SUSE Linux Enterprise Server 15").path.attrs.d;
  expect(openSuse).not.toBe(suse);
  expect(mark("opensuse leap").path.attrs.d).toBe(openSuse);
  expect(mark("OPENSUSE TUMBLEWEED").path.attrs.d).toBe(openSuse);
  expect(mark("suse linux").path.attrs.d).toBe(suse);
  // The Linux mark is neither of the two.
  const fallback = mark("FreeBSD 14.1").path.attrs.d;
  expect(fallback).not.toBe(openSuse);
  expect(fallback).not.toBe(suse);
});

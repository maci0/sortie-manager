import { afterAll, expect, test } from "bun:test";
import { distroIcon } from "../web/distro.ts";

// Goal: pin distroIcon's observable behaviour (which mark, which fill, which
// SVG attrs) rather than its source text. The old dashboard.test.ts check
// (`not.toMatch(/hex:/)` + `toContain("var(--dim)")`) passes even if the
// table is reordered (openSUSE shadowed by SUSE), a pattern is dropped (every
// OS gets the Linux fallback), or the fill is applied to the wrong element —
// each of those is a wrong mark on screen with a green suite.
// Method: a minimal fake DOM capturing createElementNS/setAttribute/append,
// so the real exported function runs unmocked and only the DOM surface it
// touches is faked. Bun has no document, and web/ code never imports src/.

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
  expect(svg.tag).toBe("svg");
  expect(svg.attrs.viewBox).toBe("0 0 24 24");
  expect(svg.attrs.class).toBe("distro");
  expect(svg.attrs["aria-hidden"]).toBe("true");
  expect(svg.children).toHaveLength(1);
  const path = svg.children[0]!;
  expect(path.tag).toBe("path");
  expect(path.attrs.fill).toBe("var(--dim)");
  expect(path.attrs.d!.length).toBeGreaterThan(20);
  return { svg, path };
}

test("distroIcon gives each known OS its own mark, openSUSE before SUSE, Linux as fallback", () => {
  // Distinctness is the behaviour: a dropped pattern or a reordered table
  // collapses two of these onto one mark and fails here even though the
  // source-text checks stay green.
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
    ["SLES 15 SP6", "fallback"], // no pattern matches "SLES": Linux fallback, pinned so adding one is a deliberate change
    ["SUSE Linux Enterprise Server 15", "SUSE"],
    ["Red Hat Enterprise Linux release 9.4 (Plow)", "Red Hat"],
    ["RHEL 9.4", "Red Hat"],
    ["Gentoo/Linux", "Gentoo"],
    ["Plan 9 from User Space", "fallback"],
    ["", "fallback"],
  ];
  const byMark = new Map<string, string[]>();
  for (const [os, want] of named) {
    const { path } = mark(os);
    const got = byMark.get(path.attrs.d!) ?? [];
    got.push(`${want}:${os}`);
    byMark.set(path.attrs.d!, got);
  }
  // Each OS must land on its own want-group's mark, never another family's:
  // grouping by the received mark and asking whether the OS's own entry is in
  // it is tautological (it always is), so a dropped pattern that collapses,
  // say, Rocky onto the fallback would pass. Compare against the mark the
  // want-group's first member received — a collapse then mismatches.
  const wantMark = new Map<string, string>();
  for (const [path, hits] of byMark) {
    for (const h of hits) wantMark.set(h.split(":")[0]!, path);
  }
  for (const [os, want] of named) {
    expect(mark(os).path.attrs.d, os).toBe(wantMark.get(want));
  }
  // One distinct mark per want-group: two families collapsing onto one path
  // (Ubuntu onto Debian, not just onto the fallback) shrinks byMark.size.
  expect(byMark.size, "distinct marks").toBe(new Set(named.map(([, w]) => w)).size);
  const fallbackMarks = [...byMark.entries()].filter(([, hits]) => hits.every((h) => h.startsWith("fallback:")));
  expect(fallbackMarks).toHaveLength(1);
  // openSUSE must not collapse onto the SUSE mark (table order: openSUSE first).
  const openSuse = mark("openSUSE Leap 15.6").path.attrs.d;
  const suse = mark("SUSE Linux Enterprise Server 15").path.attrs.d;
  expect(openSuse).not.toBe(suse);
  const linux = mark("Plan 9 from User Space").path.attrs.d;
  expect(linux).not.toBe(openSuse);
  expect(linux).not.toBe(suse);
});

// The two order-sensitive pairs, pinned directly (the loop above proves
// distinctness; these name the exact inputs a reorder would break).
test("distroIcon tries openSUSE before SUSE and keeps the Linux fallback last", () => {
  const openSuse = mark("openSUSE Leap 15.6").path.attrs.d;
  const suse = mark("SUSE Linux Enterprise Server 15").path.attrs.d;
  expect(openSuse).not.toBe(suse);
  // A lowercase/uppercase variant still resolves to the same family mark.
  expect(mark("opensuse leap").path.attrs.d).toBe(openSuse);
  expect(mark("OPENSUSE TUMBLEWEED").path.attrs.d).toBe(openSuse);
  expect(mark("suse linux").path.attrs.d).toBe(suse);
  // Unknown OS text gets the one fallback mark, distinct from both SUSE marks.
  const fallback = mark("FreeBSD 14.1").path.attrs.d;
  expect(fallback).not.toBe(openSuse);
  expect(fallback).not.toBe(suse);
});

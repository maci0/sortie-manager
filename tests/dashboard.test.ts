import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { sessionAges } from "../web/insights.ts";
import { profileFocus } from "../web/profile-views.ts";
import { breakdown, head, natural, compareCreated } from "../web/dashboard.ts";

const fleet = [
  { machine: "running", backend: "grok" },
  { machine: "failed", backend: "grok" },
  { machine: "refused", backend: "grok" },
  { machine: "unknown", backend: "ssh" },
  { machine: "stopped", backend: "ssh" },
  { machine: "running", backend: "agy" },
];

test("breakdown counts machines and states per key, largest group first", () => {
  expect(breakdown(fleet, (i) => i.backend)).toEqual([
    { key: "grok", total: 3, lamps: { running: 1, caution: 0, failed: 2, idle: 0 } },
    { key: "ssh", total: 2, lamps: { running: 0, caution: 1, failed: 0, idle: 1 } },
    { key: "agy", total: 1, lamps: { running: 1, caution: 0, failed: 0, idle: 0 } },
  ]);
  expect(breakdown([], () => "x")).toEqual([]);
});

test("head keeps the first rows and counts what it left out", () => {
  const rows = breakdown(fleet, (i) => i.backend);
  expect(head(rows, 1)).toEqual({ shown: [rows[0]!], restGroups: 2, restMachines: 3 });
  expect(head(rows, 9)).toEqual({ shown: rows, restGroups: 0, restMachines: 0 });
  // Boundaries a caller passing the dashboard row cap (DASH_ROWS) can hit on an empty fleet:
  // keeping 0 rows reports every group as rest, and a negative keep must not slice from the end.
  expect(head(rows, 0)).toEqual({ shown: [], restGroups: 3, restMachines: 6 });
  expect(head(rows, -1)).toEqual({ shown: [], restGroups: 3, restMachines: 6 });
  expect(head([], 6)).toEqual({ shown: [], restGroups: 0, restMachines: 0 });
});

test("breakdown folds NFC/NFD spellings of one key into one group", () => {
  const nfc = "caf\u00e9";
  const nfd = "cafe\u0301";
  expect(breakdown([{ machine: "running", backend: nfd }, { machine: "failed", backend: nfc }], (i) => i.backend)).toEqual([
    { key: nfc, total: 2, lamps: { running: 1, caution: 0, failed: 1, idle: 0 } },
  ]);
});

test("distro marks carry no foreign brand colour", () => {
  const src = readFileSync("web/distro.ts", "utf8");
  expect(src).not.toMatch(/hex:/);
  expect(src).toContain("var(--dim)");
});

test("numeric names and chronological sorting keep unknown dates last", () => {
  expect(["node-10", "node-2", "Node-1"].sort(natural)).toEqual(["Node-1", "node-2", "node-10"]);
  const earlier = "2026-12-12T08:00:00+08:00";
  const later = "2026-12-12T01:00:00Z";
  const dates = ["unknown", later, earlier];
  expect([...dates].sort(compareCreated)).toEqual([earlier, later, "unknown"]);
  expect([...dates].sort((a, b) => compareCreated(a, b, true))).toEqual([later, earlier, "unknown"]);
  expect(sessionAges(dates.map((created) => ({ created, machine: "running", profile: "shell" })), Date.parse(later))).toEqual([3600, 0]);
});

test("profile views cover the launch catalog and arbitrary script names", () => {
  const names = "shell devcontainer code-server jupyter gauntlet paseo docker buildkit playwright postgres redis ollama vllm ray ghrunner blender nomad k0s bench geekbench custom".split(" ");
  expect(new Set(names.map((name) => profileFocus(name).title)).size).toBe(names.length);
  expect(profileFocus("__proto__")).toEqual(profileFocus("custom"));
});

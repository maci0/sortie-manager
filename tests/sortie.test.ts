import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSortieError, sortieJSON } from "../src/sortie.ts";
import { SESSION_ID } from "../src/session.ts";

test("parseSortieError takes the last JSON error line, past earlier { progress and trailing noise", () => {
  expect(parseSortieError('{"error":{"kind":"remote","message":"machine did not answer"}}\n', 1)).toEqual({ ok: false, kind: "remote", message: "machine did not answer", exitCode: 1 });
  expect(parseSortieError('{progress\n{"error":{"kind":"usage","message":"invalid session id"}}\n', 2)).toEqual({ ok: false, kind: "usage", message: "invalid session id", exitCode: 2 });
  expect(parseSortieError('{"error":{"kind":"remote","message":"machine did not answer"}}\nreleasing\n', 1)).toEqual({ ok: false, kind: "remote", message: "machine did not answer", exitCode: 1 });
});

test("parseSortieError defaults a missing kind and keeps only the last 4096 stderr bytes without one", () => {
  expect(parseSortieError('{"error":{"message":"boom"}}\n', 3)).toEqual({ ok: false, kind: "error", message: "boom", exitCode: 3 });
  expect(parseSortieError("plain failure\n", 5)).toEqual({ ok: false, kind: "error", message: "plain failure", exitCode: 5 });
  expect(parseSortieError("", 7)).toEqual({ ok: false, kind: "error", message: "sortie exited 7", exitCode: 7 });
  const long = "a".repeat(5000) + "TAIL";
  const got = parseSortieError(long, 1);
  expect(got.message).toHaveLength(4096);
  expect(got.message.endsWith("TAIL")).toBe(true);
});

function fakeSortie(name: string, body: string): string {
  const dir = join(import.meta.dir, "..", ".scratch", "sortie-fake");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}
const cfgFor = (sortie: string) => ({ port: 0, sortie, intervalS: 2, profilesDir: "" });

test("sortieJSON reports a non-JSON or empty success as a protocol error, not a throw", async () => {
  const garbage = fakeSortie("garbage", "printf 'not json\\n'");
  expect(await sortieJSON(cfgFor(garbage), ["ls"])).toEqual({ ok: false, kind: "protocol", message: "sortie printed no JSON document: not json\n", exitCode: 0 });
  const empty = fakeSortie("empty", "exit 0");
  expect(await sortieJSON(cfgFor(empty), ["ls"])).toEqual({ ok: false, kind: "protocol", message: "sortie printed no JSON document: (empty output)", exitCode: 0 });
});

test("SESSION_ID accepts the legacy MMDD form and rejects near-miss ids", () => {
  expect(SESSION_ID.test("20261211-122115")).toBe(true);
  expect(SESSION_ID.test("1211-122115")).toBe(true);
  for (const bad of ["2026121-122115", "20261211-12215", "20261211-122115x", " 20261211-122115", "20261211-122115 ", "x;reboot", ""]) {
    expect(SESSION_ID.test(bad)).toBe(false);
  }
});

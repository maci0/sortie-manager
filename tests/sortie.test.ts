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

test("sortieJSON logs a non-usage failure once per opt-in call, not on success or usage", async () => {
  const seen: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    seen.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const failing = fakeSortie("fail1", "printf 'boom\n' >&2; exit 1");
    const usage = fakeSortie("usage1", "printf '{\"error\":{\"kind\":\"usage\",\"message\":\"bad arg\"}}\n' >&2; exit 2");
    const good = fakeSortie("good1", "printf '{\"items\":[]}\n'");
    expect((await sortieJSON(cfgFor(failing), ["ls"], undefined, { logFailure: true })).ok).toBe(false);
    expect((await sortieJSON(cfgFor(usage), ["ls"], undefined, { logFailure: true })).ok).toBe(false);
    expect((await sortieJSON(cfgFor(good), ["ls"], undefined, { logFailure: true })).ok).toBe(true);
    // Without the opt-in the same failure stays silent: other callers log their own line.
    expect((await sortieJSON(cfgFor(failing), ["ls"])).ok).toBe(false);
    const lines = seen.map((l) => JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>).filter((o) => o.msg === "sortie command failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.cmd).toBe("ls");
    expect(lines[0]?.kind).toBe("error");
    expect(lines[0]?.exitCode).toBe(1);
    expect(typeof lines[0]?.durationMs).toBe("number");
    expect(String(lines[0]?.error)).toContain("boom");
    // A frozen injected clock logs a 0 ms duration, not elapsed wall time.
    const frozenCfg = { ...cfgFor(failing), now: () => 42 };
    expect((await sortieJSON(frozenCfg, ["ls"], undefined, { logFailure: true })).ok).toBe(false);
    const frozenLines = seen.map((l) => JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>).filter((o) => o.msg === "sortie command failed");
    expect(frozenLines.at(-1)?.durationMs).toBe(0);
  } finally {
    process.stderr.write = orig;
  }
});

test("SESSION_ID accepts the legacy MMDD form and rejects near-miss ids", () => {
  expect(SESSION_ID.test("20261211-122115")).toBe(true);
  expect(SESSION_ID.test("1211-122115")).toBe(true);
  for (const bad of ["2026121-122115", "20261211-12215", "20261211-122115x", " 20261211-122115", "20261211-122115 ", "x;reboot", ""]) {
    expect(SESSION_ID.test(bad)).toBe(false);
  }
});

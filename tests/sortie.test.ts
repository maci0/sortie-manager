import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanDoctorReport, cleanLaunchResult, cleanLoneSurrogates, MAX_JSON_DEPTH, parseSortieError, sortieJSON, type SortieResult } from "../src/sortie.ts";
import { Registry } from "../src/registry.ts";
import { enterRequest, runInRequest } from "../src/requestctx.ts";
import { SESSION_ID } from "../src/session.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";

const protoKey = "__proto__";

test("parseSortieError takes the last JSON error line, past earlier { progress and trailing noise", () => {
  expect(parseSortieError('{"error":{"kind":"remote","message":"machine did not answer"}}\n', 1)).toEqual({ ok: false, kind: "remote", message: "machine did not answer", exitCode: 1 });
  expect(parseSortieError('{progress\n{"error":{"kind":"usage","message":"invalid session id"}}\n', 2)).toEqual({ ok: false, kind: "usage", message: "invalid session id", exitCode: 2 });
  expect(parseSortieError('{"error":{"kind":"remote","message":"machine did not answer"}}\nreleasing\n', 1)).toEqual({ ok: false, kind: "remote", message: "machine did not answer", exitCode: 1 });
});

test("parseSortieError defaults a missing kind and keeps only the last 4096 stderr bytes without one", () => {
  expect(parseSortieError('{"error":{"message":"boom"}}\n', 3)).toEqual({ ok: false, kind: "error", message: "boom", exitCode: 3 });
  expect(parseSortieError("plain failure\n", 5)).toEqual({ ok: false, kind: "error", message: "plain failure", exitCode: 5 });
  expect(parseSortieError("", 7)).toEqual({ ok: false, kind: "error", message: "sortie exited 7", exitCode: 7 });
  const long = `${"a".repeat(5000)}TAIL`;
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

test("sortieJSON reports a non-JSON or empty success as a protocol error", async () => {
  const garbage = fakeSortie("garbage", "printf 'not json\\n'");
  expect(await sortieJSON(cfgFor(garbage), ["ls"])).toEqual({ ok: false, kind: "protocol", message: 'sortie printed no JSON document (JSON Parse error: Unexpected identifier "not"): not json\n', exitCode: 0 });
  const empty = fakeSortie("empty", "exit 0");
  expect(await sortieJSON(cfgFor(empty), ["ls"])).toEqual({ ok: false, kind: "protocol", message: "sortie printed no JSON document (JSON Parse error: Unexpected EOF): (empty output)", exitCode: 0 });
});

test("sortieJSON logs a non-usage failure once per opt-in call, not on success or usage", async () => {
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const failing = fakeSortie("fail1", "printf 'boom\n' >&2; exit 1");
    const usage = fakeSortie("usage1", "printf '{\"error\":{\"kind\":\"usage\",\"message\":\"bad arg\"}}\n' >&2; exit 2");
    const good = fakeSortie("good1", "printf '{\"items\":[]}\n'");
    expect((await sortieJSON(cfgFor(failing), ["ls"], undefined, { logFailure: true })).ok).toBe(false);
    expect((await sortieJSON(cfgFor(usage), ["ls"], undefined, { logFailure: true })).ok).toBe(false);
    expect((await sortieJSON(cfgFor(good), ["ls"], undefined, { logFailure: true })).ok).toBe(true);
    // Without the option nothing is logged: other callers write their own line.
    expect((await sortieJSON(cfgFor(failing), ["ls"])).ok).toBe(false);
    const lines = seen.map((l) => JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>).filter((o) => o.msg === "sortie command failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.cmd).toBe("ls");
    expect(lines[0]?.kind).toBe("error");
    expect(lines[0]?.exitCode).toBe(1);
    expect(typeof lines[0]?.durationMs).toBe("number");
    expect(String(lines[0]?.error)).toContain("boom");
    // On a clock that stands still the duration is 0 ms.
    const frozenCfg = { ...cfgFor(failing), now: () => 42 };
    expect((await sortieJSON(frozenCfg, ["ls"], undefined, { logFailure: true })).ok).toBe(false);
    const frozenLines = seen.map((l) => JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>).filter((o) => o.msg === "sortie command failed");
    expect(frozenLines.at(-1)?.durationMs).toBe(0);
  } finally {
    restoreStderr();
  }
});

test("sortieJSON keeps what a successful command warned about, redacted, and nothing else it printed", async () => {
  const corrupt = "session 20261224-020202 is corrupt: bad rendezvous";
  const warned = fakeSortie("warned", `printf '%s\\n' '==> reading' 'warning: ${corrupt}' 'warning: https://u:hunter2supersecret@host/x' 'no warning: here' >&2; printf '{"items":[]}'`);
  expect(await sortieJSON(cfgFor(warned), ["ls"])).toEqual({ ok: true, data: { items: [] }, warnings: [corrupt, "https://u:[redacted]@host/x"] });
  const quiet = fakeSortie("unwarned", `printf '==> done\\n' >&2; printf '{"items":[]}'`);
  expect(await sortieJSON(cfgFor(quiet), ["ls"])).toEqual({ ok: true, data: { items: [] } });
});

test("sortieJSON replaces lone surrogates from JSON escapes before they reach the wire", async () => {
  const lone = fakeSortie("lone1", "printf '%s' '{\"repo\":\"\\ud800x\",\"\u00e9\":[\"ok\",\"\\udc00\"]}'");
  const r = await sortieJSON(cfgFor(lone), ["ls"]);
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(r.data).toEqual({ repo: "\ufffdx", "\u00e9": ["ok", "\ufffd"] });
  // The value encodes as UTF-8 again.
  expect(new TextDecoder("utf-8", { fatal: true }).decode(new TextEncoder().encode(JSON.stringify(r.data)))).toBe(JSON.stringify({ repo: "\ufffdx", "\u00e9": ["ok", "\ufffd"] }));
  expect(parseSortieError('{"error":{"kind":"\\ud800","message":"bad \\ud800"}}\n', 1)).toEqual({ ok: false, kind: "\ufffd", message: "bad \ufffd", exitCode: 1 });
});

test("cleanLaunchResult drops the path from a spawn failure, redacts credentials and leaves a success as it is", () => {
  // The page must see neither the path of the binary (cannot run
  // /opt/private/bin/sortie: ...) nor a credential from the failure text.
  // tests/server.test.ts reaches this only through a launch.
  const spawnErr: SortieResult = { ok: false, kind: "spawn", message: "cannot run /opt/private/bin/sortie: ENOENT --token hunter2supersecret", exitCode: -1 };
  expect(cleanLaunchResult(spawnErr)).toEqual({ ok: false, kind: "spawn", message: "cannot run sortie", exitCode: -1 });
  const remoteErr: SortieResult = { ok: false, kind: "remote", message: "failed --token hunter2supersecret while dialing", exitCode: 255, stdout: "kept" };
  const cleaned = cleanLaunchResult(remoteErr);
  expect(cleaned).toEqual({ ok: false, kind: "remote", message: "failed --token [redacted] while dialing", exitCode: 255, stdout: "kept" });
  expect(JSON.stringify(cleaned)).not.toContain("hunter2supersecret");
  // A success is the same object.
  const ok: SortieResult = { ok: true, data: { token: "hunter2supersecret" } };
  expect(cleanLaunchResult(ok)).toBe(ok);
  // Another kind of failure that starts with the same words keeps its text.
  expect(cleanLaunchResult({ ok: false, kind: "error", message: "cannot run --token hunter2supersecret", exitCode: 1 })).toEqual({
    ok: false,
    kind: "error",
    message: "cannot run --token [redacted]",
    exitCode: 1,
  });
});

test("cleanLoneSurrogates replaces lone halves in keys and values at any depth", () => {
  // sortieJSON calls it only when the text may hold a lone escape. A nested key
  // or value that it missed would be sent as invalid UTF-8.
  expect(cleanLoneSurrogates({ "\ud800k": ["v\udc00", 42, null, true, { x: "\ud800" }] })).toEqual({ "\ufffdk": ["v\ufffd", 42, null, true, { x: "\ufffd" }] });
  expect(cleanLoneSurrogates("ok")).toBe("ok");
  expect(cleanLoneSurrogates("\ud800")).toBe("\ufffd");
  expect(cleanLoneSurrogates(7)).toBe(7);
  expect(cleanLoneSurrogates(null)).toBeNull();
  expect(cleanLoneSurrogates([])).toEqual([]);
  expect(cleanLoneSurrogates({})).toEqual({});
  // A valid pair is one character and stays.
  expect(cleanLoneSurrogates({ emoji: "\u{1f600}" })).toEqual({ emoji: "\u{1f600}" });
});

test("the JSON tree walks keep a __proto__ key as data instead of setting the prototype", () => {
  const doc = JSON.parse('{"__proto__":{"polluted":1},"a":"\\ud800x"}') as Record<string, unknown>;
  const cleaned = cleanLoneSurrogates(doc) as Record<string, unknown>;
  expect(Object.keys(cleaned)).toEqual(["__proto__", "a"]);
  expect(cleaned[protoKey]).toEqual({ polluted: 1 });
  expect(Object.getPrototypeOf(cleaned)).toBe(Object.prototype);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  expect(JSON.stringify(cleaned)).toBe('{"__proto__":{"polluted":1},"a":"\ufffdx"}');
  const doctor = cleanDoctorReport(JSON.parse('{"__proto__":"--token hunter2"}') as Record<string, unknown>) as Record<string, unknown>;
  expect(Object.keys(doctor)).toEqual(["__proto__"]);
  expect(doctor[protoKey]).toBe("--token [redacted]");
  expect(JSON.stringify(doctor)).toBe('{"__proto__":"--token [redacted]"}');
});

test("sortieJSON refuses a document nested past MAX_JSON_DEPTH as a protocol error", async () => {
  const at = fakeSortie("deep-at", `python3 -c "import sys; d=${MAX_JSON_DEPTH}; sys.stdout.write(chr(91)*d + chr(34)+'x'+chr(34) + chr(93)*d)"`);
  const past = fakeSortie("deep-past", `python3 -c "import sys; d=${MAX_JSON_DEPTH + 1}; sys.stdout.write(chr(91)*d + chr(34)+'x'+chr(34) + chr(93)*d)"`);
  expect((await sortieJSON(cfgFor(at), ["ls"])).ok).toBe(true);
  expect(await sortieJSON(cfgFor(past), ["ls"])).toMatchObject({ ok: false, kind: "protocol" });
});

test("SESSION_ID accepts the older form without the year and rejects ids that are nearly right", () => {
  expect(SESSION_ID.test("20261211-122115")).toBe(true);
  expect(SESSION_ID.test("1211-122115")).toBe(true);
  for (const bad of ["2026121-122115", "20261211-12215", "20261211-122115x", " 20261211-122115", "20261211-122115 ", "x;reboot", ""]) {
    expect(SESSION_ID.test(bad)).toBe(false);
  }
});

test("sortieJSON stamps the caller's rid on its failure line and counts the call in the registry", async () => {
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const failing = fakeSortie("failrid", "printf 'boom\n' >&2; exit 1");
    const reg = new Registry();
    const r = await runInRequest("rid-pivot-1", reg, async () => sortieJSON(cfgFor(failing), ["ls"], undefined, { logFailure: true }));
    expect(r.ok).toBe(false);
    const lines = seen.map((l) => JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>).filter((o) => o.msg === "sortie command failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.rid).toBe("rid-pivot-1");
    // An empty rid counts as none, so the line has no rid field.
    seen.length = 0;
    enterRequest("", null);
    await runInRequest("", reg, async () => { await sortieJSON(cfgFor(failing), ["ls"], undefined, { logFailure: true }); });
    const bare = seen.map((l) => JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>).filter((o) => o.msg === "sortie command failed");
    expect(bare).toHaveLength(1);
    expect(bare[0]?.rid).toBeUndefined();
    // Both failures are counted as ls/error, a success as ok, a missing binary as spawn.
    const good = fakeSortie("goodrid", "printf '{\"items\":[]}\n'");
    await runInRequest("", reg, async () => {
      expect((await sortieJSON(cfgFor(good), ["ls"])).ok).toBe(true);
      expect((await sortieJSON(cfgFor("/nonexistent-sortie-rid"), ["ls"])).ok).toBe(false);
    });
    const mlines: string[] = [];
    reg.renderInto(mlines);
    const text = mlines.join("\n");
    expect(text).toContain('sortie_manager_sortie_commands_total{cmd="ls",outcome="error"} 2');
    expect(text).toContain('sortie_manager_sortie_commands_total{cmd="ls",outcome="ok"} 1');
    expect(text).toContain('sortie_manager_sortie_commands_total{cmd="ls",outcome="spawn"} 1');
    expect(text).toContain('sortie_manager_sortie_command_duration_seconds_count{cmd="ls"} 4');
    // launchArgv puts `--backend=…` before `run`; the call is counted under `run`, not under `other`.
    await runInRequest("", reg, async () => {
      expect((await sortieJSON(cfgFor(good), ["--backend=grok", "run", "gauntlet"])).ok).toBe(true);
      expect((await sortieJSON(cfgFor(good), ["--backend=grok", "--provider=p", "run"])).ok).toBe(true);
    });
    const flagged: string[] = [];
    reg.renderInto(flagged);
    expect(flagged.join("\n")).toContain('sortie_manager_sortie_commands_total{cmd="run",outcome="ok"} 2');
    expect(flagged.join("\n")).not.toContain('sortie_manager_sortie_commands_total{cmd="other"');
  } finally {
    restoreStderr();
  }
});

const SECRET = "hunter2secret-value";
/** A fake sortie printing `text` on `stream` and exiting `code`; the text comes from a file, so its bytes are exact. */
function printing(name: string, stream: "stdout" | "stderr", text: string, code: number): string {
  const path = fakeSortie(name, `cat "$0.txt"${stream === "stderr" ? " >&2" : ""}; exit ${code}`);
  writeFileSync(`${path}.txt`, text);
  return path;
}

test("a cut through a credential in long stderr never leaves its value in the message, wherever it falls", async () => {
  // The kept tail starts just past `--token `.
  const text = `start\nssh --token ${SECRET} ${"y ".repeat(4096)}`.slice(0, 18 + 4096);
  expect(text.slice(-4096).startsWith(SECRET)).toBe(true);
  const r = await sortieJSON(cfgFor(printing("cut-stderr", "stderr", text, 1)), ["ls"]);
  expect(r.ok ? "" : r.message).toEndWith(" y y");
  expect(JSON.stringify(r)).not.toContain("secret-value");
  for (const shape of [`--token ${SECRET} `, `password : "${SECRET}" `, `Authorization: Basic ${SECRET} `, `https://me:${SECRET}@host `]) {
    for (let at = 0; at <= shape.length; at++) {
      const { message } = parseSortieError(`${"x ".repeat(6000)}${shape}${"y".repeat(4096 - at)}`, 1);
      expect(message, `${shape} cut at ${at}`).not.toContain("secret-value");
      expect(message).toEndWith("yyyy");
    }
  }
  // The name is further back than the redaction reads: the value is dropped, also when masking shortens what
  // follows.
  const far = parseSortieError(`--token ${SECRET} --key ${"k".repeat(5000)} ${"z".repeat(8192 - 5000 - SECRET.length - 8)}`, 1);
  expect(far.message).not.toContain("secret-value");
  // With nothing to mask the tail keeps its full length.
  expect(parseSortieError(`${"a".repeat(20_000)}TAIL`, 1).message).toBe(`${"a".repeat(4092)}TAIL`);
});

test("the failure log and the stdout preview mask a credential their cut would split", async () => {
  const { lines, restore } = captureStderr();
  try {
    const message = `ssh --token ${SECRET} ${"y".repeat(1000 - SECRET.length - 1)}`;
    const failing = printing("cut-log", "stderr", JSON.stringify({ error: { kind: "remote", message } }), 1);
    expect((await sortieJSON(cfgFor(failing), ["ls"], undefined, { logFailure: true })).ok).toBe(false);
  } finally {
    restore();
  }
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("yyyy");
  expect(lines[0]).not.toContain("secret-value");
  // The preview of 200 characters ends before the `@` that marks a URL password.
  const url = `${"n".repeat(200 - 11 - SECRET.length)}\nhttps://m:${SECRET}@host/repo is not json\n`;
  const r = await sortieJSON(cfgFor(printing("cut-stdout", "stdout", url, 0)), ["ls"]);
  expect(r.ok ? "" : r.message).toContain("nnnn\nhttps://m:");
  expect(JSON.stringify(cleanLaunchResult(r))).not.toContain("secret-value");
});

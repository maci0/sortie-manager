import { expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readArtifacts } from "../src/artifacts.ts";
import { startServer } from "../src/server.ts";

test("artifact browsing is authenticated, scoped to one session and bounded", async () => {
  const id = "20261212-120000";
  const home = mkdtempSync(join(tmpdir(), "sortie-artifacts-"));
  const root = join(home, ".sortie", id, "artifacts");
  const sortie = join(home, "sortie");
  const name = "nested/$(touch SHOULD-NOT-EXIST).txt";
  const secret = join(home, ".sortie", id, "env");
  mkdirSync(join(root, "nested"), { recursive: true });
  writeFileSync(secret, "private");
  writeFileSync(join(root, name), `TOKEN=hidden\n${"x".repeat(32768)}`);
  writeFileSync(join(root, "blob"), new Uint8Array([0, 255, 2]));
  writeFileSync(join(root, "large"), "");
  truncateSync(join(root, "large"), 4 * 1024 * 1024 + 1);
  symlinkSync(secret, join(root, "symlink"));
  symlinkSync(join(home, ".sortie", id), join(root, "escape"));
  linkSync(secret, join(root, "hardlink"));
  writeFileSync(sortie, `#!/usr/bin/env bun
const [op, id, sep, script] = process.argv.slice(2);
if (op !== "ssh" || id !== ${JSON.stringify(id)} || sep !== "--" || !script) process.exit(2);
const child = Bun.spawn(["sh", "-c", script], {
  env: { ...process.env, HOME: ${JSON.stringify(home)} }, stdin: "inherit", stdout: "inherit", stderr: "inherit",
});
process.exit(await child.exited);
`, { mode: 0o700 });
  const server = startServer({ port: 0, sortie, intervalS: 2, profilesDir: home },
    { version: "test", profiles: ["shell"], backends: ["ssh"] }, "test-token");
  const base = `http://127.0.0.1:${server.port}/api/sessions/${id}/artifacts`;
  function get(mode: string, path?: string) {
    return fetch(`${base}?${new URLSearchParams({ mode, ...(path ? { path } : {}) })}`,
      { headers: { cookie: "sortie_manager=test-token" } });
  }
  try {
    expect((await fetch(base)).status).toBe(401);
    const list = await get("list");
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ entries: [
      { path: "blob", size: 3 }, { path: "large", size: 4194305 }, { path: name },
    ], truncated: false });
    expect(await (await get("preview", name)).json()).toEqual({ text: "TOKEN=[redacted]\n", truncated: true });
    for (const bad of ["../env", "/etc/passwd", "nested/../blob"]) expect((await get("download", bad)).status).toBe(400);
    for (const missing of ["symlink", "escape/env", "hardlink"]) expect((await get("download", missing)).status).toBe(404);
    // URLSearchParams turns a lone surrogate into U+FFFD, so over HTTP the path names the
    // file with that literal character (missing here, hence 404; a real file of that name
    // would open). A caller in the process that passes the unpaired half is refused
    // before any probe.
    expect((await get("download", "bad\udcff-name")).status).toBe(404);
    expect((await get("preview", "blob")).status).toBe(415);
    expect((await get("download", "large")).status).toBe(413);
    const raw = await get("download", "blob");
    expect(raw.headers.get("content-disposition")).toBe("attachment; filename=\"blob\"; filename*=UTF-8''blob");
    // The display cap of 100 units would split the surrogate pair of this name:
    // `encodeURIComponent` throws on a lone half, and the download answered 500.
    // headChars drops the pair.
    const astral = `${"a".repeat(99)}\u{1F600}\u{1F600}`;
    writeFileSync(join(root, astral), new Uint8Array([1, 2]));
    const rawAstral = await get("download", astral);
    expect(rawAstral.status).toBe(200);
    expect(rawAstral.headers.get("content-disposition")).toBe(`attachment; filename="${"a".repeat(99)}"; filename*=UTF-8''${"a".repeat(99)}`);
    expect(new Uint8Array(await rawAstral.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
    // Downloads carry the page's CSP too: `default-src 'none'` keeps an HTML or SVG
    // file inert even in a browser that ignores the disposition.
    expect(raw.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(raw.headers.get("cache-control")).toBe("no-store");
    expect(raw.headers.get("content-type")).toBe("application/octet-stream");
    expect(new Uint8Array(await raw.arrayBuffer())).toEqual(new Uint8Array([0, 255, 2]));
  } finally {
    server.stopAll();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a truncated preview with no newline in the first chunk still shows its head, not empty text", async () => {
  // The reader returns the first 32 KiB with `truncated: true`, and the preview ends at
  // the last newline so that no split line shows. A chunk that is one long line (a
  // minified file, a JSON blob) has no newline and once previewed as empty text; now it
  // shows the head, cut at a UTF-8 boundary.
  const longLine = async () => ({ out: JSON.stringify({ data: Buffer.from("x".repeat(32 * 1024)).toString("base64"), truncated: true }), code: 0 });
  const result = await readArtifacts("20261212-120000", new URLSearchParams("mode=preview&path=big.txt"), longLine);
  expect(result).toEqual({ text: "x".repeat(32 * 1024), truncated: true });
});

test("a bad session id is refused before any probe runs, never spliced into the reader script", async () => {
  // `readArtifacts` puts `id` into the argv of the remote python reader, and
  // only the SESSION_ID check stands between a caller's id and that shell. The
  // other tests all use a valid id and would pass without it. Checked are the
  // refusal (400) and that no probe, so no SSH, runs.
  let calls = 0;
  const probe = async () => {
    calls++;
    return { out: JSON.stringify({ entries: [], truncated: false }), code: 0 };
  };
  for (const bad of ["x;rm -rf ~", "$(id)", "--help", "20261211-122115x", "../etc", "", "20261211-122115\nid"]) {
    expect(await readArtifacts(bad, new URLSearchParams("mode=list"), probe), JSON.stringify(bad)).toEqual({ error: "Invalid artifact selection", status: 400 });
    expect(await readArtifacts(bad, new URLSearchParams("mode=preview&path=ok.txt"), probe), JSON.stringify(bad)).toEqual({ error: "Invalid artifact selection", status: 400 });
  }
  expect(calls).toBe(0);
  // The valid id reaches the probe exactly once.
  expect(await readArtifacts("20261212-120000", new URLSearchParams("mode=list"), probe)).toEqual({ entries: [], truncated: false });
  expect(calls).toBe(1);
});

test("an artifact preview shows every line after a terminal title that never ends, or text encoded twice", async () => {
  const show = async (text: string) => {
    const out = JSON.stringify({ data: Buffer.from(text).toString("base64"), truncated: false });
    return readArtifacts("20261212-120000", new URLSearchParams("mode=preview&path=run.txt"), async () => ({ out, code: 0 }));
  };
  expect(await show("one\n\x1b]0;title\ntwo\n\x1b[31mthree\x1b[0m\n")).toEqual({ text: "one\n\ntwo\nthree\n", truncated: false });
  // A closing quote encoded twice holds U+009D, the 8-bit opener of a title.
  expect(await show("\u00e2\u0080\u009dsaid\ntwo\n")).toEqual({ text: "\u00e2said\ntwo\n", truncated: false });
  // Escape sequences still go before redaction.
  expect(await show("password\x1b[0m=hunter2\n")).toEqual({ text: "password=[redacted]\n", truncated: false });
});

test("artifact listings keep a literal U+FFFD filename: a genuine character, not a mangled byte", async () => {
  // Bytes EF BF BD on disk decode to U+FFFD and survive the reader's fsencode; only the
  // surrogateescape halves of invalid bytes cannot be represented. Dropping the character
  // hid a legal file and refused its preview and download.
  const probe = async () => ({ out: JSON.stringify({ entries: [
    { path: "repl\ufffd.txt", size: 3 }, { path: "good.txt", size: 3 },
  ], truncated: false }), code: 0 });
  const result = await readArtifacts("20261212-120000", new URLSearchParams("mode=list"), probe);
  if (!("entries" in result)) throw new Error("expected a listing");
  expect(result.entries).toEqual([{ path: "repl\ufffd.txt", size: 3 }, { path: "good.txt", size: 3 }]);
});

test("artifact listings drop lone-surrogate paths instead of echoing them to the wire", async () => {
  // A `\udcXX` escape (a byte of a file name that is not UTF-8) is not U+FFFD and passed the
  // control-character filter; `validPath` rejects unpaired halves.
  const probe = async () => ({ out: JSON.stringify({ entries: [
    { path: "good.txt", size: 3 }, { path: "bad\udcff-name.txt", size: 3 },
  ], truncated: false }), code: 0 });
  const result = await readArtifacts("20261212-120000", new URLSearchParams("mode=list"), probe);
  if (!("entries" in result)) throw new Error("expected a listing");
  expect(result.entries).toEqual([{ path: "good.txt", size: 3 }]);
});

test("artifacts are listed by a Python whose scandir takes no descriptor (3.6, RHEL 8)", async () => {
  const id = "20261212-120000";
  const home = mkdtempSync(join(tmpdir(), "artifacts-old-python-"));
  try {
    mkdirSync(join(home, ".sortie", id, "artifacts", "nested"), { recursive: true });
    writeFileSync(join(home, ".sortie", id, "artifacts", "nested", "log.txt"), "abc");
    const old = `def paths_only(path="."):\n    if isinstance(path, int):\n        raise TypeError("scandir: path should be string, bytes, os.PathLike or None, not int")\n    return real_scandir(path)\nreal_scandir = os.scandir\nos.scandir = paths_only\ndirectory = os.O_RDONLY`;
    const result = await readArtifacts(id, new URLSearchParams("mode=list"), async (script, input) => {
      expect(script.split("directory = os.O_RDONLY")).toHaveLength(2);
      const p = Bun.spawn(["sh", "-c", script.replace("directory = os.O_RDONLY", old)], { env: { HOME: home, PATH: process.env.PATH ?? "" }, stdin: new Blob([input]), stdout: "pipe", stderr: "inherit" });
      return { out: await new Response(p.stdout).text(), code: await p.exited };
    });
    expect(result).toEqual({ entries: [{ path: "nested/log.txt", size: 3 }], truncated: false });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("artifacts are listed where ~/.sortie is a link to another disk, not where the session is one", async () => {
  const id = "20261212-120000";
  const linked = "20261212-130000";
  const home = mkdtempSync(join(tmpdir(), "artifacts-linked-"));
  const list = (session: string) => readArtifacts(session, new URLSearchParams("mode=list"), async (script, input) => {
    const p = Bun.spawn(["sh", "-c", script], { env: { HOME: home, PATH: process.env.PATH ?? "" }, stdin: new Blob([input]), stdout: "pipe", stderr: "inherit" });
    return { out: await new Response(p.stdout).text(), code: await p.exited };
  });
  try {
    mkdirSync(join(home, "disk", id, "artifacts"), { recursive: true });
    writeFileSync(join(home, "disk", id, "artifacts", "report.txt"), "done");
    symlinkSync(join(home, "disk", id), join(home, "disk", linked));
    symlinkSync(join(home, "disk"), join(home, ".sortie"));
    expect(await list(id)).toEqual({ entries: [{ path: "report.txt", size: 4 }], truncated: false });
    expect(await list(linked)).toMatchObject({ status: 404 });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("artifact probe failures carry the bound rid so the response pivots to the log line", async () => {
  const { captureStderr } = await import("./fixtures/capture-stderr.ts");
  const { runInRequest } = await import("../src/requestctx.ts");
  const probe = async () => ({ out: "", err: "ssh died", code: 255 });
  const { lines: seen, restore } = captureStderr();
  try {
    await runInRequest("rid-artifacts-1", null, async () => {
      const result = await readArtifacts("20261212-120000", new URLSearchParams("mode=list"), probe);
      expect(result).toMatchObject({ status: 502 });
    });
  } finally { restore(); }
  const objs = seen.flatMap((l) => l.trim().split("\n")).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } });
  const failed = objs.find((o) => o.msg === "artifact probe failed");
  expect(failed?.rid).toBe("rid-artifacts-1");
  expect(failed?.id).toBe("20261212-120000");
  expect(failed?.exitCode).toBe(255);
});

test("artifact preview/download resolve the other normalization spelling on a byte-exact filesystem", async () => {
  // The browser sends the path as typed or in NFC, and a Linux machine that holds
  // the NFD spelling answered 404 for a listed file. The reader tries each
  // component as given, then NFC, then NFD, so either form on disk opens.
  const id = "20261212-120000";
  const home = mkdtempSync(join(tmpdir(), "sortie-artifacts-nfd-"));
  const root = join(home, ".sortie", id, "artifacts");
  const sortie = join(home, "sortie");
  const nfdFile = "cafe\u0301.txt";
  const dirNfd = "dossier-\u0301";
  mkdirSync(join(root, dirNfd), { recursive: true });
  writeFileSync(join(root, dirNfd, nfdFile), "bonjour\n");
  writeFileSync(join(root, "caf\u00e9.txt"), "nfc-file\n"); // NFC on disk
  writeFileSync(sortie, `#!/usr/bin/env bun
const [op, id, sep, script] = process.argv.slice(2);
if (op !== "ssh" || id !== ${JSON.stringify(id)} || sep !== "--" || !script) process.exit(2);
const child = Bun.spawn(["sh", "-c", script], {
  env: { ...process.env, HOME: ${JSON.stringify(home)} }, stdin: "inherit", stdout: "inherit", stderr: "inherit",
});
process.exit(await child.exited);
`, { mode: 0o700 });
  const server = startServer({ port: 0, sortie, intervalS: 2, profilesDir: home },
    { version: "test", profiles: ["shell"], backends: ["ssh"] }, "test-token");
  const base = `http://127.0.0.1:${server.port}/api/sessions/${id}/artifacts`;
  const get = (mode: string, path: string) => fetch(`${base}?${new URLSearchParams({ mode, path })}`,
    { headers: { cookie: "sortie_manager=test-token" } });
  try {
    // An NFC request for a nested file whose folder and name are NFD on disk.
    const nestedNfc = `${dirNfd.normalize("NFC")}/${nfdFile.normalize("NFC")}`;
    expect(await (await get("preview", nestedNfc)).json()).toEqual({ text: "bonjour\n", truncated: false });
    // An NFD request for the file that is NFC on disk.
    const nfdRequest = "caf\u00e9.txt".normalize("NFD");
    expect(await (await get("preview", nfdRequest)).json()).toEqual({ text: "nfc-file\n", truncated: false });
    // A name missing in every spelling stays missing.
    expect((await get("preview", "café-absent.txt")).status).toBe(404);
    // Unit 100 of this name is the first half of an astral character. The cap
    // drops the whole cluster; `encodeURIComponent` would throw on a lone half.
    const longName = `${"a".repeat(99)}\u{1f600}.txt`;
    writeFileSync(join(root, longName), "emoji\n");
    const down = await get("download", longName);
    expect(down.status).toBe(200);
    expect(down.headers.get("content-disposition")).toContain(`filename*=UTF-8''${"a".repeat(99)}`);
    expect(new TextDecoder().decode(await down.arrayBuffer())).toBe("emoji\n");
  } finally {
    server.stopAll();
    rmSync(home, { recursive: true, force: true });
  }
});

test("an invalid artifact answer is redacted before its logged tail is cut", async () => {
  // The cut could fall between a credential's name and its value, and the log then showed the value alone.
  const secret = "hunter2secretvalue";
  const { captureStderr } = await import("./fixtures/capture-stderr.ts");
  const tailOf = async (out: string): Promise<unknown> => {
    const { lines, restore } = captureStderr();
    try {
      expect(await readArtifacts("20261212-120000", new URLSearchParams(), async () => ({ out, code: 0 }))).toMatchObject({ status: 502 });
    } finally {
      restore();
    }
    return (JSON.parse(lines.find((l) => l.includes("artifact response invalid")) ?? "{}") as { stdoutTail?: unknown }).stdoutTail;
  };
  const line = `python3 reader.py --token ${secret} ${"x".repeat(499 - secret.length)}`;
  const tail = await tailOf(line);
  expect(tail).toBeString();
  expect(tail).not.toContain("hunter2");
  expect(String(tail).length).toBeLessThanOrEqual(500);
  // A torn answer can be megabytes on one line. Only its end is scanned, so a value that
  // starts before the scan has no name left to match and is left out whole.
  expect(await tailOf(`{"token":"${"hunter2".repeat(200_000)}`)).toBeNull();
  // Short output still shows as it came.
  expect(await tailOf("sh: python3: not found")).toBe("sh: python3: not found");
});

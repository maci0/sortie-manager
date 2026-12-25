import { defined } from "../defined.ts";
import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nomad, nomadLog, readNomad } from "../src/nomad.ts";
import { GROUP_SPAWN } from "../src/spawn.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";

const allocation = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const node = "11111111-2222-3333-4444-555555555555";
const session = "20261212-123456";
const job = { ID: "example" };
const cfg = { port: 4646, token: "local-test-credential", jobs: [job] };
const task = "worker";
// readNomad refuses without a message, so that nothing from the catalog leaks.
// Failures of the filesystem or the decoder (ENOENT or ELOOP on a credential
// path, invalid UTF-8) name the path or the codec only. A bare toThrow() would
// also pass for a message with the token in it.
const blankThrow = (fn: () => unknown): void => {
  let e: unknown;
  try { fn(); } catch (err) { e = err; }
  expect(e, "readNomad refused").toBeInstanceOf(Error);
  const msg = (e as Error).message;
  expect(msg === "" || /^(ENOENT|ELOOP|EACCES|ENOTDIR|EISDIR):/.test(msg) || msg === "The encoded data was not valid for encoding utf-8", `refusal leaks no credential: ${msg}`).toBe(true);
};
const list = [{ ID: allocation, NodeID: node, ClientStatus: "pending", CreateIndex: 8,
  TaskStates: { [task]: { Events: [{ Time: 1, DisplayMessage: "Preparing" }, { Time: 2, DisplayMessage: "Waiting for image TOKEN=hidden" }] } },
}];

test("a BOM-led catalog parses, an unknown key or a world-readable inline token is rejected, and invalid UTF-8 is rejected", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-nomad-bom-"));
  const catalog = join(dir, "nomad.json");
  try {
    // The catalog holds an inline token, so it must be 0600 like the token file, the
    // CLI key and the history database. At 0644 every local user could read the
    // token.
    writeFileSync(catalog, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(cfg))]), { mode: 0o600 });
    expect(readNomad(catalog)).toMatchObject(cfg);
    chmodSync(catalog, 0o644);
    blankThrow(() => readNomad(catalog));
    chmodSync(catalog, 0o600);
    // A misspelled key loaded as absent: plain HTTP where TLS was configured, external
    // mode where managed was, and no word at startup.
    for (const typo of [{ tlsdir: "/abs/tls" }, { managd: true }, { por: 9999 }]) {
      writeFileSync(catalog, JSON.stringify({ ...cfg, ...typo }), { mode: 0o600 });
      blankThrow(() => readNomad(catalog));
    }
    // The same path loads once the catalog is well-formed, so the key was
    // refused and not the file.
    writeFileSync(catalog, JSON.stringify(cfg), { mode: 0o600 });
    expect(readNomad(catalog)).toMatchObject(cfg);
    writeFileSync(catalog, Buffer.from([0x7b, 0xff, 0x7d]));
    blankThrow(() => readNomad(catalog));
    // The bytes were refused, not the path.
    writeFileSync(catalog, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(cfg))]), { mode: 0o600 });
    expect(readNomad(catalog)).toMatchObject(cfg);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a symlinked catalog is refused, like every credential file it names", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-nomad-symlink-"));
  const real = join(dir, "real.json");
  const link = join(dir, "nomad.json");
  try {
    writeFileSync(real, JSON.stringify(cfg), { mode: 0o600 });
    symlinkSync(real, link);
    blankThrow(() => readNomad(link));
    // The file loads under its own path.
    expect(readNomad(real)).toMatchObject(cfg);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a lone surrogate anywhere in the catalog (value, key, or nested) is refused, valid astral text is not", () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-nomad-surrogate-"));
  const catalog = join(dir, "nomad.json");
  try {
    // JSON can hold a lone surrogate, but it cannot be encoded as UTF-8: Nomad would get U+FFFD
    // where the operator wrote something else.
    for (const bad of [
      { port: 4646, jobs: [{ ID: "job1", Name: "\uD800bad" }] },
      { port: 4646, jobs: [{ ID: "job1", "bad\uD800key": "x" }] },
      { port: 4646, jobs: [{ ID: "job1", Deep: { Deeper: ["ok", "\uDFFF"] } }] },
    ]) {
      writeFileSync(catalog, JSON.stringify(bad), { mode: 0o600 });
      blankThrow(() => readNomad(catalog));
    }
    writeFileSync(catalog, JSON.stringify({ port: 4646, jobs: [{ ID: "job1", Name: "caf\u00E9 \u{1F600}" }] }), { mode: 0o600 });
    expect(readNomad(catalog).jobs[0]).toMatchObject({ ID: "job1", Name: "caf\u00E9 \u{1F600}" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

describe("Nomad job inspection", () => {
  test("joins by node UUID and displays the pending event and blocked placement metrics", async () => {
    const get = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: URL | RequestInfo) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/allocations")) return Response.json([...list, { ID: node, ClientStatus: "pending", CreateIndex: 9 }]);
      if (path.endsWith("/evaluations")) return Response.json([
        { CreateIndex: 5, Status: "blocked", StatusDescription: "Waiting for capacity" },
        { CreateIndex: 4, Status: "complete", FailedTGAllocs: { workers: { NodesExhausted: 1, DimensionExhausted: { cpu: 2 } } } },
      ]);
      if (path.endsWith(`/node/${node}`)) return Response.json({ Name: "different-hostname", Meta: { sortie_session_id: session } });
      throw Error(path);
    }, { preconnect: fetch.preconnect }));
    try {
      expect(await nomad(cfg, job, "status", new Set([session]))).toMatchObject({
        allocations: [
          { id: node, node: null, session: null, state: "pending" },
          { id: allocation, node, session, tasks: [task], reason: "Waiting for image TOKEN=[redacted]" },
        ],
        scheduling: { reason: "Waiting for capacity", failures: [{ group: "workers", exhausted: 1, resources: [{ reason: "cpu", count: 2 }] }] },
      });
      expect(await nomad(cfg, job, "status", new Set(["20261212-123457"]))).toMatchObject({
        allocations: [{ session: null }, { session: null }],
      });
    } finally { get.mockRestore(); }
  });

  test("a CreateIndex that is not finite sorts oldest", async () => {
    // 1e999 parses to Infinity. Compared by subtraction it was newest, and two of them
    // gave NaN, so a malformed reply put old rows first.
    const bad = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
    const mid = "cccccccc-dddd-eeee-ffff-000000000000";
    const get = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: URL | RequestInfo) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/allocations")) return new Response(
        `[{"ID":"${bad}","ClientStatus":"pending","CreateIndex":1e999},{"ID":"${allocation}","ClientStatus":"pending","CreateIndex":9},{"ID":"${mid}","ClientStatus":"pending","CreateIndex":5}]`,
        { headers: { "content-type": "application/json" } });
      if (path.endsWith("/evaluations")) return new Response(
        `[{"CreateIndex":1e999,"Status":"complete","FailedTGAllocs":{"bad":{"NodesExhausted":9}}},{"CreateIndex":5,"Status":"blocked","StatusDescription":"Waiting"}]`,
        { headers: { "content-type": "application/json" } });
      throw Error(path);
    }, { preconnect: fetch.preconnect }));
    try {
      const status = await nomad(cfg, job, "status", new Set());
      expect(status).toMatchObject({ allocations: [{ id: allocation }, { id: mid }, { id: bad }], scheduling: { reason: "Waiting", failures: [{ group: "bad", exhausted: 9 }] } });
    } finally { get.mockRestore(); }
  });

  test("status lists tasks and placement failures in name order", async () => {
    async function run(taskStates: Record<string, unknown>, failed: unknown) {
      const get = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: URL | RequestInfo) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith("/allocations")) return Response.json([{ ID: allocation, NodeID: node, ClientStatus: "pending", CreateIndex: 8, TaskStates: taskStates }]);
        if (path.endsWith("/evaluations")) return Response.json([
          { CreateIndex: 5, Status: "blocked", StatusDescription: "Waiting" },
          { CreateIndex: 4, Status: "complete", FailedTGAllocs: failed },
        ]);
        throw Error(path);
      }, { preconnect: fetch.preconnect }));
      try { return await nomad(cfg, job, "status", new Set()); } finally { get.mockRestore(); }
    }
    const first = await run({ zebra: {}, alpha: {}, mid: {} }, {
      zg: { NodesExhausted: 1, ConstraintFiltered: { zr: 1, ar: 2 }, DimensionExhausted: { zd: 3, ad: 4 } },
      ag: { NodesExhausted: 2 }, mg: { NodesExhausted: 3 } });
    const second = await run({ mid: {}, alpha: {}, zebra: {} }, {
      mg: { NodesExhausted: 3 }, ag: { NodesExhausted: 2 },
      zg: { NodesExhausted: 1, ConstraintFiltered: { ar: 2, zr: 1 }, DimensionExhausted: { ad: 4, zd: 3 } } });
    expect(second).toEqual(first);
    expect(first).toMatchObject({ allocations: [{ tasks: ["alpha", "mid", "zebra"] }],
      scheduling: { failures: [
        { group: "ag", exhausted: 2 },
        { group: "mg", exhausted: 3 },
        { group: "zg", exhausted: 1, constraints: [{ reason: "ar", count: 2 }, { reason: "zr", count: 1 }], resources: [{ reason: "ad", count: 4 }, { reason: "zd", count: 3 }] },
      ] } });
  });

  test("scopes logs to the job and task and shows the redacted end of a long one", async () => {
    let cancelled = false;
    // The log is longer than its reported end: it grew meanwhile.
    let body = `${"line of output\n".repeat(3000)}TOKEN=hidden\n${cfg.token}\nfinished\n${"unfinished".repeat(3000)}`;
    const get = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: URL | RequestInfo) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/allocations")) return Response.json(list);
      expect(url.pathname).toBe(`/v1/client/fs/logs/${allocation}`);
      expect(url.searchParams.get("follow")).toBe("false");
      expect(url.searchParams.get("origin")).toBe("end");
      expect(url.searchParams.get("offset")).toBe("32768");
      expect(url.searchParams.get("task")).toBe(task);
      expect(url.searchParams.get("type")).toBe("stderr");
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body));
        },
        cancel() { cancelled = true; },
      });
      return new Response(stream);
    }, { preconnect: fetch.preconnect }));
    try {
      expect(nomadLog(new URLSearchParams({ allocation, task, stream: "other" }))).toBeNull();
      expect(await nomad(cfg, job, { allocation, task: "foreign", stream: "stderr" })).toBeNull();
      expect(get).toHaveBeenCalledTimes(1);
      const end = await nomad(cfg, job, { allocation, task, stream: "stderr" }) as { text: string; truncated: boolean };
      expect(end.truncated).toBe(true);
      expect(end.text).toMatch(/^(line of output\n)+TOKEN=\[redacted\]\n\[redacted\]\nfinished\n$/);
      expect(end.text.length).toBeGreaterThan(16_300);
      expect(end.text.length).toBeLessThanOrEqual(16_384);
      // A log of one long line keeps its words, but not those a cut may have split: they can be a credential.
      body = `split${"tick ".repeat(13_200)}split`;
      const line = await nomad(cfg, job, { allocation, task, stream: "stderr" }) as { text: string; truncated: boolean };
      expect(line).toMatchObject({ truncated: true });
      expect(line.text).toMatch(/^(tick )+$/);
      expect(line.text.length).toBeGreaterThan(16_000);
      // The unread rest of the reply is cancelled, or it would pin its socket.
      expect(cancelled).toBe(true);
      expect(get).toHaveBeenCalledTimes(5);
    } finally { get.mockRestore(); }
  });

  test("the end of a log never starts inside a credential that began before it", async () => {
    let body = "";
    const get = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: URL | RequestInfo) =>
      new URL(String(input)).pathname.endsWith("/allocations") ? Response.json(list) : new Response(body), { preconnect: fetch.preconnect }));
    const read = async (text: string) => {
      body = text.slice(-32_768); // Nomad's answer for this offset
      return await nomad(cfg, job, { allocation, task, stream: "stdout" }) as { text: string; truncated: boolean };
    };
    try {
      // Its BEGIN line was not read, so nothing marks these lines as a key. Most of the rest is masked.
      const key = `${"c2VjcmV0a2V5bWF0ZXJpYWw=\n".repeat(150)}-----END PRIVATE KEY-----\n`;
      const masked = await read(`-----BEGIN PRIVATE KEY-----\n${key}${`PASSWORD=${"x".repeat(80)}\n`.repeat(325)}`);
      expect(masked.truncated).toBe(true);
      expect(masked.text).not.toContain("c2VjcmV0");
      expect(masked.text).toMatch(/^(PASSWORD=\[redacted\]\n)+$/);
      // Text with several bytes per character is cut between two lines too.
      const wide = await read("größer\n".repeat(6000));
      expect(wide.text).toMatch(/^(größer\n)+$/);
      expect(Buffer.byteLength(wide.text)).toBeLessThanOrEqual(16_384);
      expect(await read("short\n")).toEqual({ text: "short\n", truncated: false });
      // One very long line at the end, closed by a newline: its end is shown.
      const json = await read(`${"line\n".repeat(9000)}{"rows":[${"1, ".repeat(7000)}2]}\n`);
      expect(json.truncated).toBe(true);
      expect(json.text).toMatch(/^(1, )+2\]\}\n$/);
      expect(json.text.length).toBeGreaterThan(16_000);
    } finally { get.mockRestore(); }
  });

  test("a terminal sequence that never ends, or text encoded twice, hides nothing after its line", async () => {
    let body = "";
    const get = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: URL | RequestInfo) =>
      new URL(String(input)).pathname.endsWith("/allocations") ? Response.json(list) : new Response(body), { preconnect: fetch.preconnect }));
    const read = async (text: string) => {
      body = text;
      return nomad(cfg, job, { allocation, task, stream: "stdout" });
    };
    try {
      expect(await read("one\n\x1b]0;title\ntwo\n\x1b[31mthree\x1b[0m\n")).toEqual({ text: "one\n\ntwo\nthree\n", truncated: false });
      // A closing quote and a Cyrillic letter, encoded twice, contain U+009D and U+0090, which open a title and a
      // device string.
      expect(await read("\u00e2\u0080\u009dsaid\ntwo \u00d0\u0090b\nthree\n")).toEqual({ text: "\u00e2said\ntwo \u00d0b\nthree\n", truncated: false });
      // Escape sequences are removed before the redaction.
      expect(await read("password\x1b[0m=hunter2 \x1b]0;t\x07end\nlocal-\x1b[1mtest-credential\n")).toEqual({ text: "password=[redacted] end\n[redacted]\n", truncated: false });
    } finally { get.mockRestore(); }
  });
});

function tlsFixture(dir: string) {
  // `make check` tests for openssl. A bare `bun test` does not, so the missing tool
  // is named here too.
  if (!Bun.which("openssl")) throw new Error("test prerequisite missing from PATH: openssl (install openssl; see README)");
  const openssl = (args: string[]) => {
    const result = Bun.spawnSync(["openssl", ...args], { cwd: dir, timeout: 60_000, ...GROUP_SPAWN });
    if (!result.success) throw Error("Could not generate local Nomad TLS fixture");
  };
  openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=test-ca", "-keyout", "ca-key.pem", "-out", "ca.pem"]);
  for (const [name, usage] of [
    ["server", "extendedKeyUsage=serverAuth\nsubjectAltName=DNS:server.global.nomad,IP:127.0.0.1"],
    ["other", "extendedKeyUsage=serverAuth\nsubjectAltName=DNS:server.global.nomad,IP:127.0.0.1"],
    ["wrong-name", "extendedKeyUsage=serverAuth\nsubjectAltName=DNS:server.global.nomad,IP:127.0.0.2"],
    ["cli", "extendedKeyUsage=clientAuth"],
  ] as const) {
    const key = `${name}-key.pem`;
    openssl(["req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${name}`, "-keyout", key, "-out", `${name}.csr`]);
    chmodSync(join(dir, key), 0o600);
    writeFileSync(join(dir, "extensions"), usage);
    openssl(["x509", "-req", "-days", "1", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca-key.pem", "-CAcreateserial", "-extfile", "extensions", "-out", `${name}.pem`]);
  }
}

test("an inline token that no header can carry is refused at load", () => {
  // With a lone surrogate or a control character in it, the catalog loaded and every
  // fetch then threw a TypeError from the Headers constructor. A token file with
  // invalid UTF-8 fails on its bytes; they are not replaced by U+FFFD.
  for (const token of ["\ud800token", "abc\ndef", "abc\u007fdef"]) {
    const dir = mkdtempSync(join(tmpdir(), "sm-nomad-"));
    const catalog = join(dir, "nomad.json");
    writeFileSync(catalog, JSON.stringify({ port: 4646, token, jobs: [{ ID: "job-1" }] }), { mode: 0o600 });
    blankThrow(() => readNomad(catalog));
  }
  const dir = mkdtempSync(join(tmpdir(), "sm-nomad-"));
  const tokenFile = join(dir, "acl");
  const catalog = join(dir, "nomad.json");
  writeFileSync(tokenFile, Buffer.concat([Buffer.from("550e8400-e29b-41d4-a716-", "utf8"), Buffer.from([0xe9])]), { mode: 0o600 });
  writeFileSync(catalog, JSON.stringify({ port: 4646, managed: true, tlsDir: dir, tokenFile, jobs: [{ ID: "job-1" }] }), { mode: 0o600 });
  blankThrow(() => readNomad(catalog));
});

test("secure managed catalog requires private local credentials and verifies mutual TLS without following redirects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nomad-mtls-"));
  const tokenFile = join(dir, "acl");
  const catalog = join(dir, "jobs.json");
  const token = "aaaabbbb-cccc-dddd-eeee-ffffffffffff";
  const writeCatalog = (options: Record<string, unknown> = {}) =>
    writeFileSync(catalog, JSON.stringify({ port: 4646, managed: true, jobs: [job], tlsDir: dir, tokenFile, ...options }), { mode: 0o644 });
  const servers: ReturnType<typeof createServer>[] = [];
  const requests: { url: string | undefined; token: string | string[] | undefined }[] = [];
  let redirected = 0;
  const listener = async (name: string, redirectPort?: number): Promise<number> => {
    const server = createServer({
      ca: readFileSync(join(dir, "ca.pem")),
      cert: readFileSync(join(dir, `${name}.pem`)),
      key: readFileSync(join(dir, `${name}-key.pem`)),
      requestCert: true,
      rejectUnauthorized: true,
    }, (req, res) => {
      requests.push({ url: req.url, token: req.headers["x-nomad-token"] });
      if (req.url === "/sink") redirected++;
      if (req.method === "DELETE") res.writeHead(307, { Location: `https://127.0.0.1:${redirectPort}/sink` });
      res.end(req.url?.includes("/logs/") ? `${token}\n` : JSON.stringify(req.url?.endsWith("/allocations") ? list : { EvalID: allocation }));
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("No local TLS listener");
    return addr.port;
  };
  try {
    tlsFixture(dir);
    writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    for (const invalid of [
      { managed: false }, { tlsDir: undefined }, { tlsDir: "relative" }, { tokenFile: "relative" },
      { token: "inline" }, { port: 4647 },
    ]) {
      writeCatalog(invalid);
      blankThrow(() => readNomad(catalog));
    }
    // The restored catalog loads on the same path, so each refusal above was
    // about its own field.
    writeCatalog();
    expect(readNomad(catalog)).toMatchObject({ port: 4646, managed: true, jobs: [job], token });
    const linked = join(dir, "linked-token");
    symlinkSync(tokenFile, linked);
    writeCatalog({ tokenFile: linked });
    blankThrow(() => readNomad(catalog));
    writeCatalog();
    chmodSync(tokenFile, 0o644);
    blankThrow(() => readNomad(catalog));
    chmodSync(tokenFile, 0o600);
    writeFileSync(tokenFile, token.toUpperCase());
    blankThrow(() => readNomad(catalog));
    writeFileSync(tokenFile, token);
    const pinned = join(dir, "server.pem");
    const expected = readFileSync(pinned);
    writeFileSync(pinned, readFileSync(join(dir, "wrong-name.pem")));
    blankThrow(() => readNomad(catalog));
    writeFileSync(pinned, expected);

    const unpinned = await listener("other");
    const sink = await listener("server");
    const port = await listener("server", sink);
    const cfg = { ...readNomad(catalog), port };
    await expect(nomad({ ...cfg, port: unpinned }, job, "run")).rejects.toThrow();
    await expect(nomad({ ...cfg, tls: { ...cfg.tls, ca: expected } }, job, "run")).rejects.toThrow();
    const { cert: _, key: _key, ...withoutClient } = defined(cfg.tls);
    await expect(nomad({ ...cfg, tls: withoutClient }, job, "run")).rejects.toThrow();
    expect(requests).toEqual([]);
    expect(await nomad(cfg, job, "run")).toEqual({ evaluation: allocation });
    expect(await nomad(cfg, job, { allocation, task, stream: "stdout" })).toEqual({ text: "[redacted]\n", truncated: false });
    await expect(nomad(cfg, job, "stop")).rejects.toThrow();
    expect(redirected).toBe(0);
    expect(requests.map((request) => request.url)).toEqual([
      "/v1/jobs", "/v1/job/example/allocations", expect.stringContaining("/v1/client/fs/logs/"), "/v1/job/example",
    ]);
    expect(requests.map((request) => request.token)).toEqual(Array(requests.length).fill(token));

    writeCatalog({ tokenFile: undefined });
    expect(await nomad({ ...readNomad(catalog), port }, job, "run")).toEqual({ evaluation: allocation });
    expect(requests.at(-1)?.token).toBeUndefined();
  } finally {
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("every Nomad read has its own timeout", async () => {
  const signals: AbortSignal[] = [];
  const get = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_input: URL | RequestInfo, init?: RequestInit) => {
    signals.push(defined(init?.signal));
    return Response.json([]);
  }, { preconnect: fetch.preconnect }));
  try {
    // A status reads the list, then nodes, evaluations and stats. With one
    // shared deadline, a read that started 8 s after the first was aborted
    // however fast it was.
    await nomad(cfg, job, "status", new Set([session])).catch(() => {});
    expect(signals.length).toBeGreaterThan(1);
    expect(new Set(signals).size).toBe(signals.length);
  } finally {
    get.mockRestore();
  }
});

// Runs microtasks until `cond` holds, with a limit. A fixed sleep of 20 to 50
// ms failed on a busy CI runner.
const until = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !cond(); i++) await Bun.sleep(1);
};

test("a stalled Nomad read times out on the injected timers", async () => {
  // The test moves the timers forward. A timeout on the real clock would never
  // fire here.
  const fake = fakeTimers();
  const { advance } = fake;
  const get = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_input: URL | RequestInfo, init?: RequestInit) => {
    const signal = defined(init?.signal);
    return new Promise<Response>((_resolve, reject) => { signal.addEventListener("abort", () => reject(Error("The operation was aborted")), { once: true }); });
  }, { preconnect: fetch.preconnect }));
  try {
    let settled = false;
    const pending = nomad(cfg, job, "status", new Set(), undefined, fake).then((r) => { settled = true; return r; }, (e) => { settled = true; throw e; });
    await until(() => fake.timers.length > 0);
    advance(7999);
    await until(() => settled);
    expect(settled).toBe(false);
    advance(1);
    await expect(pending).rejects.toThrow("The operation was aborted");
    expect(settled).toBe(true);
  } finally {
    get.mockRestore();
  }
});

test("a Nomad body that stalls after the headers times out", async () => {
  // With a deadline that ends at the headers, such a read and its socket stayed
  // open for ever, one per poll.
  const fake = fakeTimers();
  const { advance } = fake;
  const get = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_input: URL | RequestInfo, init?: RequestInit) => {
    const signal = defined(init?.signal);
    // The body never yields. A real fetch errors the body on abort, so the fake
    // calls `error()`: after a bare cancel, Bun leaves the pending read
    // unresolved.
    let failBody: (e: unknown) => void = () => {};
    const body = new ReadableStream<Uint8Array>({
      pull() { /* stall: headers sent, no chunk ever arrives */ },
      start(c) { failBody = (e) => c.error(e); },
    });
    signal.addEventListener("abort", () => failBody(Error("The operation was aborted")), { once: true });
    return new Response(body, { headers: { "content-type": "application/json" } });
  }, { preconnect: fetch.preconnect }));
  try {
    let settled = false;
    const pending = nomad(cfg, job, "status", new Set(), undefined, fake).then((r) => { settled = true; return r; }, (e) => { settled = true; throw e; });
    // The idle deadline is armed when the headers have arrived, so wait until
    // the first read is pending.
    await until(() => fake.timers.some((t) => !t.cleared));
    advance(7999);
    await until(() => settled);
    expect(settled).toBe(false);
    advance(1);
    await expect(pending).rejects.toThrow("The operation was aborted");
    expect(settled).toBe(true);
  } finally {
    get.mockRestore();
  }
});

test("a worker that stopped answering costs a status one read deadline, however many allocations it runs", async () => {
  // The allocations of a machine that ended or froze stay "running" until Nomad misses
  // its heartbeat, and until then every stats read hangs.
  const fake = fakeTimers();
  const list = Array.from({ length: 32 }, (_, i) => ({ ID: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, ClientStatus: "running" }));
  const get = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url.endsWith("/allocations")) return Response.json(list);
    if (url.endsWith("/evaluations")) return Response.json([]);
    const signal = defined(init?.signal);
    return new Promise<Response>((_resolve, reject) => { signal.addEventListener("abort", () => reject(Error("The operation was aborted")), { once: true }); });
  }, { preconnect: fetch.preconnect }));
  try {
    let settled = false;
    const pending = nomad(cfg, job, "status", new Set(), undefined, fake).finally(() => { settled = true; });
    await until(() => get.mock.calls.length === 34);
    fake.advance(8000);
    await until(() => settled);
    expect(settled).toBe(true);
    expect(await pending).toMatchObject({ total: 32, allocations: list.map(a => ({ id: a.ID, state: "running", cpu: null, rss: null })) });
  } finally {
    get.mockRestore();
  }
});

test("a failed optional read of a Nomad status is logged", async () => {
  const { lines: seen, restore: restoreStderr } = captureStderr();
  const get = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: URL | RequestInfo) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/allocations")) return Response.json([{ ...list[0], ClientStatus: "running" }]);
    throw Error(`nomad endpoint down: ${path}`);
  }, { preconnect: fetch.preconnect }));
  try {
    // The status comes without the optional parts (null session, cpu and scheduling), and each
    // failure is logged.
    const status = await nomad(cfg, job, "status", new Set([session]));
    expect(status).toMatchObject({ allocations: [{ session: null, cpu: null }], scheduling: null });
    const lines = seen.map((l) => { try { return JSON.parse(l.trim()) as Record<string, unknown>; } catch { return {}; } }).filter((o) => o.msg === "nomad optional read failed");
    expect(lines.map((l) => l.what).sort()).toEqual([`allocation ${allocation} stats`, "evaluations", `node ${node}`].sort());
    expect(lines.map((l) => String(l.error).includes("nomad endpoint down"))).toEqual(Array(3).fill(true));
    expect(lines.map((l) => l.job)).toEqual(Array(3).fill("example"));
  } finally {
    get.mockRestore();
    restoreStderr();
  }
});

test("the Nomad allocations read takes up to 64 MiB, other JSON reads 2 MiB", async () => {
  const pad = "x".repeat(3000);
  // 800 allocations × ~3.1 KiB ≈ 2.5 MiB: above the 2 MiB general cap, within the 64 MiB allocations cap.
  const large = Array.from({ length: 800 }, (_, i) => ({
    ID: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
    ClientStatus: "complete",
    CreateIndex: i + 1,
    ClientDescription: pad,
  }));
  const bigEval = JSON.stringify([{ CreateIndex: 1, Status: "complete", StatusDescription: "y".repeat(2_200_000) }]);
  const { lines: seen, restore: restoreStderr } = captureStderr();
  const get = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: URL | RequestInfo) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/allocations")) return Response.json(large);
    if (path.endsWith("/evaluations")) return new Response(bigEval, { headers: { "content-type": "application/json" } });
    return Response.json({});
  }, { preconnect: fetch.preconnect }));
  try {
    const status = await nomad(cfg, job, "status");
    expect(status).toMatchObject({ total: 800, scheduling: null });
    if (!status || !("allocations" in status)) throw new Error("expected status");
    expect(status.allocations).toHaveLength(32);
    expect(status.allocations[0]?.id).toBe("00000000-0000-0000-0000-000000000799");
    expect(seen.some((l) => l.includes("nomad optional read failed") && l.includes("reply exceeds 2097152 bytes"))).toBe(true);
  } finally {
    get.mockRestore();
    restoreStderr();
  }
});

test("a second spelling of ID in a job is refused, because Nomad would register the job under it", () => {
  // Go's decoder matches keys in any case and keeps the last one, so `id` replaced the checked `ID`.
  const dir = mkdtempSync(join(tmpdir(), "manager-nomad-id-"));
  const catalog = join(dir, "nomad.json");
  try {
    for (const key of ["id", "Id", "iD"]) {
      writeFileSync(catalog, JSON.stringify({ port: 4646, jobs: [{ ID: "example", [key]: "prod" }] }), { mode: 0o600 });
      blankThrow(() => readNomad(catalog));
    }
    writeFileSync(catalog, JSON.stringify({ port: 4646, jobs: [{ ID: "example", Name: "prod" }] }), { mode: 0o600 });
    expect(readNomad(catalog).jobs[0]).toMatchObject({ ID: "example", Name: "prod" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the job `nomad job run -output` prints loads as it is, with its unset fields null", () => {
  const dir = mkdtempSync(join(tmpdir(), "nomad-output-"));
  const catalog = join(dir, "jobs.json");
  // The top-level fields Nomad 2.1.1 prints for a job file that names neither a region nor a namespace.
  const printed = { Region: null, Namespace: null, ID: "example", Name: "example", Type: "batch", TaskGroups: [], Stop: null, Dispatched: false, NomadTokenID: null, Status: null };
  const load = (change: object) => {
    writeFileSync(catalog, JSON.stringify({ port: 4646, jobs: [{ ...printed, ...change }] }), { mode: 0o600 });
    return readNomad(catalog).jobs;
  };
  try {
    for (const change of [{}, { Region: "global", Namespace: "default", Stop: false }]) expect(load(change)).toEqual([{ ...printed, ...change }]);
    for (const change of [{ Stop: true }, { stop: null }, { Region: "eu" }, { Namespace: "" }, { namespace: null }]) {
      expect(() => load(change), JSON.stringify(change)).toThrow();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a chunked Nomad reply does not churn timers per chunk and still aborts after stalling", async () => {
  const fake = fakeTimers();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const get = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_input: URL | RequestInfo, init?: RequestInit) => {
    const signal = defined(init?.signal);
    const body = new ReadableStream<Uint8Array>({
      start(c) { controller = c; },
    });
    signal.addEventListener("abort", () => controller?.error(Error("The operation was aborted")), { once: true });
    return new Response(body, { headers: { "content-type": "application/json" } });
  }, { preconnect: fetch.preconnect }));
  try {
    let settled = false;
    const pending = nomad(cfg, job, "status", new Set(), undefined, fake).finally(() => { settled = true; });
    await until(() => controller !== undefined && fake.timers.some((t) => !t.cleared));
    const timersBeforeChunks = fake.timers.length;
    const enc = new TextEncoder();
    for (let i = 0; i < 20; i++) controller?.enqueue(enc.encode(" "));
    await Bun.sleep(5);
    expect(fake.timers.length, "chunks do not allocate new timers").toBe(timersBeforeChunks);

    // First deadline sees sawByte=true and rearms without aborting.
    fake.advance(8000);
    await until(() => fake.timers.length > timersBeforeChunks);
    expect(settled).toBe(false);

    // Next deadline sees no new bytes and aborts.
    fake.advance(8000);
    await expect(pending).rejects.toThrow("The operation was aborted");
    expect(settled).toBe(true);
  } finally {
    get.mockRestore();
  }
});

test("Nomad picks the newest task event across tasks with codepoint tie-breaking", async () => {
  const allocId = "00000000-0000-4000-8000-000000000001";
  const get = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: URL | RequestInfo) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/allocations")) {
      return Response.json([{
        ID: allocId,
        ClientStatus: "failed",
        CreateIndex: 10,
        TaskStates: {
          b: { Events: [
            { Time: 100, DisplayMessage: "z-tie" },
            { Time: Number.NaN, DisplayMessage: "nan-time" },
          ] },
          a: { Events: [
            { Time: 50, DisplayMessage: "older" },
            { Time: 100, DisplayMessage: "a-tie" },
            { Time: 100, DisplayMessage: "" },
          ] },
        },
      }]);
    }
    return Response.json([]);
  }, { preconnect: fetch.preconnect }));
  try {
    const status = await nomad(cfg, job, "status");
    if (!status || !("allocations" in status)) throw new Error("expected status");
    expect(status.allocations[0]?.reason).toBe("a-tie");
  } finally {
    get.mockRestore();
  }
});


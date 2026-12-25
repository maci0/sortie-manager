import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { copyFileSync, readFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePaseoProbe, paseoProbe, PaseoTunnels } from "../src/paseo.ts";
import { startServer } from "../src/server.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";
import { until } from "./fixtures/until.ts";

const id = "20261212-140000";
const second = "20261212-140001";
const build = `1.2.3-bun.4-${"a".repeat(64)}`;

// The pid-read prefix under a real sh against a stub HOME: LF, LF-less and
// CRLF pid files all resolve to the pid (the digit check is the gate after
// it, run here as the probe's own next line); empty/garbage/missing still exit 1.
test("Paseo pid read accepts LF-less and CRLF pid files under sh", async () => {
  const sh = Bun.which("sh");
  if (!sh) throw new Error("test prerequisite missing from PATH: sh");
  const home = mkdtempSync(join(tmpdir(), "sortie-paseo-pidfile-"));
  const sess = join(home, ".sortie", id);
  mkdirSync(sess, { recursive: true });
  try {
    const prefix = `${paseoProbe(id).split("\n").slice(0, 2).join("\n")}; echo ok-$pid`;
    const run = async () => {
      const proc = Bun.spawn([sh, "-c", prefix], { env: { HOME: home }, stdout: "pipe", stderr: "pipe" });
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      return { code, out };
    };
    for (const bytes of ["4242\n", "4242", "4242\r\n", "4242\r"]) {
      writeFileSync(join(sess, "profile.pid"), bytes);
      expect(await run(), JSON.stringify(bytes)).toEqual({ code: 0, out: "ok-4242\n" });
    }
    for (const bytes of ["", "abc\n", " 4242\n"]) {
      writeFileSync(join(sess, "profile.pid"), bytes);
      expect((await run()).code, JSON.stringify(bytes)).toBe(1);
    }
    rmSync(join(sess, "profile.pid"));
    expect((await run()).code).toBe(1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the Paseo probe finds its daemon below a linked home", async () => {
  const sleep = Bun.which("sleep");
  if (process.platform !== "linux" || !sleep) return; // `/proc/<pid>/exe`
  const dir = mkdtempSync(join(tmpdir(), "sortie-paseo-home-"));
  const home = join(dir, "home");
  const exe = join(dir, "real/.sortie/paseo-bun", build, "paseo-bun");
  mkdirSync(join(exe, ".."), { recursive: true });
  mkdirSync(join(dir, "real/.sortie", id));
  symlinkSync(join(dir, "real"), home);
  // busybox and uutils pick the program by its name: give them a copy of bun instead.
  copyFileSync(process.execPath, exe);
  const daemon = Bun.spawn([exe, "-e", "setInterval(() => {}, 1000)"], { env: { PASEO_LISTEN: "127.0.0.1:7680" }, stdout: "ignore", stderr: "ignore" });
  try {
    writeFileSync(join(home, ".sortie", id, "profile.pid"), `${daemon.pid}\n`);
    const probe = Bun.spawn(["sh", "-c", paseoProbe(id)], { env: { HOME: home, PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "inherit" });
    expect(await new Response(probe.stdout).text()).toBe(`${build} 7680\n`);
  } finally {
    daemon.kill("SIGKILL");
    await daemon.exited;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Paseo forward that never starts names why in the log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-paseo-silent-"));
  const sortie = join(dir, "sortie");
  const { lines, restore } = captureStderr();
  try {
    writeFileSync(sortie, "#!/bin/sh\nexit 7\n", { mode: 0o700 });
    expect(await new PaseoTunnels(sortie).start(id, 6767, async () => 7680)).toBe(false);
    writeFileSync(sortie, "#!/bin/sh\nexec sleep 30\n");
    expect(await new PaseoTunnels(sortie, 50).start(id, 6767, async () => 7680)).toBe(false);
  } finally {
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
  const logged = lines.flatMap((l) => l.trim().split("\n")).map((l) => JSON.parse(l) as Record<string, unknown>);
  expect(logged.find((l) => l.msg === "paseo tunnel exited before it was ready")).toMatchObject({ id, localPort: 6767, exitCode: 7 });
  expect(logged.find((l) => l.msg === "paseo tunnel not ready in time")).toMatchObject({ id, localPort: 6767, timeoutMs: 50 });
});

test("Paseo probe accepts only the native release and a valid loopback port", () => {
  expect(parsePaseoProbe(`${build} 7680\n`)).toEqual({ version: "1.2.3-bun.4", port: 7680 });
  // CRLF line ending (a CRLF-translating ssh/pty layer) reads the same; a
  // lone trailing CR with no LF does not (no complete line arrived).
  expect(parsePaseoProbe(`${build} 7680\r\n`)).toEqual({ version: "1.2.3-bun.4", port: 7680 });
  expect(parsePaseoProbe(`${build} 7680\r`)).toBeNull();
  for (const out of [`${build} 0\n`, `${build} 65536\n`, `${build} localhost:6767\n`, `log ${build} 6767\n`, `${build} 6767\nextra`]) {
    expect(parsePaseoProbe(out)).toBeNull();
  }
  expect(() => paseoProbe("$(bad)")).toThrow("invalid session id");
  // BusyBox/musl capability fallbacks: no readlink/timeout required.
  const agents = paseoProbe(id, true);
  expect(agents).toContain('ls -l "/proc/$pid/exe"');
  expect(agents).toContain('%" (deleted)"');
  expect(agents).toContain("command -v timeout");
  // A session whose pid file is gone is an expected answer (exit 1), so the
  // read is grouped with stderr redirected after `<` — on a bare `read` that
  // order still prints `cannot open` in dash/bash (left-to-right redirects).
  // `|| [ -n "$pid" ]` keeps a pid file written without a trailing newline
  // (POSIX `read` assigns, then returns nonzero at EOF); the CR strip keeps a
  // CRLF pid file. Both run under sh below so the shapes are pinned, not text.
  expect(paseoProbe(id)).toContain('{ IFS= read -r pid < "$HOME/.sortie/');
  expect(paseoProbe(id)).toContain('|| [ -n "$pid" ]; } 2>/dev/null || exit 1');
  expect(paseoProbe(id)).toContain("pid=$" + "{pid%\"$cr\"}");
  expect(paseoProbe(id)).toContain('tr "\\000" "\\n" 2>/dev/null < "/proc/$pid/environ"');
});

test("Paseo tunnels refuse a non-integer readiness bound at construction", () => {
  // A NaN/negative timeout arms a 1 ms timer that stops every tunnel before it can ready.
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => new PaseoTunnels("/no/such/sortie", bad), String(bad)).toThrow("paseo tunnel timeout must be a positive integer");
  }
  // Past the 32-bit timer ceiling the one readiness timer would clamp to 1 ms and stop
  // every tunnel at once, so the ceiling itself passes and one ms past it refuses.
  expect(() => new PaseoTunnels("/no/such/sortie", 2_147_483_648), "timeout past timer ceiling").toThrow("paseo tunnel timeout must be a positive integer");
  expect(new PaseoTunnels("/no/such/sortie", 2_147_483_647)).toBeInstanceOf(PaseoTunnels);
  expect(new PaseoTunnels("/no/such/sortie", 1)).toBeInstanceOf(PaseoTunnels);
});

test("duplicate Paseo starts join one forward; stopping a pending forward prevents a late probe from starting it", async () => {
  const tunnels = new PaseoTunnels("/no/such/sortie");
  const probe = Promise.withResolvers<number>();
  const starting = tunnels.start(id, 6767, () => probe.promise);
  // Same logical start retried while in flight joins it (resolves with its outcome on
  // stop below); a different local port for the same session is refused, not a second forward.
  let dupSettled: boolean | null = null;
  void tunnels.start(id, 6767, () => probe.promise).then((v) => { dupSettled = v; });
  expect(await tunnels.start(id, 9999, () => probe.promise)).toBe(false);
  await Bun.sleep(10);
  expect(dupSettled).toBeNull(); // still joined on the pending forward, not refused
  tunnels.stopAll();
  expect(await starting).toBe(false);
  expect(await tunnels.start(id, 6767, () => probe.promise)).toBe(false); // closed after stopAll
  expect(tunnels.port(id)).toBeNull();
  probe.resolve(6767);
});

test("a retried Paseo start for a ready forward replays success without a second forward", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-paseo-idem-"));
  const sortie = join(dir, "sortie");
  writeFileSync(join(dir, "calls"), "");
  writeFileSync(sortie, `#!/usr/bin/env bun
let a = process.argv.slice(2); const viaJson = a[0] === "-o"; if (viaJson) a = a.slice(2); if (a[1] === "--") a.splice(1,1); const [cmd, id, spec] = a; const args = a;
if (cmd !== "port") process.exit(2);
const fs = require("node:fs");
fs.appendFileSync(import.meta.dir + "/calls", "x");
const [local, remote] = spec.split(":");
Bun.serve({ hostname: "127.0.0.1", port: Number(local), fetch: () => new Response("forward") });
// CRLF startup line: a CRLF-translating pty/ssh layer must still read as ready.
process.stderr.write("==> 127.0.0.1:" + local + " -> 127.0.0.1:" + remote + " on " + id + "\\r\\n");
await new Promise(() => {});
`, { mode: 0o700 });
  const local = await reservePort();
  const tunnels = new PaseoTunnels(sortie);
  try {
    expect(await tunnels.start(id, local, async () => 7680)).toBe(true);
    expect(await tunnels.start(id, local, async () => 7680)).toBe(true);
    expect(readFileSync(join(dir, "calls"), "utf8")).toBe("x");
    expect(await tunnels.start(id, local === 6768 ? 6767 : 6768, async () => 7680)).toBe(false);
    expect(readFileSync(join(dir, "calls"), "utf8")).toBe("x");
  } finally {
    tunnels.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stopping a Paseo forward releases its stderr read even when a grandchild holds the pipe", async () => {
  // The fake forward spawns a grandchild in a new session (python3 os.setsid, since
  // macOS ships no setsid binary, then exec sleep) that
  // inherits stderr, so the group kill in stop() cannot close the pipe: a
  // pipeTo read left pending on it would pin the stream and the tunnel closure
  // for the grandchild's life (one per stopped forward). stop() must cancel
  // the read; the spawned grandchild is reaped by pid below so the test leaves
  // no process behind.
  const dir = mkdtempSync(join(tmpdir(), "sortie-paseo-stderr-"));
  const sortie = join(dir, "sortie");
  writeFileSync(sortie, `#!/usr/bin/env bun
let a = process.argv.slice(2); if (a[0] === "-o") a = a.slice(2); if (a[1] === "--") a.splice(1,1); const [cmd, id, spec] = a;
if (cmd !== "port") process.exit(2);
const [local, remote] = spec.split(":");
const grandchild = Bun.spawn(["python3", "-c", "import os; os.setsid(); os.execvp('sleep', ['sleep', '30'])"], { stdout: "ignore", stderr: "inherit" });
require("node:fs").writeFileSync(import.meta.dir + "/grandchild.pid", String(grandchild.pid));
process.stderr.write("==> 127.0.0.1:" + local + " -> 127.0.0.1:" + remote + " on " + id + "\\n");
await Bun.sleep(60_000);
`, { mode: 0o700 });
  const tunnels = new PaseoTunnels(sortie);
  try {
    expect(await tunnels.start(id, 6767, async () => 7680)).toBe(true);
    tunnels.stop(id);
    expect(tunnels.port(id)).toBeNull();
    // The reader's finally releases the lock once the cancel lands; give the
    // cancelled read a tick to settle, then the tunnel must already be gone
    // from the map (no closure retained).
    await Bun.sleep(50);
    expect(tunnels.port(id)).toBeNull();
  } finally {
    tunnels.stopAll();
    try {
      const pid = Number(readFileSync(join(dir, "grandchild.pid"), "utf8").trim());
      if (Number.isInteger(pid) && pid > 1) process.kill(pid, "SIGKILL");
    } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Paseo forward whose exited promise rejects is stopped and logged", async () => {
  // A real subprocess's `exited` settles with its code, so the rejection arm is
  // pinned by racing that promise with a rejection through the module's own
  // spawn call: the forward must still stop (never linger ready) and the cause
  // must reach the log instead of vanishing as an unhandled rejection.
  const dir = mkdtempSync(join(tmpdir(), "sortie-paseo-exit-"));
  const sortie = join(dir, "sortie");
  writeFileSync(sortie, `#!/usr/bin/env bun
let a = process.argv.slice(2); const viaJson = a[0] === "-o"; if (viaJson) a = a.slice(2); if (a[1] === "--") a.splice(1,1); const [cmd, id, spec] = a; const args = a;
if (cmd !== "port") process.exit(2);
const [local, remote] = spec.split(":");
process.stderr.write("==> 127.0.0.1:" + local + " -> 127.0.0.1:" + remote + " on " + id + "\\n");
await Bun.sleep(60_000);
`, { mode: 0o700 });
  const realSpawn = Bun.spawn;
  const wait = Promise.withResolvers<never>();
  const seen: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => { seen.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try {
    Bun.spawn = ((...args: Parameters<typeof realSpawn>) => {
      const proc = realSpawn(...args);
      // The fake forward hangs until killed, so the real `exited` stays pending
      // during the ready handshake; the rejection below wins the race once the
      // tunnel is ready, however long the spawn took, and stops it.
      const exited = Promise.race([proc.exited, wait.promise]);
      exited.catch(() => {});
      Object.defineProperty(proc, "exited", { value: exited });
      return proc;
    }) as typeof Bun.spawn;
    const tunnels = new PaseoTunnels(sortie);
    try {
      expect(await tunnels.start(id, 6767, async () => 7680)).toBe(true);
      wait.reject(new Error("exit-wait-boom"));
      await until(() => tunnels.port(id) === null);
      expect(tunnels.port(id)).toBeNull();
      await until(() => seen.some((l) => l.includes("paseo tunnel exited promise rejected")));
      expect(seen.some((l) => l.includes("paseo tunnel exited promise rejected") && l.includes("exit-wait-boom"))).toBe(true);
    } finally {
      tunnels.stopAll();
    }
  } finally {
    process.stderr.write = origWrite;
    Bun.spawn = realSpawn;
    rmSync(dir, { recursive: true, force: true });
  }
});

const reservePort = async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = defined(server.port);
  await server.stop(true);
  return port;
};

const waitClosed = (port: number) => until(async () => {
  try {
    await Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() }).stop(true);
    return true;
  } catch {
    return false;
  }
});

test("authenticated Paseo routes validate the session and manage loopback forwards", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-paseo-"));
  const sortie = join(dir, "sortie");
  // sortie could not ask after the second one, which may still answer.
  const entries = [id, second, "20261212-140002"].map((id, i) => ({ id, profile: i < 2 ? "paseo" : "shell", machine: i === 1 ? "unknown" : "running" }));
  writeFileSync(sortie, `#!/usr/bin/env bun
let a = process.argv.slice(2); const viaJson = a[0] === "-o"; if (viaJson) a = a.slice(2); if (a[1] === "--") a.splice(1,1); const [cmd, id, spec] = a; const args = a;
if (viaJson) {
  console.log(cmd === "ls" ? ${JSON.stringify(JSON.stringify({ items: entries }))} : "{}");
} else if (cmd === "ssh") {
  if (!/^[0-9-]+$/.test(id)) process.exit(2);
  console.log(${JSON.stringify(`${build} 7680`)});
  if (args.some((v) => v.includes("agent ls"))) {
    require("node:fs").appendFileSync(import.meta.dir + "/calls", "x");
    await Bun.sleep(150);
    if (id === "${second}") process.exit(124);
    console.log(JSON.stringify([{ status: "running", private: "hidden" }, { status: "idle" }]));

  }
} else if (cmd === "port") {
  const [local, remote] = spec.split(":");
  if (remote !== "7680") process.exit(2);
  Bun.serve({ hostname: "127.0.0.1", port: Number(local), fetch: () => new Response("forward") });
  process.stderr.write("==> 127.0.0.1:" + local + " -> 127.0.0.1:" + remote + " on " + id + "\\n");
}
`, { mode: 0o700 });
  const cfg = { port: 0, sortie, intervalS: 2, profilesDir: dir };
  const server = startServer(cfg, { version: "test", profiles: ["paseo"], backends: ["ssh"] }, "test-token");
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { cookie: "sortie_manager=test-token", origin: base, "content-type": "application/json" };
  const route = (target = id) => `${base}/api/sessions/${target}/paseo`;
  const start = (localPort: number, target = id) => fetch(route(target), { method: "POST", headers: auth, body: JSON.stringify({ localPort }) });
  const local = await reservePort();
  try {
    const probe = () => fetch(route(), { headers: auth });
    const results = await Promise.all([probe(), probe(), probe()]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(readFileSync(join(dir, "calls"), "utf8")).toBe("x");
    expect((await fetch(route())).status).toBe(401);
    expect((await fetch(route(), { method: "DELETE", headers: { ...auth, origin: "http://example.invalid" } })).status).toBe(403);
    expect((await start(local, "20261212-140002")).status).toBe(409);
    expect((await start(0)).status).toBe(400);
    expect(await (await fetch(route(), { headers: auth })).json()).toEqual({ version: "1.2.3-bun.4", localPort: null, agents: { total: 2, running: 1 } });
    expect(readFileSync(join(dir, "calls"), "utf8")).toBe("xx");
    expect(await (await fetch(route(second), { headers: auth })).json()).toEqual({ version: "1.2.3-bun.4", localPort: null, agents: null });
    expect(await (await start(local)).json()).toEqual({ localPort: local });
    expect(await (await fetch(`http://127.0.0.1:${local}`)).text()).toBe("forward");
    // A DELETE for a non-Paseo session or an unknown id is refused, and the live forward above stays.
    expect((await fetch(route("20261212-140002"), { method: "DELETE", headers: auth })).status).toBe(409);
    expect((await fetch(route("20261212-140099"), { method: "DELETE", headers: auth })).status).toBe(409);
    expect(await (await fetch(`http://127.0.0.1:${local}`)).text()).toBe("forward");
    expect((await start(local, second)).status).toBe(502);
    expect(await (await fetch(route(), { method: "DELETE", headers: auth })).json()).toEqual({ localPort: null });
    await waitClosed(local);
    // Restart after DELETE rebinds and actually forwards, not a bare 200 on a
    // dead listener: a start that answered 200 without rebinding would pass the
    // status alone and leave the operator with a broken forward.
    expect(await (await start(local)).json()).toEqual({ localPort: local });
    expect(await (await fetch(`http://127.0.0.1:${local}`)).text()).toBe("forward");
    expect((await fetch(`${base}/api/sessions/${id}/release`, { method: "POST", headers: auth, body: "{}" })).status).toBe(200);
    await waitClosed(local);
    // Restart after session release likewise rebinds and forwards (the release
    // stops the forward with the session, so the next start must own a fresh one).
    expect(await (await start(local)).json()).toEqual({ localPort: local });
    expect(await (await fetch(`http://127.0.0.1:${local}`)).text()).toBe("forward");
  } finally {
    server.stopAll();
    await waitClosed(local);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Paseo forward that closes after ready is logged with its exit code", async () => {
  // A ready forward turning up dead must name itself: the readiness line is
  // already out, so no startup check answers this, and the session would
  // otherwise simply lose its Paseo pane with no trace.
  const dir = mkdtempSync(join(tmpdir(), "sortie-paseo-exitcode-"));
  const sortie = join(dir, "sortie");
  writeFileSync(sortie, `#!/usr/bin/env bun
let a = process.argv.slice(2); if (a[0] === "-o") a = a.slice(2); if (a[1] === "--") a.splice(1,1); const [cmd, id, spec] = a;
if (cmd !== "port") process.exit(2);
const [local, remote] = spec.split(":");
process.stderr.write("==> 127.0.0.1:" + local + " -> 127.0.0.1:" + remote + " on " + id + "\\n");
await Bun.sleep(30);
process.exit(7);
`, { mode: 0o700 });
  const seen: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => { seen.push(String(chunk)); return true; }) as typeof process.stderr.write;
  const tunnels = new PaseoTunnels(sortie);
  try {
    expect(await tunnels.start(id, 6767, async () => 7680)).toBe(true);
    await until(() => tunnels.port(id) === null);
    expect(tunnels.port(id)).toBeNull();
    await until(() => seen.some((l) => l.includes("paseo tunnel exited") && l.includes('"exitCode":7')));
    expect(seen.some((l) => l.includes("paseo tunnel exited") && l.includes('"exitCode":7'))).toBe(true);
  } finally {
    process.stderr.write = origWrite;
    tunnels.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Paseo forward start against an unparseable tunnel probe is refused and logged", async () => {
  // The forward-start read (readPaseo) answers a code-0 unparseable line with
  // null, which the tunnel start folds into its bare 502; the cause must be
  // named in the log, like the GET handler's twin, or a garbled probe reads
  // identically to a refused port.
  const { lines: seen, restore: restoreStderr } = captureStderr();
  const dir = mkdtempSync(join(tmpdir(), "sortie-paseo-badprobe-"));
  const sortie = join(dir, "sortie");
  writeFileSync(sortie, `#!/usr/bin/env bun
let a = process.argv.slice(2); const viaJson = a[0] === "-o"; if (viaJson) a = a.slice(2); if (a[1] === "--") a.splice(1,1); const [cmd, id] = a;
if (viaJson) {
  console.log(cmd === "ls" ? ${JSON.stringify(JSON.stringify({ items: [{ id: "20261212-140003", profile: "paseo", machine: "running" }] }))} : "{}");
} else if (cmd === "ssh") {
  console.log("not-a-paseo-build 7680");
} else if (cmd === "port") {
  process.stderr.write("forward should never start\\n");
}
`, { mode: 0o700 });
  const cfg = { port: 0, sortie, intervalS: 2, profilesDir: dir };
  const server = startServer(cfg, { version: "test", profiles: ["paseo"], backends: ["ssh"] }, "test-token");
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { cookie: "sortie_manager=test-token", origin: base, "content-type": "application/json" };
  const local = await reservePort();
  try {
    const res = await fetch(`${base}/api/sessions/20261212-140003/paseo`, { method: "POST", headers: auth, body: JSON.stringify({ localPort: local }) });
    expect(res.status).toBe(502);
  } finally {
    restoreStderr();
    server.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
  const hits = seen.map((l) => { try { return JSON.parse(l.trim()) as Record<string, unknown>; } catch { return {}; } }).filter((o) => o.msg === "paseo tunnel probe unparseable");
  expect(hits).toHaveLength(1);
  expect(hits[0]).toMatchObject({ id: "20261212-140003", exitCode: 0 });
  expect(String(hits[0]?.stdoutTail)).toContain("not-a-paseo-build");
});

test("Paseo remote port invalid names local and remote ports, not a bare port", async () => {
  const { lines: seen, restore } = captureStderr();
  try {
    const tunnels = new PaseoTunnels("false");
    expect(await tunnels.start(id, 19001, async () => null)).toBe(false);
    expect(await tunnels.start(second, 19002, async () => 70000)).toBe(false);
  } finally {
    restore();
  }
  const hits = seen.flatMap((l) => l.trim().split("\n")).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } }).filter((o) => o.msg === "paseo tunnel remote port invalid");
  expect(hits).toHaveLength(2);
  expect(hits[0]).toMatchObject({ id, localPort: 19001, remotePort: null });
  expect(hits[1]).toMatchObject({ id: second, localPort: 19002, remotePort: 70000 });
  expect(hits[0]?.port).toBeUndefined();
});

test("PaseoTunnels spawns `port <id> <local>:<remote>` without `--` and tolerates CRLF split across chunks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sortie-paseo-crlf-"));
  const sortie = join(dir, "sortie");
  writeFileSync(sortie, `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args.length !== 3 || args[0] !== "port" || args[1] !== ${JSON.stringify(id)}) process.exit(2);
const [local, remote] = args[2]!.split(":");
process.stderr.write("==> 127.0.0.1:" + local + " -> 127.0.0.1:" + remote + " on " + args[1] + "\\r");
await new Promise((r) => setTimeout(r, 10));
process.stderr.write("\\n");
await Bun.sleep(60_000);
`, { mode: 0o700 });
  const local = await reservePort();
  const tunnels = new PaseoTunnels(sortie);
  try {
    expect(await tunnels.start(id, local, async () => 7680)).toBe(true);
    expect(tunnels.port(id)).toBe(local);
  } finally {
    tunnels.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed Paseo startup line is redacted before it is cut for the log", async () => {
  // `sortie port` prints its error where the startup line belongs. A cut at 256 first loses the `@` that marks a password.
  const dir = mkdtempSync(join(tmpdir(), "sortie-paseo-line-"));
  const sortie = join(dir, "sortie");
  writeFileSync(sortie, `#!/bin/sh
printf 'error: %s https://user:%s@host/ refused\\n' "$(printf '%0200d' 0)" hunter2hunter2hunter2hunter2hunter2hunter2hunter2 >&2
exec sleep 60
`, { mode: 0o700 });
  const { lines, restore } = captureStderr();
  const tunnels = new PaseoTunnels(sortie);
  try {
    expect(await tunnels.start(id, 6767, async () => 7680)).toBe(false);
    const line = (JSON.parse(defined(lines.find((l) => l.includes("startup line mismatch")))) as { line: string }).line;
    expect(line).toStartWith("error: 0000");
    expect(line).toContain("https://user:[redacted]@host/");
    expect(line.length).toBeLessThanOrEqual(256);
  } finally {
    tunnels.stopAll();
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Paseo forward ends once a fleet listing shows its session gone, never on a failed or partial listing", async () => {
  // `sortie port` reconnects forever, so nothing else ends the forward of a session pruned here or removed in a shell.
  const dir = mkdtempSync(join(tmpdir(), "sortie-paseo-gone-"));
  const sortie = join(dir, "sortie");
  const reply = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
  const items = (...ids: string[]) => ({ items: ids.map((id) => ({ id, profile: "paseo", machine: "running" })) });
  // Each JSON command answers from its file: `{"error"}` on stderr with exit 1, anything else on stdout.
  writeFileSync(sortie, `#!/usr/bin/env bun
let a = process.argv.slice(2); const viaJson = a[0] === "-o"; if (viaJson) a = a.slice(2); if (a[1] === "--") a.splice(1,1); const [cmd, id, spec] = a;
if (viaJson) {
  const text = require("node:fs").readFileSync(import.meta.dir + "/" + cmd, "utf8");
  if (JSON.parse(text).error) { console.error(text); process.exit(1); }
  console.log(text);
} else if (cmd === "ssh") {
  console.log(${JSON.stringify(`${build} 7680`)});
} else if (cmd === "port") {
  const [local, remote] = spec.split(":");
  Bun.serve({ hostname: "127.0.0.1", port: Number(local), fetch: () => new Response("forward") });
  process.stderr.write("==> 127.0.0.1:" + local + " -> 127.0.0.1:" + remote + " on " + id + "\\n");
}
`, { mode: 0o700 });
  let clock = Date.now();
  const cfg = { port: 0, sortie, intervalS: 2, profilesDir: dir, now: () => clock };
  const server = startServer(cfg, { version: "test", profiles: ["paseo"], backends: ["ssh"] }, "test-token");
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { cookie: "sortie_manager=test-token", origin: base, "content-type": "application/json" };
  const list = async () => {
    clock += 60_000; // past the listing cache
    return (await fetch(`${base}/api/sessions`, { headers: auth })).status;
  };
  const start = (localPort: number) => fetch(`${base}/api/sessions/${id}/paseo`, { method: "POST", headers: auth, body: JSON.stringify({ localPort }) });
  const forwards = async () => (await fetch(`http://127.0.0.1:${local}`)).text();
  const local = await reservePort();
  try {
    reply("ls", items(id, second));
    reply("prune", { removed: [id] });
    expect((await start(local)).status).toBe(200);

    // The listing failed: it says nothing about the session.
    reply("ls", { error: { kind: "internal", message: "state directory unreadable" } });
    expect(await list()).toBe(502);
    expect(await forwards()).toBe("forward");
    // Its forward can still be stopped.
    const stopped = await fetch(`${base}/api/sessions/${id}/paseo`, { method: "DELETE", headers: auth });
    expect([stopped.status, await stopped.json()]).toEqual([200, { localPort: null }]);
    await waitClosed(local);
    reply("ls", items(id, second));
    expect(await list()).toBe(200);
    expect((await start(local)).status).toBe(200);
    // `sortie ls` skips a session file it cannot read and still exits 0.
    reply("ls", items(second));
    reply("status", { error: { kind: "internal", message: `session ${id} is corrupt` } });
    expect(await list()).toBe(200);
    expect(await forwards()).toBe("forward");

    // Removed outside the manager.
    reply("status", { error: { kind: "not_found", message: `no session ${id}` } });
    expect(await list()).toBe(200);
    await waitClosed(local);

    // Pruned here: the listing after the prune is a fresh one.
    reply("ls", items(id, second));
    expect(await list()).toBe(200);
    expect((await start(local)).status).toBe(200);
    reply("ls", items(second));
    expect((await fetch(`${base}/api/prune`, { method: "POST", headers: auth })).status).toBe(200);
    expect((await fetch(`${base}/api/sessions`, { headers: auth })).status).toBe(200);
    await waitClosed(local);
  } finally {
    server.stopAll();
    await waitClosed(local);
    rmSync(dir, { recursive: true, force: true });
  }
});

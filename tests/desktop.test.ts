import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DESKTOP_SCRIPT, viewOnlyFilter, viewOnlyMessageLen } from "../src/desktop.ts";
import { until } from "./fixtures/until.ts";

const u8 = (...a: number[]) => Uint8Array.from(a);
// KeyEvent (4): down=1, pad x2, keysym 0x61 -> 8 bytes.
const keyDown = u8(4, 1, 0, 0, 0, 0, 0, 0x61);
// FramebufferUpdateRequest (3): incremental=1, x,y,w,h -> 10 bytes.
const fbReq = u8(3, 1, 0, 0, 0, 0, 0, 10, 0, 10);
// PointerEvent (5): mask, pad? body is mask(1)+x(2)+y(2) after type -> 6 bytes total.
const ptr = u8(5, 1, 0, 5, 0, 5);
// ClientCutText (6): pad x3, uint32 len=2, "hi" -> 10 bytes.
const cut = u8(6, 0, 0, 0, 0, 0, 0, 2, 0x68, 0x69);

test("desktop script probes python under either name", () => {
  expect(DESKTOP_SCRIPT).toContain("command -v python3");
  expect(DESKTOP_SCRIPT).toContain("command -v python");
  expect(DESKTOP_SCRIPT).toContain("bash or python3/python required");
  // Vanishing /proc entries are expected on a live fleet: stderr must be
  // redirected BEFORE the input redirect, or dash/bash print `cannot open`
  // for the raced entry (redirections apply left to right).
  // Three-digit octal, like the Paseo environ read: BSD `tr` wants `\ooo`;
  // the one-digit `\0` spelling is a GNU convenience the remote may not take.
  expect(DESKTOP_SCRIPT).toContain('tr "\\000" " " 2>/dev/null < $f');
});

test("view-only filter drops keys, pointer and clipboard, passes display requests", () => {
  const { fwd, carry } = viewOnlyFilter(u8(...fbReq, ...keyDown, ...ptr, ...cut, ...fbReq), u8());
  expect([...fwd]).toEqual([...fbReq, ...fbReq]);
  expect(carry.length).toBe(0);
});

test("view-only filter passes the RFB handshake once, then frames messages", () => {
  // noVNC's first bytes are not messages: ProtocolVersion, security type None, shared ClientInit.
  // Held as an unknown type 82, they kept every thumbnail from connecting.
  const text = (s: string) => new TextEncoder().encode(s);
  const run = (parts: Uint8Array[]) => {
    let carry: Uint8Array = u8();
    return parts.map((p) => {
      const r = viewOnlyFilter(p, carry);
      carry = r.carry;
      return [...r.fwd];
    });
  };
  const v38 = text("RFB 003.008\n");
  // Each step is forwarded as it arrives: the server answers one before the client sends the next.
  expect(run([v38, u8(1), u8(1), fbReq, keyDown, fbReq])).toEqual([[...v38], [1], [1], [...fbReq], [], [...fbReq]]);
  // An empty frame before the greeting changes nothing.
  expect(run([u8(), v38, u8(1)])).toEqual([[], [...v38], [1]]);
  // Protocol 3.3 has no security-type byte: the byte after the version is ClientInit.
  const v33 = text("RFB 003.003\n");
  expect(run([v33, u8(1), keyDown, fbReq])).toEqual([[...v33], [1], [], [...fbReq]]);
  // Chunking does not matter, and input directly behind the handshake is still dropped.
  const stream = u8(...v38, 1, 1, ...keyDown, ...fbReq);
  const want = [...v38, 1, 1, ...fbReq];
  expect(run([stream]).flat()).toEqual(want);
  expect(run([...stream].map((b) => u8(b))).flat()).toEqual(want);
  // Unknown versions and security types that add bytes of their own are held, not guessed at.
  expect(run([text("RFB 004.001\n"), u8(1), u8(1), fbReq]).flat()).toEqual([]);
  expect(run([v38, u8(2), new Uint8Array(16), u8(1), fbReq]).flat()).toEqual([...v38]);
  // A login is reported however its bytes arrive, so the caller can end a preview that cannot continue.
  const login = (parts: Uint8Array[]) => { let r = viewOnlyFilter(u8(), u8()); for (const p of parts) r = viewOnlyFilter(p, r.carry); return r.login ?? false; };
  for (const type of [2, 16, 19]) expect([login([v38, u8(type)]), login([u8(...v38, type)])]).toEqual([true, true]);
  for (const parts of [[v38], [v38, u8(1)], [v38, u8(1), u8(1)], [v38, u8(1), u8(1), u8(2)], [v33, u8(1), u8(2)]]) expect(login(parts)).toBe(false);
  // Only the start of the stream is a handshake: a second one is an unknown message.
  expect(run([v38, u8(1), u8(1), fbReq, v38, fbReq]).flat()).toEqual([...v38, 1, 1, ...fbReq]);
});

test("view-only filter drops a clipboard message of any length and forwards what follows it", () => {
  // Over the cap it was held for a message that could not complete, and the preview got no more updates.
  const head = (n: number) => [6, 0, 0, 0, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  // Its bytes would all be update requests, were they framed as messages.
  const inside = (n: number) => Array.from({ length: n }, (_, i) => fbReq[i % fbReq.length] ?? 0);
  for (const signed of [1, -1]) {
    const stream = u8(...fbReq, ...head(signed * 9000), ...inside(9000), ...keyDown, ...fbReq);
    for (const step of [1, 7, 4096, stream.length]) {
      let carry: Uint8Array = u8();
      const sent: number[] = [];
      for (let at = 0; at < stream.length; at += step) {
        const r = viewOnlyFilter(stream.subarray(at, at + step), carry);
        carry = r.carry;
        expect(carry.length).toBeLessThan(20);
        sent.push(...r.fwd);
      }
      expect(sent, `${signed * 9000} bytes in steps of ${step}`).toEqual([...fbReq, ...fbReq]);
    }
  }
});

test("view-only filter holds a partial message across chunks", () => {
  const first = viewOnlyFilter(u8(...keyDown.slice(0, 3)), u8());
  expect(first.fwd.length).toBe(0);
  expect(first.carry.length).toBe(3);
  const second = viewOnlyFilter(u8(...keyDown.slice(3), ...fbReq), first.carry);
  expect([...second.fwd]).toEqual([...fbReq]);
  expect(second.carry.length).toBe(0);
});

test("view-only filter frames a genuine noVNC SetExtendedDesktopSize (screen count at byte 6)", () => {
  // noVNC setDesktopSize wire form: type, pad, width u16, height u16, number-of-screens u8, pad u8, then 16 bytes per screen.
  const one = u8(251, 0, 0, 200, 0, 100, 1, 0, ...new Array(16).fill(0));
  expect(viewOnlyMessageLen(one, 251)).toBe(24);
  const m251 = new Uint8Array(40);
  m251[0] = 251;
  m251[6] = 2;
  m251.set(keyDown, 16); // payload bytes that look like a KeyEvent stay inert inside the message
  const fb = u8(...fbReq);
  const { fwd, carry } = viewOnlyFilter(u8(...m251, ...fb), u8());
  expect([...fwd]).toEqual([...m251, ...fb]);
  expect(carry.length).toBe(0);
  expect(viewOnlyMessageLen(m251, 251)).toBe(40);
});

test("view-only lens handle count-prefixed and extended forms", () => {
  expect(viewOnlyMessageLen(u8(2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0), 2)).toBe(12);
  expect(viewOnlyMessageLen(u8(5, 0x81, 0, 1, 0, 1, 0), 5)).toBe(7);
  expect(viewOnlyMessageLen(u8(5, 0x01, 0, 1, 0, 1), 5)).toBe(6);
  expect(viewOnlyMessageLen(u8(6, 0, 0, 0, 0xff, 0xff, 0xff, 0xfe, 1, 2), 6)).toBe(10);
  expect(viewOnlyMessageLen(u8(99, 0, 0, 0), 99)).toBe(0);
});

test("view-only filter frames multi-screen SetExtendedDesktopSize whole, so payload cannot land on a KeyEvent boundary", () => {
  // 251 with 2 screens is 40 bytes; framing it as 24 desyncs the VNC server, which then reads the
  // next allowed message's payload as a new message. The payload KeyEvent must stay inert payload.
  const m251 = new Uint8Array(40);
  m251[0] = 251;
  m251[6] = 2;
  const enc = new Uint8Array(36);
  enc[0] = 2;
  enc[3] = 8;
  enc.set(keyDown, 16);
  const { fwd, carry } = viewOnlyFilter(u8(...m251, ...enc), u8());
  expect(fwd[40]).toBe(2);
  expect([...fwd]).toEqual([...m251, ...enc]);
  expect(carry.length).toBe(0);
  expect(viewOnlyMessageLen(m251, 251)).toBe(40);
  expect(viewOnlyMessageLen(u8(251, 0, 0, 200, 0, 100, 1, 0, ...new Array(16).fill(0)), 251)).toBe(24);
  expect(viewOnlyMessageLen(u8(248, 0, 0, 0, 0, 0, 0, 2, 5, 65, 66, 67, 68, 69), 248)).toBe(14);
});

test("view-only filter copies the held tail instead of pinning the whole chunk buffer", () => {
  // A 16 MiB WS chunk (Bun's max payload) holding one allowed message then unknown
  // bytes: the <=4096-byte carry must not keep the 16 MiB buffer alive for the
  // socket's life, nor let later messages grow it.
  const chunk = new Uint8Array(16 * 1024 * 1024 + 10);
  chunk.set([3, 1, 0, 0, 0, 0, 0, 10, 0, 10], 0);
  chunk.fill(99, 10);
  const { fwd, carry } = viewOnlyFilter(chunk, new Uint8Array(0));
  expect(fwd).toEqual(new Uint8Array([3, 1, 0, 0, 0, 0, 0, 10, 0, 10]));
  expect(carry.length).toBe(4096);
  expect(carry.buffer.byteLength).toBe(4096);
});

test("view-only filter does not grow the carry without bound on unknown or oversized messages", () => {
  const cutHead = u8(6, 0, 0, 0, 0x80, 0, 0, 0);
  let held = viewOnlyFilter(cutHead, u8()).carry;
  for (let i = 0; i < 10000; i++) held = viewOnlyFilter(u8(65), held).carry;
  expect(held.length).toBeLessThanOrEqual(8 + 255 * 16 + 8);
  const small = u8(6, 0, 0, 0, 0, 0, 0, 2, 0x68, 0x69);
  expect(viewOnlyFilter(small, u8()).fwd.length).toBe(0);
  expect(viewOnlyFilter(small, u8()).carry.length).toBe(0);
});

test("view-only filter holds a split variable-length message whole instead of forwarding a zero-padded prefix", () => {
  // SetEncodings (2) with one encoding is 8 bytes; the 4-byte head alone must hold,
  // never forward with invented zero payload the server would frame as the next message.
  const enc = u8(2, 0, 0, 1, 0xaa, 0xbb, 0xcc, 0xdd);
  expect(viewOnlyMessageLen(enc.subarray(0, 4), 2)).toBe(0);
  const first = viewOnlyFilter(enc.subarray(0, 4), u8());
  expect(first.fwd.length).toBe(0);
  expect([...first.carry]).toEqual([2, 0, 0, 1]);
  const second = viewOnlyFilter(enc.subarray(4), first.carry);
  expect([...second.fwd]).toEqual([...enc]);
  expect(second.carry.length).toBe(0);
});

test("view-only filter does not frame an extended pointer event from its short prefix", () => {
  // PointerEvent (5) with the 0x80 marker is 7 bytes; its 6-byte prefix is the short form.
  // Framing it as 6 would let the 7th byte (here a KeyEvent type) start the next message.
  const ext = u8(5, 0x81, 0, 1, 0, 1, 0);
  expect(viewOnlyMessageLen(ext.subarray(0, 6), 5)).toBe(0);
  expect(viewOnlyMessageLen(ext, 5)).toBe(7);
  const stream = u8(...ext, 3, 1, 0, 0, 0, 0, 0, 10, 0, 10);
  const bytewise: number[] = [];
  let carry: Uint8Array = u8();
  for (const b of stream) {
    const r = viewOnlyFilter(u8(b), carry);
    bytewise.push(...r.fwd);
    carry = r.carry;
  }
  expect(bytewise).toEqual([3, 1, 0, 0, 0, 0, 0, 10, 0, 10]);
});

test("desktop script connects through python3 where bash is absent, and fails closed with neither", async () => {
  // A musl/BusyBox machine may carry python3 without bash: /dev/tcp is bash-only, so a
  // bash-named connector 127s the whole desktop there. The script discovers the port in
  // the outer sh (everywhere) and probes for bash, falling back to a python3 socket pump.
  // Run it under sh exactly as sortie ssh via the login shell would, against a loopback
  // echo server standing in for the VNC server, with PATH restricted two ways.
  const py = Bun.which("python3");
  const sh = Bun.which("sh");
  // python3/sh are gate prerequisites (README), not optional extras: a missing
  // one must fail naming it, never pass as a silent early return (the false
  // green that hid this suite until the docs named it).
  if (!py || !sh) throw new Error(`test prerequisite missing from PATH: ${!py ? "python3" : "sh"} (install python3; see README)`);
  // The script discovers the port by scanning /proc cmdlines, last match wins: a host
  // already running a VNC server (a dev box serving its own desktop) would win over the
  // fake below depending on pid order, so that precondition cannot pin anything here.
  // No /proc (macOS CI): discovery cannot see the fake, so the script dials the 5901
  // default. Remotes are Linux; the leg is pinned on the Linux CI runner. Both skips
  // name themselves on stderr so the run log shows what did not run and why.
  if (!existsSync("/proc/self/cmdline")) {
    console.error("SKIP desktop python3-fallback: no /proc on this host (pinned on the Linux CI leg)");
    return;
  }
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    let cmd: string;
    try { cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8"); } catch { continue; }
    if (/vnc[\s\S]*-rfbport/.test(cmd)) {
      console.error(`SKIP desktop python3-fallback: host already runs a VNC server (pid ${pid}); its cmdline would win discovery over the fake`);
      return;
    }
  }
  const srv = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(sock, data) {
        sock.write(new Uint8Array([82, 70, 66, 45])); // "RFB-"
        sock.write(data);
        sock.end();
      },
    },
  });
  const port = defined(srv.port);
  // A fake VNC server process whose cmdline names the port, as TigerVNC's does.
  const fake = Bun.spawn(["bash", "-c", `exec -a "vncserver -rfbport ${port}" sleep 30`], { stdout: "ignore", stderr: "ignore" });
  const root = join(import.meta.dir, "..", ".scratch", `desktop-nobash-${Bun.randomUUIDv7()}`);
  const binOnlyPy = join(root, "bin-py");
  const binNeither = join(root, "bin-none");
  mkdirSync(binOnlyPy, { recursive: true });
  mkdirSync(binNeither, { recursive: true });
  try {
    // PATH with grep/tr/python3 (python leg + discovery) but no bash.
    for (const [tool, dst] of [["grep", binOnlyPy], ["tr", binOnlyPy], ["cat", binOnlyPy], ["python3", binOnlyPy], ["grep", binNeither], ["tr", binNeither], ["cat", binNeither]] as const) {
      const real = Bun.which(tool);
      if (!real) throw new Error(`test prerequisite missing from PATH: ${tool}`);
      await Bun.spawn(["ln", "-s", real, join(dst, tool)]).exited;
    }
    // Poll /proc for the fake's cmdline instead of a fixed 300 ms: a loaded CI
    // host could still be starting the fake when the script scanned, and the
    // script would dial the 5901 default — failing (or worse, passing against
    // a real VNC server on 5901) for timing, not behaviour.
    await until(() => readdirSync("/proc").some((pid) => {
      if (!/^\d+$/.test(pid)) return false;
      try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(`-rfbport ${port}`); } catch { return false; /* raced exit */ }
    }));
    const run = async (bin: string) => {
      const proc = Bun.spawn([sh, "-c", DESKTOP_SCRIPT], { env: { PATH: bin }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      // Register the process if it ever becomes a promise-holding handle, then feed stdin.
      proc.stdin.write("hello-vnc");
      proc.stdin.end();
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      return { code, out };
    };
    expect(await run(binOnlyPy)).toEqual({ code: 0, out: "RFB-hello-vnc" });
    const neither = await run(binNeither);
    expect(neither.code).not.toBe(0);
    expect(neither.out).toBe("");
  } finally {
    fake.kill();
    srv.stop(true);
    rmSync(root, { recursive: true });
  }
});

test("desktop script ends when either side of the bridge closes", async () => {
  // `cat >&3` alone in the foreground outlived a closed VNC server until the client next typed,
  // which a view-only thumbnail never does: a dead desktop stayed on screen and held its slot.
  if (!Bun.which("bash")) throw new Error("test prerequisite missing from PATH: bash");
  const connector = /bash -c '([^']+)' _ "\$port"/.exec(DESKTOP_SCRIPT)?.[1];
  if (!connector) throw new Error("DESKTOP_SCRIPT has no bash connector");
  let closeServer = false;
  const srv = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(sock) { sock.write("RFB-"); if (closeServer) sock.end(); },
      data(sock, data) { sock.write(data); },
    },
  });
  const bridge = () => Bun.spawn(["bash", "-c", connector, "_", String(srv.port)], { stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  try {
    // Client gone (stdin EOF), server still open; bytes reach both ways first.
    const live = bridge();
    const reader = live.stdout.getReader();
    let got = "";
    live.stdin.write("hi");
    live.stdin.flush();
    while (got.length < 6) {
      const { done, value } = await reader.read();
      if (done) break;
      got += new TextDecoder().decode(value);
    }
    expect(got).toBe("RFB-hi");
    live.stdin.end();
    expect(await live.exited).toBe(0);
    // Server gone, client stdin held open.
    closeServer = true;
    const dead = bridge();
    expect(await dead.exited).toBe(0);
    expect(await new Response(dead.stdout).text()).toBe("RFB-");
    dead.stdin.end();
  } finally {
    srv.stop(true);
  }
}, 60_000);

test("the python bridge keeps a large paste whole while the VNC server is busy", async () => {
  // A 0.5 s socket timeout covered sends too: a server that stopped reading for that long with
  // more waiting than the kernel holds lost the rest of the paste and all input after it.
  const py = Bun.which("python3");
  if (!py) throw new Error("test prerequisite missing from PATH: python3");
  const code = /exec \$py -c '([^']+)' "\$port"/.exec(DESKTOP_SCRIPT)?.[1];
  if (!code) throw new Error("DESKTOP_SCRIPT has no python connector");
  const { createServer } = await import("node:net");
  const paste = 24 * 1024 * 1024; // past what loopback buffers hold
  let got = 0;
  const ended = Promise.withResolvers<void>();
  const srv = createServer({ allowHalfOpen: true }, (sock) => {
    setTimeout(() => {
      sock.on("data", (d) => { got += d.length; if (got >= paste) sock.end("done"); });
      sock.on("end", () => { sock.end(); });
      sock.on("close", () => { ended.resolve(); });
    }, 1_000);
  });
  await new Promise<void>((resolve) => { srv.listen(0, "127.0.0.1", () => { resolve(); }); });
  const bridge = Bun.spawn([py, "-c", code, String((srv.address() as { port: number }).port)], { stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  try {
    void Promise.resolve(bridge.stdin.write(new Uint8Array(paste))).catch(() => {});
    void Promise.resolve(bridge.stdin.flush()).catch(() => {});
    expect([await new Response(bridge.stdout).text(), await bridge.exited]).toEqual(["done", 0]);
    await ended.promise;
    expect(got).toBe(paste);
  } finally {
    bridge.kill();
    srv.close();
  }
}, 60_000);

test("the python bridge sends on the rest of a block that was written in part", async () => {
  // A write cut short by a stopped and continued process (a paused container, a suspended host)
  // returns the bytes it took. The rest was dropped, and every later screen byte was misplaced.
  const py = Bun.which("python3");
  if (!py) throw new Error("test prerequisite missing from PATH: python3");
  const code = /exec \$py -c '([^']+)' "\$port"/.exec(DESKTOP_SCRIPT)?.[1];
  if (!code) throw new Error("DESKTOP_SCRIPT has no python connector");
  const screen = Uint8Array.from({ length: 100_000 }, (_, i) => i % 251);
  const { createServer } = await import("node:net");
  const srv = createServer((sock) => { sock.end(screen); });
  await new Promise<void>((resolve) => { srv.listen(0, "127.0.0.1", () => { resolve(); }); });
  const shortWrites = "import os\nwrite=os.write\nos.write=lambda fd,d: write(fd,d[:1000])\n";
  const bridge = Bun.spawn([py, "-c", shortWrites + code, String((srv.address() as { port: number }).port)], { stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  try {
    const got = await new Response(bridge.stdout).bytes();
    expect([got.length, await bridge.exited]).toEqual([screen.length, 0]);
    expect(Buffer.compare(got, screen)).toBe(0);
  } finally {
    bridge.kill();
    srv.close();
  }
}, 60_000);

test("desktop script finds the VNC port on a command line or among the listeners, in a zsh login shell too", async () => {
  // zsh does not split an unquoted `$a`: the scan saw one word and dialed the 5901 default.
  if (!existsSync("/proc/self/cmdline")) {
    console.error("SKIP desktop port scan: no /proc on this host (pinned on the Linux CI leg)");
    return;
  }
  const scan = DESKTOP_SCRIPT.slice(0, DESKTOP_SCRIPT.indexOf("if command -v bash"));
  const root = join(import.meta.dir, "..", ".scratch", `desktop-scan-${Bun.randomUUIDv7()}`);
  mkdirSync(root, { recursive: true });
  // Canned cmdlines stand in for /proc, so a VNC server on this host cannot win the scan.
  const cmdline = (name: string, ...argv: string[]) => writeFileSync(join(root, name), `${argv.join("\0")}\0`);
  cmdline("1", "sh", "-c", "grep -rfbport 7777"); // not a VNC server
  cmdline("2", "/usr/bin/Xtigervnc", ":2", "-localhost", "-rfbport", "5902", "-SecurityTypes", "None");
  cmdline("3", "vncviewer", "-rfbport", "none");
  // The kernel's tables: local address, peer, state (0A listens). `sortie screenshot` takes the lowest of these too.
  const table = (name: string, ...rows: [local: string, state: string][]) =>
    writeFileSync(join(root, name), `  sl  local_address rem_address   st\n${rows.map(([local, state], n) => `   ${n}: ${local} 00000000:0000 ${state} 00000000:00000000\n`).join("")}`);
  table("net-tcp",
    ["0100007F:170B", "0A"], // 5899 and 6000 are outside the range
    ["0100007F:1770", "0A"],
    ["0100007F:170C", "01"], // a connection, not a listener
    ["0200A8C0:170D", "0A"], // another address does not answer on 127.0.0.1
    ["0100007F:1713", "0A"],
    ["0100007F:171E", "0A"]);
  table("net-tcp6", ["00000000000000000000000001000000:170E", "0A"], ["00000000000000000000000000000000:1710", "0A"]);
  table("none");
  const found = async (shell: string, cmdlines: string, tcp: string, tcp6: string) => {
    const p = Bun.spawn([shell, "-c", `${scan.replace("/proc/[0-9]*/cmdline", cmdlines).replace("/proc/net/tcp ", `${tcp} `).replace("/proc/net/tcp6", tcp6)} echo "$port"`], { stdout: "pipe", stderr: "pipe" });
    return [await new Response(p.stdout).text(), await new Response(p.stderr).text()];
  };
  try {
    for (const shell of ["sh", "bash", "zsh"]) {
      if (!Bun.which(shell)) { console.error(`SKIP desktop port scan under ${shell}: not on PATH`); continue; }
      const [tcp, tcp6, none] = [join(root, "net-tcp"), join(root, "net-tcp6"), join(root, "none")];
      expect(await found(shell, `${root}/[0-9]*`, tcp, tcp6), shell).toEqual(["5902\n", ""]);
      // `Xvnc :19` names no port: the listener does.
      expect(await found(shell, `${root}/1`, tcp, none), shell).toEqual(["5907\n", ""]);
      expect(await found(shell, `${root}/1`, tcp, tcp6), shell).toEqual(["5904\n", ""]);
      expect(await found(shell, `${root}/1`, none, none), shell).toEqual(["5901\n", ""]);
      expect(await found(shell, `${root}/1`, `${root}/absent`, `${root}/absent`), shell).toEqual(["5901\n", ""]);
    }
  } finally {
    rmSync(root, { recursive: true });
  }
});

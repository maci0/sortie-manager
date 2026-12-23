import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Collector, stallMsFor } from "../src/collector.ts";
import { Registry } from "../src/registry.ts";
import { COMPONENTS_TIMEOUT_S, componentsScript } from "../src/components.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";

// Check componentsScript literally for gauntlet-first order, its exit code even on
// microagent success and --check reaching both. A fake sortie executable feeds real @@framed
// output through Collector to verify parsed info/sample delivery and clean shutdown.

test("componentsScript runs gauntlet first, preserves its exit code, and --check reaches both", () => {
  const id = "20261211-122115";
  const bin = `~/.sortie/${id}/bin`;
  // Each binary runs under the remote `timeout` where one exists (capability
  // probe, plain `timeout N` as in stats.ts): the terminal caller has no
  // bound, so a wedged download must not pin the dedup claim forever. The
  // bound exceeds the HTTP whole-run bound (COMPONENTS_TIMEOUT_MS in
  // server.ts), so a healthy slow download is never cut by this leg.
  const run = (name: string, c: string) => `if command -v timeout >/dev/null 2>&1; then timeout $fg ${COMPONENTS_TIMEOUT_S} ${bin}/${name} update${c}; else ${bin}/${name} update${c}; fi`;
  const fg = "fg=--foreground; timeout $fg 1 true 2>/dev/null || fg=; ";
  expect(COMPONENTS_TIMEOUT_S).toBeGreaterThan(600);
  expect(componentsScript(id, false)).toBe(`${fg}${run("gauntlet", "")}; g=$?; ${run("microagent", "")} && exit $g`);
  expect(componentsScript(id, true)).toBe(`${fg}${run("gauntlet", " --check")}; g=$?; ${run("microagent", " --check")} && exit $g`);
  // The id is spliced into a remote shell command: anything but sortie's id shape
  // (8 or legacy 4 digits, hyphen, 6 digits) must be refused here, not trusted to callers.
  for (const bad of ["x; reboot", "20261211-122115; reboot", "../20261211-122115", "20261211_122115", "20261211-122115\nreboot", "$(reboot)", "", "2026121-122115"]) {
    expect(() => componentsScript(bad, false), bad).toThrow("invalid session id");
    expect(() => componentsScript(bad, true), bad).toThrow("invalid session id");
  }
  // The legacy MMDD form is a valid session id and splices as-is.
  expect(componentsScript("1211-122115", false)).toContain("~/.sortie/1211-122115/bin/gauntlet update");
});

test("componentsScript exit plumbing: gauntlet failure survives microagent success, microagent failure wins", async () => {
  // componentsScript is ~/.sortie/<id>/bin/{gauntlet,microagent}; HOME is the fixture home.
  // componentsScript splices a sortie id (YYYYMMDD-HHMMSS, 8 digits, hyphen, 6 digits); the fixture id satisfies SESSION_ID.
  const id = "20261211-122115";
  const bin = join(import.meta.dir, "..", ".scratch", "collector-components", ".sortie", id, "bin");
  const dir = join(import.meta.dir, "..", ".scratch", "collector-components");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(bin, { recursive: true });
  const script = (name: string, gauntlet: number, micro: number) => {
    writeFileSync(join(bin, "gauntlet"), `#!/bin/sh\necho "gauntlet:$@"\nexit ${gauntlet}\n`, { mode: 0o755 });
    writeFileSync(join(bin, "microagent"), `#!/bin/sh\necho "microagent:$@"\nexit ${micro}\n`, { mode: 0o755 });
    chmodSync(join(bin, "gauntlet"), 0o755);
    chmodSync(join(bin, "microagent"), 0o755);
    // "~" in the script is the login home of the ssh user; HOME points it at the fixture tree.
    // A valid session id: componentsScript refuses any id it cannot splice into the remote shell.
    return componentsScript(id, name === "check");
  };
  const run = async (name: string, gauntlet: number, micro: number) => {
    const p = Bun.spawn(["bash", "-c", script(name, gauntlet, micro)], {
      env: { ...process.env, HOME: dir },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(p.stdout).text();
    return { out, code: await p.exited };
  };
  try {
    // A terminal sends Ctrl-C to its foreground group: GNU timeout moved the updater out of it.
    const both = script("update", 0, 0);
    writeFileSync(join(bin, "gauntlet"), "#!/bin/sh\nps -o pgid= -p $$\n");
    const p = Bun.spawn(["bash", "-c", `ps -o pgid= -p $$; ${both}`], { env: { ...process.env, HOME: dir }, stdout: "pipe", stderr: "pipe" });
    const [shell, updater] = (await new Response(p.stdout).text()).split("\n").map((l) => l.trim());
    expect(shell).toMatch(/^\d+$/);
    expect(updater).toBe(shell);
    // gauntlet fails (3), microagent succeeds: whole script must exit 3, not 0.
    expect(await run("update", 3, 0)).toEqual({ out: "gauntlet:update\nmicroagent:update\n", code: 3 });
    // gauntlet ok, microagent fails: script exits with microagent's code.
    expect(await run("update", 0, 7)).toEqual({ out: "gauntlet:update\nmicroagent:update\n", code: 7 });
    // check mode: --check reaches both binaries.
    expect(await run("check", 0, 0)).toEqual({ out: "gauntlet:update --check\nmicroagent:update --check\n", code: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Collector streams parsed info and metrics to subscribers and stops without a retry", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "collector-stream");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const fake = join(dir, "fake-sortie");
  // stdout: one @@info frame then one @@uptime/@@loadavg frame (parseSample needs at least those).
  writeFileSync(
    fake,
    [
      "#!/bin/sh",
      "printf '%s\\n' '@@info' '@@ostype' 'Linux' '@@osrelease' '6.12' '@@arch' 'x86_64' '@@hostname' 'vm-1' '@@cpuinfo' 'processor\t: 0' '@@os-release' 'PRETTY_NAME=\"Ubuntu 24.04\"' '@@smaps' 'KernelPageSize:        4 kB' '@@end'",
      "printf '%s\\n' '@@uptime' '100.00 9000.00' '@@loadavg' '1.00 1.00 1.00 1/1 1' '@@end'",
      "sleep 60",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(fake, 0o755);
  const sent: string[] = [];
  const c = new Collector({ sortie: fake, intervalS: 1 }, "20261211-122115");
  c.subs.add({ send: (s: string) => sent.push(s) });
  try {
    c.start();
    const deadline = Date.now() + 5_000;
    while (sent.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(sent).toHaveLength(2);
    const first = JSON.parse(defined(sent[0])) as { t: string; info: { hostname: string; cpus: number } };
    expect(first.t).toBe("info");
    expect(first.info.hostname).toBe("vm-1");
    expect(first.info.cpus).toBe(1);
    expect(c.info?.hostname).toBe("vm-1");
    const second = JSON.parse(defined(sent[1])) as { t: string; m: { load: unknown } };
    expect(second.t).toBe("m");
    expect(c.last).not.toBeNull();
  } finally {
    c.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Collector stops a stream whose only subscriber died on send", async () => {
  // A socket that throws on send is dropped from subs; when it was the last one,
  // the stream must stop instead of running unwatched until it exits on its own.
  const dir = join(import.meta.dir, "..", ".scratch", "collector-dead-subs");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const fake = join(dir, "fake-sortie");
  writeFileSync(
    fake,
    [
      "#!/bin/sh",
      "printf '%s\\n' '@@info' '@@ostype' 'Linux' '@@osrelease' '6.12' '@@arch' 'x86_64' '@@hostname' 'vm-1' '@@cpuinfo' 'processor\t: 0' '@@os-release' 'PRETTY_NAME=\"Ubuntu 24.04\"' '@@smaps' 'KernelPageSize:        4 kB' '@@end'",
      "sleep 60",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(fake, 0o755);
  const c = new Collector({ sortie: fake, intervalS: 1 }, "20261211-122115");
  c.subs.add({
    send: () => {
      throw new Error("dead socket");
    },
  });
  try {
    c.start();
    const deadline = Date.now() + 5_000;
    while (c.subs.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(c.subs.size).toBe(0);
    await new Promise((r) => setTimeout(r, 100));
    // A stop detaches the stream (no live proc a restart could race); the
    // observable half is c.info/c.last cleared below.
    expect((c as unknown as { proc: unknown }).proc).toBeNull();
    // The send()-stop must also drop replayable state: this collector stays parked in the
    // server's map, and a later watcher must not be replayed the dead stream's info (its
    // restart may fail to spawn, which is exactly when the stale replay would show).
    expect(c.info).toBeNull();
    expect(c.last).toBeNull();
  } finally {
    c.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Collector releases its streaming slot once: on stop, and on a dead stream with no retry pending", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "collector-slot");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const fake = join(dir, "fake-sortie");
  const calls = join(dir, "calls");
  writeFileSync(fake, `#!/bin/sh\necho spawn >> "${calls}"\nprintf '%s\\n' '@@info' '@@end'\nsleep 60\n`, { mode: 0o755 });
  chmodSync(fake, 0o755);
  let released = 0;
  let claimed = 0;
  const seen: unknown[] = [];
  const c = new Collector({ sortie: fake, intervalS: 1 }, "20261211-122115", (col) => {
    released++;
    seen.push(col);
  }, undefined, undefined, () => { claimed++; return true; });
  c.subs.add({ send: () => {} });
  const spawns = () => { try { return readFileSync(calls, "utf8").split("\n").filter(Boolean).length; } catch { return 0; } };
  try {
    c.start();
    // Poll for the observable spawn (the fake's own record) instead of a fixed
    // 100 ms or the private slot count: on a loaded CI host the spawn had not
    // happened yet at 100 ms, so released==0 then stop()==1 passed even if
    // start() never spawned (stop would still release once).
    const tick = () => new Promise((r) => setTimeout(r, 10));
    const deadline = Date.now() + 5_000;
    while (spawns() < 1 && Date.now() < deadline) await tick();
    expect(spawns()).toBe(1);
    expect(released).toBe(0);
    // The server-side claim fires with the spawn, once per acquire.
    expect(claimed).toBe(1);
    c.stop();
    expect(released).toBe(1);
    expect(seen).toEqual([c]);
    // A second stop (close handler, then release) must not double-release.
    c.stop();
    expect(released).toBe(1);
    // A fresh stream on the same collector re-takes the slot and spawns again.
    c.subs.add({ send: () => {} });
    c.start();
    while (spawns() < 2 && Date.now() < deadline) await tick();
    expect(spawns()).toBe(2);
    expect(released).toBe(1);
    // Revive re-claims server-side too: without the mirror claim the server's
    // live-stream count stays short by one per revive (cap under-count).
    expect(claimed).toBe(2);
    c.stop();
    expect(released).toBe(2);
  } finally {
    c.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a refused server slot claim defers the spawn instead of overshooting the streaming cap", async () => {
  // The server room check runs at collector construction; a retry or revive re-claims long
  // after it. The claim must therefore be able to refuse, and the collector must not spawn
  // (or hold a slot) on refusal: an unconditional claim overshot STREAMING_MAX by one per
  // re-claiming collector. "No spawn" is the fake's own record, not the private slot count.
  const dir = join(import.meta.dir, "..", ".scratch", "collector-claim-refused");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const fake = join(dir, "fake-sortie");
  const calls = join(dir, "calls");
  writeFileSync(fake, `#!/bin/sh\necho spawn >> "${calls}"\nprintf '%s\\n' '@@info' '@@end'\nsleep 60\n`, { mode: 0o755 });
  chmodSync(fake, 0o755);
  let released = 0;
  let admit = false;
  const sent: string[] = [];
  const c = new Collector({ sortie: fake, intervalS: 1 }, "20261211-122115", () => { released++; }, undefined, undefined, () => admit);
  c.subs.add({ send: (s: string) => sent.push(s) });
  const spawns = () => { try { return readFileSync(calls, "utf8").split("\n").filter(Boolean).length; } catch { return 0; } };
  try {
    c.start();
    expect(spawns()).toBe(0);
    expect(sent.some((s) => s.includes("streaming cap reached"))).toBe(true);
    expect(released).toBe(0);
    // Admission opens: the deferred retry claims and spawns normally, exactly one release.
    admit = true;
    c.start();
    const deadline = Date.now() + 5_000;
    while (spawns() < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(spawns()).toBe(1);
    c.stop();
    expect(released).toBe(1);
  } finally {
    c.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("production stall bound exceeds the sample period at every config interval", () => {
  // Fixed 60s raced the second sample at intervalS=60 (config max).
  for (const s of [1, 2, 30, 60]) expect(stallMsFor(s), `interval ${s}`).toBeGreaterThan(s * 1000);
  expect(stallMsFor(2)).toBe(60_000);
  expect(stallMsFor(60)).toBe(150_000);
});

test("Collector and its stall bound refuse a non-count interval or stall at construction", () => {
  // A NaN interval armed the watchdog on a 1 ms timer killing every healthy stream;
  // the remote script already refused the same values at spawn, so the stream's own
  // invariants name them at construction instead. Production shapes still construct.
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => stallMsFor(bad), String(bad)).toThrow("interval must be a positive integer");
    expect(() => new Collector({ sortie: "/no/such/sortie", intervalS: bad }, "20261211-122115"), String(bad)).toThrow("interval must be a positive integer");
  }
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => new Collector({ sortie: "/no/such/sortie", intervalS: 1, stallMs: bad }, "20261211-122115"), String(bad)).toThrow("stall must be a positive integer");
  }
  expect(() => new Collector({ sortie: "/no/such/sortie", intervalS: 1 }, "--help")).toThrow("invalid session id");
  expect(() => new Collector({ sortie: "/no/such/sortie", intervalS: 1 }, "bad;id")).toThrow("invalid session id");
  expect(new Collector({ sortie: "/no/such/sortie", intervalS: 1 }, "20261211-122115")).toBeInstanceOf(Collector);
  expect(new Collector({ sortie: "/no/such/sortie", intervalS: 1, stallMs: 250 }, "20261211-122115")).toBeInstanceOf(Collector);
  // Past signed 32-bit ms one JS timer clamps to 1 ms, firing the watchdog at once on a
  // healthy stream: the largest armable stall passes, one ms past it (and the interval
  // naming it) refuses at construction instead.
  expect(stallMsFor(1_073_726)).toBeLessThanOrEqual(2_147_483_647);
  expect(() => stallMsFor(1_073_727), "interval past timer ceiling").toThrow("interval must be a positive integer");
  expect(() => stallMsFor(Number.MAX_SAFE_INTEGER), "safe but unarmable interval").toThrow("interval must be a positive integer");
  expect(() => new Collector({ sortie: "/no/such/sortie", intervalS: 2_000_000 }, "20261211-122115"), "interval past timer ceiling").toThrow("interval must be a positive integer");
  expect(() => new Collector({ sortie: "/no/such/sortie", intervalS: 1, stallMs: 2_147_483_648 }, "20261211-122115"), "stall past timer ceiling").toThrow("stall must be a positive integer");
  expect(new Collector({ sortie: "/no/such/sortie", intervalS: 1, stallMs: 2_147_483_647 }, "20261211-122115")).toBeInstanceOf(Collector);
});

test("Collector kills a stream that stalls without samples and reports down", async () => {
  // A fake sortie that accepts the channel, prints a banner, then hangs: the
  // stall watchdog must kill it (proc exits, `down` sent naming the stall)
  // instead of leaving the pane on "opening…" with the stream pinned for the
  // subscriber's lifetime. cfg.stallMs is the test seam (250 ms here).
  const dir = join(import.meta.dir, "..", ".scratch", "collector-stall");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const fake = join(dir, "fake-sortie");
  writeFileSync(fake, "#!/bin/sh\necho banner-not-frames\nsleep 60\n", { mode: 0o755 });
  chmodSync(fake, 0o755);
  const sent: string[] = [];
  const c = new Collector({ sortie: fake, intervalS: 1, stallMs: 250 }, "20261211-122115");
  c.subs.add({ send: (s: string) => sent.push(s) });
  try {
    c.start();
    const deadline = Date.now() + 5_000;
    while (!sent.some((s) => s.includes("stalled")) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(sent.some((s) => s.includes("stalled"))).toBe(true);
    const down = JSON.parse(defined(sent.find((s) => s.includes("stalled")))) as { t: string; message: string };
    expect(down.t).toBe("down");
    expect(down.message).toContain("stalled");
    // The watchdog kill settles the exit path, which detaches the dead proc
    // and drops its replay state with it.
    expect((c as unknown as { proc: unknown }).proc).toBeNull();
    expect(c.info).toBeNull();
    expect(c.last).toBeNull();
  } finally {
    c.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Collector clears replay state on down, so a re-subscribe in the retry window gets no stale sample", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "collector-down-clears");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const fake = join(dir, "fake-sortie");
  writeFileSync(
    fake,
    [
      "#!/bin/sh",
      "printf '%s\\n' '@@info' '@@ostype' 'Linux' '@@osrelease' '6.12' '@@arch' 'x86_64' '@@hostname' 'vm-1' '@@cpuinfo' 'processor\t: 0' '@@os-release' 'PRETTY_NAME=\"Ubuntu 24.04\"' '@@smaps' 'KernelPageSize:        4 kB' '@@end'",
      "printf '%s\\n' '@@uptime' '100.00 9000.00' '@@loadavg' '1.00 1.00 1.00 1/1 1' '@@end'",
      "exit 3",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(fake, 0o755);
  const sent: string[] = [];
  const c = new Collector({ sortie: fake, intervalS: 1 }, "20261211-122115");
  c.subs.add({ send: (s: string) => sent.push(s) });
  try {
    c.start();
    const deadline = Date.now() + 5_000;
    while (!sent.some((s) => s.includes('"down"')) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(sent.some((s) => s.includes('"down"'))).toBe(true);
    expect(c.info).toBeNull();
    expect(c.last).toBeNull();
  } finally {
    c.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Collector does not resurrect state from the next frame of a chunk whose send stopped it", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "collector-dead-mid-chunk");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const payload = join(dir, "payload");
  writeFileSync(payload, ["@@info","@@ostype","Linux","@@osrelease","6.12","@@arch","x86_64","@@hostname","vm-1","@@cpuinfo","processor\t: 0","@@os-release",'PRETTY_NAME="Ubuntu 24.04"',"@@smaps","KernelPageSize:        4 kB","@@end","@@uptime","100.00 9000.00","@@loadavg","1.00 1.00 1.00 1/1 1","@@end",""].join("\n"));
  const fake = join(dir, "fake-sortie");
  writeFileSync(fake, `#!/bin/sh\ncat ${payload}\nsleep 60\n`, { mode: 0o755 });
  chmodSync(fake, 0o755);
  const c = new Collector({ sortie: fake, intervalS: 1 }, "20261211-122115");
  let closes = 0;
  c.subs.add({ send: () => { throw new Error("dead socket"); }, close: () => { closes++; } });
  try {
    c.start();
    const deadline = Date.now() + 5_000;
    while (c.subs.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(c.subs.size).toBe(0);
    // The dead socket is closed at drop time, not left counted live until a
    // close event that may never arrive for a half-dead peer.
    expect(closes).toBeGreaterThanOrEqual(1);
    await new Promise((r) => setTimeout(r, 200));
    // No live stream remains to resurrect state; detached is the mechanism,
    // cleared info/last (below) the observable.
    expect((c as unknown as { proc: unknown }).proc).toBeNull();
    expect(c.info).toBeNull();
    expect(c.last).toBeNull();
  } finally {
    c.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Collector counts a spawn failure and a clean stop in the registry, without a live gauge leak", () => {
  const reg = new Registry();
  const c = new Collector({ sortie: "/nonexistent-sortie-collector", intervalS: 1 }, "20261211-122115", undefined, reg);
  c.subs.add({ send: () => {} });
  c.start();
  const lines: string[] = [];
  reg.renderInto(lines);
  const text = lines.join("\n");
  expect(text).toContain('sortie_manager_streams_total{kind="telemetry",outcome="spawn"} 1');
  expect(text).toContain("sortie_manager_streams_live 0");
  c.stop();
});

test("Collector spawn failure counts without stealing another stream's live gauge", () => {
  // The spawn-fail path ends a stream that never started (streamStart runs only on a
  // successful spawn): decrementing would steal the gauge of any stream started
  // elsewhere and drive streams_live one low per failed spawn, clamped at zero.
  const reg = new Registry();
  reg.streamStart(); // a real stream elsewhere
  const c = new Collector({ sortie: "/nonexistent-sortie-collector", intervalS: 1 }, "20261211-122115", undefined, reg);
  c.subs.add({ send: () => {} });
  c.start();
  const lines: string[] = [];
  reg.renderInto(lines);
  const text = lines.join("\n");
  expect(text).toContain('sortie_manager_streams_total{kind="telemetry",outcome="spawn"} 1');
  expect(text).toContain("sortie_manager_streams_live 1");
  c.stop();
});

test("Collector ends the live gauge on a clean stop, counted once as ended", async () => {
  // A stopped stream's exit must still end what streamStart claimed: ending it only on the
  // live-error path leaked one live gauge per clean stop (watch, close the pane), so the
  // gauge climbed for the process's life and never returned to 0.
  const dir = join(import.meta.dir, "..", ".scratch", "collector-clean-stop");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const fake = join(dir, "fake-sortie");
  writeFileSync(fake, "#!/bin/sh\nprintf '%s\\n' '@@info' '@@end'\nsleep 60\n", { mode: 0o755 });
  chmodSync(fake, 0o755);
  const reg = new Registry();
  const c = new Collector({ sortie: fake, intervalS: 1 }, "20261211-122115", undefined, reg);
  c.subs.add({ send: () => {} });
  try {
    c.start();
    const live0 = () => { const ls: string[] = []; reg.renderInto(ls); return ls.join("\n"); };
    const liveDeadline = Date.now() + 5_000;
    while (Date.now() < liveDeadline && !live0().includes("sortie_manager_streams_live 1")) await new Promise((r) => setTimeout(r, 10));
    const live = () => {
      const lines: string[] = [];
      reg.renderInto(lines);
      return lines.join("\n");
    };
    expect(live()).toContain("sortie_manager_streams_live 1");
    c.stop();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !live().includes('outcome="ended"')) await new Promise((r) => setTimeout(r, 10));
    expect(live()).toContain('sortie_manager_streams_total{kind="telemetry",outcome="ended"} 1');
    expect(live()).toContain("sortie_manager_streams_live 0");
    // A second stop must not end the gauge twice.
    c.stop();
    await new Promise((r) => setTimeout(r, 100));
    expect(live()).toContain('sortie_manager_streams_total{kind="telemetry",outcome="ended"} 1');
  } finally {
    c.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repeat telemetry deaths log at debug after the first warn (flapping stream quieted)", async () => {
  const dir = join(import.meta.dir, "..", ".scratch", "collector-flap");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const fake = join(dir, "fake-sortie");
  const concatScript = ["#!/bin/sh", "echo flap-fail >&2", "exit 7", ""].join(String.fromCharCode(10));
  writeFileSync(fake, concatScript, { mode: 0o755 });
  chmodSync(fake, 0o755);
  const { lines: seen, restore: restoreStderr } = captureStderr();
  const c = new Collector({ sortie: fake, intervalS: 1 }, "20261211-122115");
  c.subs.add({ send: () => {} });
  try {
    c.start();
    // First death (attempt 1) warns; force two more by restarting into the same collector.
    const waitEnded = async (n: number) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const ended = seen.filter((l) => l.includes("telemetry stream ended")).length;
        if (ended >= n) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`timeout waiting for telemetry stream ended x${n}`);
    };
    await waitEnded(1);
    c.start();
    await waitEnded(2);
    c.start();
    await waitEnded(3);
  } finally {
    restoreStderr();
    c.stop();
    rmSync(dir, { recursive: true, force: true });
  }
  const objs = seen.map((l) => { try { return JSON.parse(l.trim()) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } }).filter((o) => o.msg === "telemetry stream ended");
  expect(objs).toHaveLength(3);
  expect(objs[0]?.level).toBe("warn");
  expect(objs[1]?.level).toBe("debug");
  expect(objs[2]?.level).toBe("debug");
  expect(objs[1]?.attempt).toBe(2);
});

test("a stop+start restart counts the superseded stream as ended, not error", async () => {
  // The old proc's exit lands after start() reset `stopped` for its successor; naming the
  // outcome from `stopped` alone would count the stopped stream as a failure.
  const dir = join(import.meta.dir, "..", ".scratch", "collector-restart");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const fake = join(dir, "fake-sortie");
  writeFileSync(fake, "#!/bin/sh\nprintf '%s\\n' '@@info' '@@end'\nsleep 60\n", { mode: 0o755 });
  chmodSync(fake, 0o755);
  const reg = new Registry();
  const c = new Collector({ sortie: fake, intervalS: 1 }, "20261211-122115", undefined, reg);
  c.subs.add({ send: () => {} });
  const live = () => {
    const lines: string[] = [];
    reg.renderInto(lines);
    return lines.join("\n");
  };
  try {
    c.start();
    await new Promise((r) => setTimeout(r, 100));
    c.stop();
    // Re-watch at once: start() runs before the killed proc's exit path settles.
    c.subs.add({ send: () => {} });
    c.start();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !live().includes('outcome="ended"')) await new Promise((r) => setTimeout(r, 10));
    expect(live()).toContain('sortie_manager_streams_total{kind="telemetry",outcome="ended"} 1');
    expect(live()).not.toContain('outcome="error"');
    expect(live()).toContain("sortie_manager_streams_live 1");
  } finally {
    c.stop();
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a throwing history observer is logged and isolated: spawn retry and down still happen", async () => {
  const sent: string[] = [];
  const { lines: seen, restore: restoreStderr } = captureStderr();
  const c = new Collector(
    { sortie: "/nonexistent-sortie-observe", intervalS: 1 },
    "20261211-122115",
    undefined,
    undefined,
    () => { throw new Error("history db gone"); },
  );
  c.subs.add({ send: (s: string) => sent.push(s) });
  try {
    expect(() => c.start()).not.toThrow();
    expect(sent.some((s) => s.includes('"t":"down"'))).toBe(true);
    const lines = seen.map((l) => { try { return JSON.parse(l.trim()) as Record<string, unknown>; } catch { return {}; } }).filter((o) => o.msg === "telemetry history observe failed");
    expect(lines).toHaveLength(1);
    expect(String(lines[0]?.error)).toContain("history db gone");
  } finally {
    restoreStderr();
    c.stop();
  }
});

test("a stream whose exited promise rejects still runs the exit path: down, slot release, retry", async () => {
  // `exited` rejection (a wait failure) used to escape the frame loop's await and
  // skip the whole exit path: `this.proc` stayed set forever, so every restart
  // no-opped on the live-proc guard and the pane hung on "opening…" with no retry.
  const dir = join(import.meta.dir, "..", ".scratch", "collector-exited-reject");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const fake = join(dir, "fake-sortie");
  writeFileSync(fake, "#!/bin/sh\nprintf '%s\\n' '@@info' '@@end'\nexit 3\n", { mode: 0o755 });
  chmodSync(fake, 0o755);
  const realSpawn = Bun.spawn;
  Bun.spawn = ((...args: Parameters<typeof realSpawn>) => {
    const proc = realSpawn(...args);
    const exited = Promise.reject(new Error("exit-wait-boom"));
    exited.catch(() => {});
    Object.defineProperty(proc, "exited", { value: exited });
    return proc;
  }) as typeof Bun.spawn;
  const { lines: seen, restore: restoreStderr } = captureStderr();
  const sent: string[] = [];
  let released = 0;
  const c = new Collector({ sortie: fake, intervalS: 1 }, "20261211-122115", () => { released++; });
  c.subs.add({ send: (s: string) => sent.push(s) });
  try {
    c.start();
    const deadline = Date.now() + 5_000;
    while (!sent.some((s) => s.includes('"t":"down"')) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(sent.some((s) => s.includes('"t":"down"'))).toBe(true);
    // The exit path detached the dead proc (below) and cleared replay state.
    expect((c as unknown as { proc: unknown }).proc).toBeNull();
    expect(c.info).toBeNull();
    expect(c.last).toBeNull();
    expect(seen.some((l) => l.includes("telemetry stream exited promise rejected") && l.includes("exit-wait-boom"))).toBe(true);
    c.stop();
    expect(released).toBe(1);
  } finally {
    restoreStderr();
    Bun.spawn = realSpawn;
    c.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a collector deferred by the streaming cap counts a stats refusal", async () => {
  // Deferred by the cap must read on /metrics like every other cap refusal:
  // the log line alone is invisible to an operator watching the refusal series.
  const { Registry } = await import("../src/registry.ts");
  const dir = join(import.meta.dir, "..", ".scratch", "collector-refused-count");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const fake = join(dir, "fake-sortie");
  writeFileSync(fake, "#!/bin/sh\nprintf '%s\\n' '@@info' '@@end'\nsleep 60\n", { mode: 0o755 });
  chmodSync(fake, 0o755);
  const reg = new Registry();
  const c = new Collector({ sortie: fake, intervalS: 1 }, "20261211-122115", () => {}, reg, undefined, () => false);
  c.subs.add({ send: () => {} });
  try {
    c.start();
    const lines: string[] = [];
    reg.renderInto(lines);
    expect(lines.join("\n")).toContain('sortie_manager_streams_refused_total{kind="stats"} 1');
  } finally {
    c.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stall watchdog fires off the injected timers, so one seed replays the stall", async () => {
  // Before the seam, the watchdog armed a real setTimeout a seeded clock
  // advance could not fire — replaying a stalled stream meant waiting real stallMs.
  const fake = fakeTimers();
  const { timers, advance } = fake;
  const dir = join(import.meta.dir, "..", ".scratch", "collector-stall-seam");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const stalling = join(dir, "fake-sortie");
  writeFileSync(stalling, "#!/bin/sh\necho banner-not-frames\nsleep 60\n", { mode: 0o755 });
  chmodSync(stalling, 0o755);
  const c = new Collector({ sortie: stalling, intervalS: 1, stallMs: 100, now: fake.now, timers: fake }, "20261211-122115");
  const sent: string[] = [];
  c.subs.add({ send: (s: string) => sent.push(s) });
  try {
    c.start();
    // Let the spawn happen and the watchdog arm on the fake queue.
    for (let i = 0; i < 100 && timers.length === 0; i++) await new Promise((r) => setTimeout(r, 2));
    expect(timers.length).toBeGreaterThan(0);
    advance(100); // watchdog fires: kill group, exit path sends down
    for (let i = 0; i < 100 && !sent.some((s) => s.includes("stalled")); i++) await new Promise((r) => setTimeout(r, 2));
    expect(sent.some((s) => s.includes("stalled"))).toBe(true);
  } finally {
    c.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed stream's message hides credentials in the remote stderr", async () => {
  // The log line was redacted by its sink; the same text went to the page as it came.
  const dir = join(import.meta.dir, "..", ".scratch", "collector-down-redacted");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const fake = join(dir, "fake-sortie");
  writeFileSync(fake, "#!/bin/sh\necho 'dial failed: --token hunter2secret refused' >&2\nexit 1\n", { mode: 0o755 });
  const sent: string[] = [];
  const cap = captureStderr();
  const c = new Collector({ sortie: fake, intervalS: 1 }, "20261211-122115");
  c.subs.add({ send: (s: string) => sent.push(s) });
  try {
    c.start();
    const deadline = Date.now() + 5_000;
    while (!sent.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(JSON.parse(defined(sent[0]))).toMatchObject({ t: "down", message: "dial failed: --token [redacted] refused" });
    expect(cap.lines.join("")).not.toContain("hunter2");
  } finally {
    c.stop();
    cap.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a detail subscriber joining between retries gets the full stream, not the paused one", async () => {
  // `resume(true)` returned early while no stream was running, so the retry started the watch
  // script again: it waits for `next` after each sample, and nothing sends one to a detail pane.
  const dir = join(import.meta.dir, "..", ".scratch", `collector-resume-retry-${Bun.randomUUIDv7()}`);
  mkdirSync(dir, { recursive: true });
  const fake = join(dir, "fake-sortie");
  const until = async (ok: () => boolean) => { for (const end = Date.now() + 10_000; !ok() && Date.now() < end;) await new Promise((r) => setTimeout(r, 10)); };
  const run = async (admitFirst: boolean) => {
    const modes = join(dir, `modes-${admitFirst}`);
    // Records which script it was handed; dies while the first subscriber is alone.
    writeFileSync(fake, `#!/bin/sh\ncase "$4" in *"read -r mode"*) echo watch >> '${modes}'; exit 1;; esac\necho full >> '${modes}'\nexec sleep 60\n`, { mode: 0o755 });
    const started = () => { try { return readFileSync(modes, "utf8").split("\n").filter(Boolean); } catch { return []; } };
    const clock = fakeTimers();
    let admit = admitFirst;
    const sent: string[] = [];
    const c = new Collector({ sortie: fake, intervalS: 1, now: clock.now, timers: clock }, "20261211-122115", () => {}, undefined, undefined, () => admit);
    c.subs.add({ send: (s: string) => sent.push(s) });
    try {
      c.start("watch");
      await until(() => sent.some((s) => s.includes('"down"')));
      const before = started();
      admit = true;
      c.subs.add({ send: () => {} });
      c.resume(true);
      clock.advance(5_000);
      await until(() => started().length > before.length);
      return started();
    } finally {
      c.stop();
    }
  };
  try {
    expect(await run(true)).toEqual(["watch", "full"]);
    // A start the streaming cap deferred waits for the same retry.
    expect(await run(false)).toEqual(["full"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

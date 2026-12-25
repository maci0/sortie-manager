import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Collector, stallMsFor } from "../src/collector.ts";
import { Registry } from "../src/registry.ts";
import { COMPONENTS_TIMEOUT_S, componentsScript } from "../src/components.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";
import { until } from "./fixtures/until.ts";

// componentsScript is checked as text and by running it; a fake sortie executable feeds real
// @@-framed output through Collector.

test("componentsScript runs gauntlet first, keeps its exit code and passes --check to both", () => {
  const id = "20261211-122115";
  const bin = `~/.sortie/${id}/bin`;
  // Each binary runs under the remote `timeout` where one exists (probed; plain
  // `timeout N`, as in stats.ts). The terminal caller sets no limit of its own,
  // so a hung download would hold the dedup claim for ever. The limit is above
  // COMPONENTS_TIMEOUT_MS in server.ts, so it never cuts a slow download that
  // is healthy.
  const run = (name: string, c: string) => `if command -v timeout >/dev/null 2>&1; then timeout $fg ${COMPONENTS_TIMEOUT_S} ${bin}/${name} update${c}; else ${bin}/${name} update${c}; fi`;
  const fg = "fg=--foreground; timeout $fg 1 true 2>/dev/null || fg=; ";
  expect(COMPONENTS_TIMEOUT_S).toBeGreaterThan(600);
  expect(componentsScript(id, false)).toBe(`${fg}${run("gauntlet", "")}; g=$?; ${run("microagent", "")} && exit $g`);
  expect(componentsScript(id, true)).toBe(`${fg}${run("gauntlet", " --check")}; g=$?; ${run("microagent", " --check")} && exit $g`);
  // The id goes into a remote shell command: anything but sortie's id form (8 digits or
  // the older 4, hyphen, 6 digits) is refused here and not left to the callers.
  for (const bad of ["x; reboot", "20261211-122115; reboot", "../20261211-122115", "20261211_122115", "20261211-122115\nreboot", "$(reboot)", "", "2026121-122115"]) {
    expect(() => componentsScript(bad, false), bad).toThrow("invalid session id");
    expect(() => componentsScript(bad, true), bad).toThrow("invalid session id");
  }
  // The older MMDD form is a valid session id.
  expect(componentsScript("1211-122115", false)).toContain("~/.sortie/1211-122115/bin/gauntlet update");
});

test("componentsScript exits with gauntlet's failure when microagent succeeds, and with microagent's when that fails", async () => {
  // The binaries are ~/.sortie/<id>/bin/{gauntlet,microagent}, and HOME is the fixture's. The id satisfies SESSION_ID.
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
    // "~" in the script is the ssh user's home; HOME points it at the fixture. The id must be
    // valid, or componentsScript refuses it.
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
    // A terminal sends Ctrl-C to its foreground group, and GNU timeout moves the updater out of it.
    const both = script("update", 0, 0);
    const group = "python3 -c 'import os; print(os.getpgrp())'"; // not `ps`: a minimal Linux has none
    writeFileSync(join(bin, "gauntlet"), `#!/bin/sh\n${group}\n`);
    const p = Bun.spawn(["bash", "-c", `${group}; ${both}`], { env: { ...process.env, HOME: dir }, stdout: "pipe", stderr: "pipe" });
    const [shell, updater] = (await new Response(p.stdout).text()).split("\n").map((l) => l.trim());
    expect(shell).toMatch(/^\d+$/);
    expect(updater).toBe(shell);
    // gauntlet fails (3), microagent succeeds: 3, not 0.
    expect(await run("update", 3, 0)).toEqual({ out: "gauntlet:update\nmicroagent:update\n", code: 3 });
    // gauntlet succeeds, microagent fails: microagent's code.
    expect(await run("update", 0, 7)).toEqual({ out: "gauntlet:update\nmicroagent:update\n", code: 7 });
    // --check reaches both binaries.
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
  // One @@info frame, then one @@uptime/@@loadavg frame, the least parseSample needs.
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
    await until(() => sent.length >= 2);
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
  // A socket that throws on send is dropped from subs. When it was the last one,
  // the stream must stop and not run unwatched until it exits.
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
    await until(() => c.subs.size === 0);
    expect(c.subs.size).toBe(0);
    await new Promise((r) => setTimeout(r, 100));
    // stop() detaches the process, so a restart cannot race it; c.info and
    // c.last, checked below, are the part that can be seen.
    expect((c as unknown as { proc: unknown }).proc).toBeNull();
    // The replay state must go too: this collector stays in the server's map, and the
    // next watcher must not get the dead stream's info, above all when its restart fails
    // to spawn.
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
    // Wait for the spawn that the fake itself records. After a fixed 100 ms on
    // a loaded host it had not happened yet, and the checks below passed even
    // if start() never spawned.
    await until(() => spawns() >= 1);
    expect(spawns()).toBe(1);
    expect(released).toBe(0);
    // The server's claim comes with the spawn, once per slot.
    expect(claimed).toBe(1);
    c.stop();
    expect(released).toBe(1);
    expect(seen).toEqual([c]);
    // A second stop (close handler, then release) releases nothing.
    c.stop();
    expect(released).toBe(1);
    // A new stream on the same collector takes the slot and spawns again.
    c.subs.add({ send: () => {} });
    c.start();
    await until(() => spawns() >= 2);
    expect(spawns()).toBe(2);
    expect(released).toBe(1);
    // A revived stream claims at the server too, or its count of live streams
    // would be one short per revival.
    expect(claimed).toBe(2);
    c.stop();
    expect(released).toBe(2);
  } finally {
    c.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a refused server slot claim defers the spawn instead of overshooting the streaming cap", async () => {
  // The server checks for room when the collector is built, and a retry or a revival claims
  // long after that. The claim must be able to refuse, and the collector must then not
  // spawn or hold a slot: an unconditional claim passed STREAMING_MAX by one per collector.
  // "No spawn" is read from the fake's own record.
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
    // With room again, the deferred retry claims and spawns, and releases once.
    admit = true;
    c.start();
    await until(() => spawns() >= 1);
    expect(spawns()).toBe(1);
    c.stop();
    expect(released).toBe(1);
  } finally {
    c.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("production stall bound exceeds the sample period at every config interval", () => {
  // At the longest interval (60 s) a fixed limit of 60 s raced the second sample.
  for (const s of [1, 2, 30, 60]) expect(stallMsFor(s), `interval ${s}`).toBeGreaterThan(s * 1000);
  expect(stallMsFor(2)).toBe(60_000);
  expect(stallMsFor(60)).toBe(150_000);
});

test("Collector and its stall bound refuse a non-count interval or stall at construction", () => {
  // A NaN interval set the watchdog to a 1 ms timer, which killed every healthy
  // stream.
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
  // A JS timer past signed 32-bit ms fires after 1 ms. The longest stall that a timer
  // can hold passes; one ms more, or an interval that leads to it, is refused.
  expect(stallMsFor(1_073_726)).toBeLessThanOrEqual(2_147_483_647);
  expect(() => stallMsFor(1_073_727), "interval past timer ceiling").toThrow("interval must be a positive integer");
  expect(() => stallMsFor(Number.MAX_SAFE_INTEGER), "safe but unarmable interval").toThrow("interval must be a positive integer");
  expect(() => new Collector({ sortie: "/no/such/sortie", intervalS: 2_000_000 }, "20261211-122115"), "interval past timer ceiling").toThrow("interval must be a positive integer");
  expect(() => new Collector({ sortie: "/no/such/sortie", intervalS: 1, stallMs: 2_147_483_648 }, "20261211-122115"), "stall past timer ceiling").toThrow("stall must be a positive integer");
  expect(new Collector({ sortie: "/no/such/sortie", intervalS: 1, stallMs: 2_147_483_647 }, "20261211-122115")).toBeInstanceOf(Collector);
});

test("Collector kills a stream that stalls without samples and reports down", async () => {
  // The fake accepts the channel, prints a banner and hangs. The watchdog must
  // kill it and send a `down` that names the stall, or the pane would show
  // "opening…" for as long as it is watched. cfg.stallMs is 250 ms here.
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
    await until(() => sent.some((s) => s.includes("stalled")));
    expect(sent.some((s) => s.includes("stalled"))).toBe(true);
    const down = JSON.parse(defined(sent.find((s) => s.includes("stalled")))) as { t: string; message: string };
    expect(down.t).toBe("down");
    expect(down.message).toContain("stalled");
    // The kill ends the exit path, which detaches the process and drops its
    // replay state.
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
    await until(() => sent.some((s) => s.includes('"down"')));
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
    await until(() => c.subs.size === 0);
    expect(c.subs.size).toBe(0);
    // The dead socket is closed when it is dropped: the close event of a
    // half-dead peer may never come.
    expect(closes).toBeGreaterThanOrEqual(1);
    await new Promise((r) => setTimeout(r, 200));
    // No live stream is left; c.info and c.last below show it.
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
  // A failed spawn never ran streamStart. Counting its end would take the gauge from
  // a stream started elsewhere, and streams_live would be one low per failed spawn.
  const reg = new Registry();
  reg.streamStart(); // a stream elsewhere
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
  // A stopped stream must end what streamStart began, or the live gauge climbs by one per
  // closed pane and never returns to 0.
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
    await until(() => live0().includes("sortie_manager_streams_live 1"));
    const live = () => {
      const lines: string[] = [];
      reg.renderInto(lines);
      return lines.join("\n");
    };
    expect(live()).toContain("sortie_manager_streams_live 1");
    c.stop();
    await until(() => live().includes('outcome="ended"'));
    expect(live()).toContain('sortie_manager_streams_total{kind="telemetry",outcome="ended"} 1');
    expect(live()).toContain("sortie_manager_streams_live 0");
    // A second stop does not end the gauge again.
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
    // The first death (attempt 1) warns; two more follow in the same collector.
    const waitEnded = (n: number) => until(() => seen.filter((l) => l.includes("telemetry stream ended")).length >= n);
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

test("a stream replaced by stop and start counts as ended, not as an error", async () => {
  // The old process exits after start() has reset `stopped` for its successor, so
  // `stopped` alone would call the stopped stream a failure.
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
    // Watch again at once: start() runs before the killed process has exited.
    c.subs.add({ send: () => {} });
    c.start();
    await until(() => live().includes('outcome="ended"'));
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
  // When `exited` rejected (a failed wait), the frame loop's await threw past the
  // whole exit path: `this.proc` stayed set, every restart was a no-op, and the
  // pane stayed on "opening…".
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
    await until(() => sent.some((s) => s.includes('"t":"down"')));
    expect(sent.some((s) => s.includes('"t":"down"'))).toBe(true);
    // The exit path detached the process and cleared the replay state.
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
  // A collector deferred by the cap counts on /metrics like every other cap
  // refusal; whoever watches that series does not see the log line.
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

test("a stream that stalls again and again logs one error and counts its attempts", async () => {
  const fake = fakeTimers();
  const dir = mkdtempSync(join(tmpdir(), "collector-stalls-"));
  const stalling = join(dir, "fake-sortie");
  writeFileSync(stalling, "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  const c = new Collector({ sortie: stalling, intervalS: 1, stallMs: 100, now: fake.now, timers: fake }, "20261211-122115");
  let downs = 0;
  const retries: number[] = [];
  c.subs.add({ send: (s: string) => { if (s.includes("stalled")) { downs++; retries.push((JSON.parse(s) as { retryMs: number }).retryMs); } } });
  const { lines, restore } = captureStderr();
  try {
    c.start();
    for (let i = 1; i <= 3; i++) {
      fake.advance(100); // the watchdog
      await until(() => downs === i);
      fake.advance(defined(retries[i - 1])); // the retry
    }
  } finally {
    restore();
    c.stop();
    rmSync(dir, { recursive: true, force: true });
  }
  const stalls = lines.flatMap((l) => l.trim().split("\n")).map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.msg === "telemetry stream stalled");
  // `debug` lines go out only under a log level that asks for them.
  expect(stalls.filter((l) => l.level === "error").map((l) => l.attempt)).toEqual([1]);
  expect((c as unknown as { failures: number }).failures).toBe(3);
  expect(retries[0]).toBe(5_000);
  expect(retries[1]).toBeGreaterThanOrEqual(9_000);
  expect(retries[1]).toBeLessThanOrEqual(11_000);
  expect(retries[2]).toBeGreaterThanOrEqual(18_000);
  expect(retries[2]).toBeLessThanOrEqual(22_000);
  expect((c as unknown as { prev: unknown }).prev).toBeNull();
});

test("stall watchdog fires off the injected timers, so one seed replays the stall", async () => {
  // A real setTimeout would not move with a simulated clock, and a replay would
  // have to wait stallMs.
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
    // Let the spawn happen and the watchdog start on the fake queue.
    await until(() => timers.length > 0);
    expect(timers.length).toBeGreaterThan(0);
    advance(100); // watchdog fires: kill group, exit path sends down
    await until(() => sent.some((s) => s.includes("stalled")));
    expect(sent.some((s) => s.includes("stalled"))).toBe(true);
  } finally {
    c.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed stream's message hides credentials in the remote stderr", async () => {
  // The log sink redacts its line; the text sent to the page was the unredacted one.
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
    await until(() => sent.length > 0);
    expect(JSON.parse(defined(sent[0]))).toMatchObject({ t: "down", message: "dial failed: --token [redacted] refused" });
    expect(cap.lines.join("")).not.toContain("hunter2");
  } finally {
    c.stop();
    cap.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a detail subscriber joining between retries gets the full stream, not the paused one", async () => {
  // `resume(true)` returned early while no stream was running, and the retry started the watch
  // script again. That one waits for `next` after each sample, which a detail pane never sends.
  const dir = join(import.meta.dir, "..", ".scratch", `collector-resume-retry-${Bun.randomUUIDv7()}`);
  mkdirSync(dir, { recursive: true });
  const fake = join(dir, "fake-sortie");
  const run = async (admitFirst: boolean) => {
    const modes = join(dir, `modes-${admitFirst}`);
    // Records which script it got, and exits while the first subscriber is alone.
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
      const down = JSON.parse(defined(sent.find((s) => s.includes('"down"')))) as { retryMs: number };
      const before = started();
      admit = true;
      c.subs.add({ send: () => {} });
      c.resume(true);
      clock.advance(down.retryMs);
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

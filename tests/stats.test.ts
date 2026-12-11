import { expect, test } from "bun:test";
import { collectorScript, parseInfo, parseSample, splitFrames, toMetrics } from "../src/stats.ts";

// Captured from a Grok VM (2026-12-11), trimmed; the second frame advances the counters.
function frame(o: { uptime: string; cpu: string; cpu0: string; rx: number; tx: number; vdaRead: number; vdaWritten: number; ctxt: number }) {
  return `@@uptime
${o.uptime} 9000.00
@@loadavg
7.03 4.44 2.04 6/450 23639
@@stat
cpu  ${o.cpu}
cpu0 ${o.cpu0}
intr 4187632 0 0
ctxt ${o.ctxt}
procs_running 6
@@meminfo
MemTotal:       16387320 kB
MemFree:         8618616 kB
MemAvailable:   15243684 kB
Cached:          6170348 kB
Active(anon):        404 kB
SwapTotal:             0 kB
SwapFree:              0 kB
@@netdev
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1537465   15694    0    0    0     0          0         0  1537465   15694    0    0    0     0       0          0
enp0s3:${o.rx}  549953    0    0    0     0          0         0 ${o.tx}  295200    0    0    0     0       0          0
@@diskstats
   7       0 loop0 0 0 99 0 0 0 99 0 0 0 0 0 0 0 0 0 0
 253       0 vda 100 0 ${o.vdaRead} 10 50 0 ${o.vdaWritten} 20 0 30 40 0 0 0 0 0 0
 253       1 vda1 100 0 ${o.vdaRead} 10 50 0 ${o.vdaWritten} 20 0 30 40 0 0 0 0 0 0
   9       0 md0 100 0 ${o.vdaRead} 10 50 0 ${o.vdaWritten} 20 0 30 40 0 0 0 0 0 0
@@sockstat
sockets: used 225
TCP: inuse 19 orphan 0 tw 6 alloc 24 mem 0
@@psi_cpu
some avg10=1.50 avg60=0.00 avg300=0.00 total=1
@@psi_memory
@@psi_io
some avg10=0.00 avg60=0.00 avg300=0.00 total=4488031
full avg10=0.00 avg60=0.00 avg300=0.00 total=3690087
@@df
Filesystem     Type  1024-blocks     Used Available Capacity Mounted on
/dev/vdc       ext4    265591976 15172676 250402916       6% /
shm            tmpfs     1048576        4   1048572       1% /dev/shm
/dev/vdc       ext4    265591976 15172676 250402916       6% /workspace
@@ps
    PID %CPU %MEM ELAPSED COMMAND
   4242 97.5  1.2    3600 gauntlet
@@end
`;
}

const first = frame({ uptime: "100.00", cpu: "1000 0 200 800 0 0 0 0 0 0", cpu0: "500 0 100 400 0 0 0 0 0 0", rx: 1000, tx: 500, vdaRead: 10, vdaWritten: 20, ctxt: 5000 });
const second = frame({ uptime: "102.00", cpu: "1150 0 250 900 100 0 0 0 0 0", cpu0: "560 0 120 420 0 0 0 0 0 0", rx: 3000, tx: 1500, vdaRead: 30, vdaWritten: 60, ctxt: 7000 });

test("frames split on @@end and keep a partial tail for the next read", () => {
  const cut = second.length - 40;
  const { frames, rest } = splitFrames(first + second.slice(0, cut));
  expect(frames).toHaveLength(1);
  expect(splitFrames(rest + second.slice(cut)).frames).toHaveLength(1);
});

test("first sample has no rates; the second has them from counter deltas", () => {
  const [a, b] = splitFrames(first + second).frames.map((f) => parseSample(f, null));
  const m0 = toMetrics(a!, null);
  expect(m0.cpuPct).toBeNull();
  expect(m0.netRxBps).toBeNull();
  expect(m0.corePct).toEqual([null]);
  const m = toMetrics(b!, a!);
  // total 2000 -> 2400: busy +200 (user 150, system 50), idle +100, iowait +100
  expect(m.cpuPct).toBeCloseTo(50);
  expect(m.iowaitPct).toBeCloseTo(25);
  expect(m.corePct[0]).toBeCloseTo(80); // busy +80 of total +100
  expect(m.netRxBps).toBe(1000); // lo is skipped: (3000-1000)/2s
  expect(m.netTxBps).toBe(500);
  expect(m.diskReadBps).toBe((20 * 512) / 2); // vda only: loop0, the vda1 partition and the md0 array over it are skipped
  expect(m.diskWriteBps).toBe((40 * 512) / 2);
  expect(m.ctxtPerS).toBe(1000);
  expect(m.memUsedKiB).toBe(16387320 - 15243684);
  expect(m.swapUsedKiB).toBe(0);
  expect(m.tcpInUse).toBe(19);
  expect(m.psi).toEqual({ cpu: 1.5, memory: null, io: 0 });
  expect(m.fs).toEqual([{ mount: "/", type: "ext4", sizeKiB: 265591976, usedKiB: 15172676 }]); // tmpfs and the bind of the same device dropped
  expect(m.top[0]).toEqual({ pid: 4242, cpu: 97.5, mem: 1.2, elapsedS: 3600, comm: "gauntlet" });
});

test("a counter that went backwards reports no rate instead of a negative one", () => {
  const [a, b] = splitFrames(second + first.replace("100.00 9000", "104.00 9000")).frames.map((f) => parseSample(f, null));
  const m = toMetrics(b!, a!);
  expect(m.netRxBps).toBeNull();
  expect(m.cpuPct).toBeNull();
});

test("info frame", () => {
  const [f] = splitFrames("@@info\nLinux 6.12.115+ x86_64\nvm-1\n4\nmodel name\t: AMD EPYC 7B13\nPRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\n@@end\n").frames;
  expect(parseInfo(f!)).toEqual({ kernel: "Linux 6.12.115+ x86_64", hostname: "vm-1", cpus: 4, cpuModel: "AMD EPYC 7B13", os: "Ubuntu 24.04.1 LTS" });
});

test("collector script refuses a non-integer interval", () => {
  expect(() => collectorScript(0)).toThrow();
  expect(() => collectorScript(1.5)).toThrow();
  expect(collectorScript(2)).toContain("sleep 2");
});

test("new readings: disk busy, packet loss and OOM kills", () => {
  const withOom = (s: string, busyMs: number, drop: number) =>
    s.replace("@@netdev", "@@vmstat\noom_kill 3\n@@netdev").replace(/(vda .*) 0 30 40/, `$1 0 ${busyMs} 40`).replace(/(enp0s3:\d+\s+\d+\s+0\s+)0/, `$1${drop}`);
  const [a, b] = splitFrames(withOom(first, 30, 0) + withOom(second, 1030, 8)).frames.map((f) => parseSample(f, null));
  expect(toMetrics(a!, null).diskBusyPct).toBeNull();
  const m = toMetrics(b!, a!);
  expect(m.diskBusyPct).toBeCloseTo(50); // 1000 ms of I/O in a 2 s window
  expect(m.netBadPerS).toBe(4);
  expect(m.oomKills).toBe(3);
  expect(toMetrics(parseSample(splitFrames(first).frames[0]!, null)!, null).oomKills).toBeNull(); // no vmstat section
});

// The real script against this computer's /proc, in both login shells a machine may have.
for (const shell of ["bash", "zsh"].filter((s) => Bun.which(s))) {
  test(`collector under ${shell}: one awk per sample, df and ps only on the slow samples`, async () => {
    const proc = Bun.spawn([shell, "-c", collectorScript(1)], { stdout: "pipe", stderr: "pipe" });
    let buf = "";
    const frames = [];
    for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
      const r = splitFrames(buf + chunk);
      buf = r.rest;
      frames.push(...r.frames);
      if (frames.length >= 3) break;
    }
    proc.kill();
    expect(await new Response(proc.stderr).text()).toBe("");
    const [info, f1, f2] = frames;
    expect(parseInfo(info!)?.cpus).toBeGreaterThan(0);
    expect(f1!.get("stat")!.every((l) => /^(cpu|ctxt )/.test(l))).toBe(true);
    expect(f1!.get("meminfo")!.length).toBe(5);
    expect(f1!.has("df") && f1!.has("ps")).toBe(true);
    expect(f2!.has("df") || f2!.has("ps")).toBe(false);
    const a = parseSample(f1!, null)!;
    const b = parseSample(f2!, a)!;
    expect(b.fs).toBe(a.fs);
    expect(b.top.length).toBeGreaterThan(0);
    const m = toMetrics(b, a);
    expect(m.cpuPct).not.toBeNull();
    expect(m.memTotalKiB).toBeGreaterThan(0);
    expect(m.netRxBps).not.toBeNull();
    expect(m.oomKills).not.toBeNull();
  }, 10_000);
}

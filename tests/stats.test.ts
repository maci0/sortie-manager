import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectorScript, parseInfo, parseSample, toMetrics, type Sample, type StatsMode } from "../src/stats.ts";
import { splitFrames } from "../src/frames.ts";

// Captured from a Grok VM and trimmed; the counters of the second frame are higher.
function frame(o: { uptime: string; cpu: string; cpu0: string; rx: number; tx: number; vdaRead: number; vdaWritten: number; ctxt: number; utime: number }) {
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
@@snmp
Tcp: RtoAlgorithm RtoMin RtoMax MaxConn ActiveOpens PassiveOpens AttemptFails EstabResets CurrEstab InSegs OutSegs RetransSegs InErrs OutRsts InCsumErrors
Tcp: 1 200 120000 -1 6 4 0 0 2 900 800 ${o.ctxt / 1000} 0 3 0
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
@@pids
4242 ${o.utime} 50 6000 30000 gauntlet
77 5 5 500 100 (sd-pam) x
@@end
`;
}

const first = frame({ uptime: "100.00", cpu: "1000 0 200 800 0 0 0 0 0 0", cpu0: "500 0 100 400 0 0 0 0 0 0", rx: 1000, tx: 500, vdaRead: 10, vdaWritten: 20, ctxt: 5000, utime: 950 });
const second = frame({ uptime: "102.00", cpu: "1150 0 250 900 100 0 0 0 0 0", cpu0: "560 0 120 420 0 0 0 0 0 0", rx: 3000, tx: 1500, vdaRead: 30, vdaWritten: 60, ctxt: 7000, utime: 1100 });

test("frames split on @@end and keep a partial tail for the next read", () => {
  const cut = second.length - 40;
  const { frames, rest } = splitFrames(first + second.slice(0, cut));
  expect(frames).toHaveLength(1);
  expect(splitFrames(rest + second.slice(cut)).frames).toHaveLength(1);
});

test("CRLF becomes LF, and a lone CR is content", () => {
  const { frames } = splitFrames("@@x\r\nline1\rline2\n@@end\n");
  expect(defined(frames[0]).get("x")).toEqual(["line1\rline2"]);
});

test("a netdev line that is cut off is missing", () => {
  // Cut before the transmit counters, it must not read as tx=0 and bad=0: the rate of
  // the next sample would be a spike measured from nothing.
  const cur = parseSample(new Map([
    ["uptime", ["100 0"]],
    ["loadavg", ["0 0 0 1/2 1"]],
    ["netdev", ["eth0: 100 2 3 4"]],
  ]), null, null);
  expect(cur).not.toBeNull();
  expect(defined(cur).net.has("eth0")).toBe(false);
  const whole = parseSample(new Map([
    ["uptime", ["110 0"]],
    ["loadavg", ["0 0 0 1/2 1"]],
    ["netdev", ["eth0: 200 2 3 4 0 0 0 0 50 0 0 0"]],
  ]), cur, null);
  // The interface has no previous counter, so it has no rates.
  const m = toMetrics(defined(whole), cur);
  expect(m.ifaces.find((i) => i.name === "eth0")?.txBps).toBeNull();
});

test("first sample has no rates; the second has them from counter deltas", () => {
  const [fa, fb] = splitFrames(first + second).frames;
  const a = parseSample(defined(fa), null, 4);
  const b = parseSample(defined(fb), a, 4);
  const m0 = toMetrics(defined(a), null);
  expect(m0.cpuPct).toBeNull();
  expect(m0.netRxBps).toBeNull();
  expect(m0.corePct).toEqual([null]);
  const m = toMetrics(defined(b), defined(a));
  // The total goes from 2000 to 2400: busy +200 (user 150, system 50), idle +100, iowait +100.
  expect(m.cpuPct).toBeCloseTo(50);
  expect(m.iowaitPct).toBeCloseTo(25);
  expect(m.corePct[0]).toBeCloseTo(80); // busy +80 of total +100
  expect(m.netRxBps).toBe(1000); // lo is skipped: (3000-1000)/2s
  expect(m.netTxBps).toBe(500);
  expect(m.diskReadBps).toBe((20 * 512) / 2); // vda only. Exclude loop0, partition vda1 and its md0 array.
  expect(m.diskWriteBps).toBe((40 * 512) / 2);
  expect(m.ctxtPerS).toBe(1000);
  expect(m.memUsedKiB).toBe(16387320 - 15243684);
  expect(m.swapUsedKiB).toBe(0);
  expect(m.tcpInUse).toBe(19);
  expect(m0.tcpRetransPerS).toBeNull();
  expect(m.tcpRetransPerS).toBe(1); // RetransSegs 5 -> 7 in 2 s
  expect(m.psi).toEqual({ cpu: 1.5, memory: null, io: 0 });
  expect(m.fs).toEqual([{ mount: "/", type: "ext4", sizeKiB: 265575592, usedKiB: 15172676 }]); // tmpfs and the bind of the same device dropped
  expect(m0.top).toEqual([]); // process CPU needs two walks
  // 150 ticks in 2 s are 75% of a core. 30000 pages of 4 KiB in 16387320 KiB. Started at tick 6000 (60 s) and read at
  // 102 s.
  expect(m.top).toEqual([
    { pid: 4242, started: 6000, cpu: 75, mem: 0.7, elapsedS: 42, comm: "gauntlet" },
    { pid: 77, started: 500, cpu: 0, mem: 0, elapsedS: 97, comm: "(sd-pam) x" },
  ]);
});

test("a counter that went backwards reports no rate", () => {
  const [a, b] = splitFrames(second + first.replace("100.00 9000", "104.00 9000")).frames.map((f) => parseSample(f, null, 4));
  const m = toMetrics(defined(b), defined(a));
  expect(m.netRxBps).toBeNull();
  expect(m.cpuPct).toBeNull();
});

test("steal time is reported, and a window of zero length reports no rates", () => {
  // The cpu fields are user, nice, system, idle, iowait, irq, softirq, steal. Steal goes from 0 to
  // 40 and the total from 2000 to 2440, so steal is 40 of 440.
  const stolen = second.replace("cpu  1150 0 250 900 100 0 0 0 0 0", "cpu  1150 0 250 900 100 0 0 40 0 0");
  const [a, b] = splitFrames(first + stolen).frames.map((f) => parseSample(f, null, 4));
  expect(toMetrics(defined(b), defined(a)).stealPct).toBeCloseTo((100 * 40) / 440);
  const same = splitFrames(first + first.replace("100.00 9000", "100.00 9000")).frames.map((f) => parseSample(f, null, 4));
  const m0 = toMetrics(defined(same[1]), defined(same[0]));
  expect([m0.cpuPct, m0.netRxBps, m0.diskReadBps, m0.ctxtPerS, m0.diskBusyPct]).toEqual([null, null, null, null, null]);
  expect(m0.oomKills).toBeNull();
});

test("info frame", () => {
  const [f] = splitFrames('@@info\n@@ostype\nLinux\n@@osrelease\n6.12.115+\n@@arch\nx86_64\n@@hostname\nvm-1\n@@cpuinfo\nprocessor\t: 0\nmodel name\t: AMD EPYC 7B13\nprocessor\t: 1\n@@os-release\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n@@smaps\nKernelPageSize:        4 kB\n@@end\n').frames;
  expect(parseInfo(defined(f))).toEqual({ kernel: "Linux 6.12.115+ x86_64", hostname: "vm-1", cpus: 2, cpuModel: "AMD EPYC 7B13", os: "Ubuntu 24.04.1 LTS", pageKiB: 4 });
  expect(parseInfo(defined(splitFrames(first).frames[0]))).toBeNull();
  // Only `KernelPageSize: <n> kB`, as the awk filter prints it, is a page size. A
  // shifted or fractional token, or a number past the safe integers, is missing: it
  // would multiply into the memory share of every process.
  const smaps = (line: string) => parseInfo(defined(splitFrames(`@@info\n@@smaps\n${line}\n@@end\n`).frames[0]));
  expect(smaps("KernelPageSize:        4 kB")?.pageKiB).toBe(4);
  expect(smaps("KernelPageSize: 4.5 kB")?.pageKiB).toBeNull();
  expect(smaps("KernelPageSize: 0x10 kB")?.pageKiB).toBeNull();
  expect(smaps("KernelPageSize: 999999999999999999999 kB")?.pageKiB).toBeNull();
});

test("info frame counts ARM64 CPUs, which carry no processor line", () => {
  // On aarch64 /proc/cpuinfo has a block per CPU that starts with
  // `CPU implementer`, without `processor : N` and `model name`.
  const arm = "@@info\n@@ostype\nLinux\n@@osrelease\n6.8.0\n@@arch\naarch64\n@@hostname\narm-1\n@@cpuinfo\nCPU implementer\t: 0x41\nCPU architecture: 8\nCPU variant\t: 0x0\nCPU part\t: 0xd41\nCPU revision\t: 1\nfeatures\t: fp asimd evtstrm aes pmull sha1 sha2 crc32\nCPU implementer\t: 0x41\nCPU part\t: 0xd41\nCPU implementer\t: 0x41\nCPU part\t: 0xd41\nCPU implementer\t: 0x41\nCPU part\t: 0xd41\n@@os-release\nPRETTY_NAME=\"Debian 12\"\n@@smaps\nKernelPageSize:        4 kB\n@@end\n";
  const [f] = splitFrames(arm).frames;
  expect(parseInfo(defined(f))).toEqual({ kernel: "Linux 6.8.0 aarch64", hostname: "arm-1", cpus: 4, cpuModel: null, os: "Debian 12", pageKiB: 4 });
});

test("info and sample text is folded to NFC and loses lone surrogates", () => {
  const [f] = splitFrames('@@info\n@@ostype\ncafe\u0301x\n@@osrelease\n6\n@@arch\nx86_64\n@@hostname\ncafe\u0301box-\ud800x\n@@cpuinfo\nprocessor\t: 0\nmodel name\t: CPU cafe\u0301\n@@os-release\nPRETTY_NAME="Deb cafe\u0301"\n@@smaps\nKernelPageSize:        4 kB\n@@end\n').frames;
  const info = parseInfo(defined(f));
  expect(info?.hostname).toBe("caf\u00e9box-\uFFFDx");
  expect(info?.kernel).toBe("caf\u00e9x 6 x86_64");
  expect(info?.cpuModel).toBe("CPU caf\u00e9");
  expect(info?.os).toBe("Deb caf\u00e9");
  const [s] = splitFrames(first.replace("6% /\n", "6% /media/cafe\u0301disk-\ud800x\n")).frames.map((x) => parseSample(x, null, 4));
  const m = s && toMetrics(s, null);
  expect(m?.fs[0]?.mount).toBe("/media/caf\u00e9disk-\uFFFDx");
});

test("collector script refuses a non-integer interval", () => {
  // The message is compared, because any other error would pass a bare
  // toThrow(). A fractional or NaN interval would go into `sleep N` on the
  // machine.
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => collectorScript(bad), String(bad)).toThrow("interval must be a positive integer");
  }
  expect(collectorScript(2)).toContain("sleep 2");
  // `read` returns nonzero for a sysfs value without a final newline, although
  // it has set the variable. `|| [ -n "$v" ]` keeps the value, and the loop
  // over hwmon stops at the value too.
  for (const v of ["busy", "used", "total"]) expect(collectorScript(1)).toContain(`|| [ -n "$${v}" ] || ${v}=`);
  expect(collectorScript(1)).toContain('[ -n "$temp" ] && break');
  expect(collectorScript(1)).toContain("sleep 1;");
  // df and the process walk run on the first two samples and on every fifth (SLOW_EVERY).
  expect(collectorScript(2)).toContain("if [ $n -lt 2 ] || [ $((n % 5)) -eq 0 ]");
  // Some builds of BusyBox timeout refuse `-s` and `-k`, and the nvidia readings
  // would disappear without a word. Every timeout takes `timeout 5`.
  for (const s of [collectorScript(1), collectorScript(1, "summary"), collectorScript(1, "watch")]) {
    expect(s).not.toContain("timeout -s");
    expect(s).not.toContain("timeout -k");
    expect(s).toContain("timeout 5 nvidia-smi");
  }
});

test("the collector has three modes: full is the default, summary and watch have the brief part", async () => {
  const modes: StatsMode[] = ["full", "summary", "watch"];
  expect(collectorScript(1)).toBe(collectorScript(1, "full"));
  const [full, summary, watch] = modes.map((m) => collectorScript(1, m));
  // The brief part, with its `</dev/null` inputs, belongs to summary and watch,
  // and the loop that reads `next` to watch alone.
  for (const brief of [summary, watch]) {
    expect(brief).toContain("brief() {");
    // Three single-process awks (brief, info, sample), each iterating ARGV with getline.
    expect(brief?.match(/awk 'BEGIN\{for\(i=1;i<ARGC;i\+\+\)\{fn=ARGV\[i\];/g)?.length).toBe(3);
  }
  expect(full).not.toContain("brief() {");
  expect(full).toContain("while :; do");
  expect(watch?.match(/while :; do/g)?.length).toBe(2);
  expect(watch).toContain("read -r mode");
  expect(summary).not.toContain("read -r mode");
  // The mode is a `StatsMode`. With a boolean beside the string "watch", a
  // truthiness test could choose the wrong part.
  const { readFileSync } = await import("node:fs");
  for (const f of ["src/stats.ts", "src/collector.ts", "src/server.ts"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    expect(src, f).not.toMatch(/summary:\s*boolean|d\.summary/);
  }
});

test("the awks of the collector never read the ssh stdin when no input file is readable", async () => {
  // Each awk opens files via `getline < fn` inside BEGIN and ends with `exit`, so
  // even with no readable file it never reads the stdin of ssh: it would wait for
  // ever, or eat the `next` lines of watch mode.
  for (const s of [collectorScript(1), collectorScript(1, "summary"), collectorScript(1, "watch")]) {
    expect(s.match(/awk 'BEGIN\{for\(i=1;i<ARGC;i\+\+\)\{fn=ARGV\[i\];rc=\(getline<fn\);[^']*\}exit\}' "\$@"/g)?.length).toBe(s.includes("brief()") ? 3 : 2);
  }
  // The brief part under sh, with stdin held open and no readable file, must end at once.
  if (!Bun.which("sh")) throw new Error("test prerequisite missing from PATH: sh");
  const script = collectorScript(1, "summary");
  const at = script.indexOf("set --; for f in /proc/uptime");
  expect(at).toBeGreaterThanOrEqual(0);
  const leg = script.slice(at, script.indexOf("2>/dev/null;", at) + "2>/dev/null;".length).replace("brief() { ", "").replace(/; \};$/, ";");
  const bogus = leg
    .replace("/proc/uptime", "/nonexistent_uptime_x").replace("/proc/loadavg", "/nonexistent_loadavg_x")
    .replace("/proc/stat", "/nonexistent_stat_x").replace("/proc/meminfo", "/nonexistent_meminfo_x")
    .replace("/proc/net/dev", "/nonexistent_netdev_x").replace("/proc/diskstats", "/nonexistent_disk_x");
  const proc = Bun.spawn(["sh", "-c", bogus], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(30_000).then(() => false)]);
  if (!exited) proc.kill("SIGKILL");
  expect(exited).toBe(true);
  expect(await proc.exited).toBe(0);
});

test("the short reading of a board or of Resources has the memory pressure", async () => {
  // Without it no machine there ever turned amber, unless its page was open too.
  const script = collectorScript(1, "watch");
  const at = script.indexOf("set --; for f in /proc/uptime");
  const leg = script.slice(at, script.indexOf("while :; do", at));
  const dir = mkdtempSync(join(tmpdir(), "psi-"));
  try {
    mkdirSync(join(dir, "pressure"));
    writeFileSync(join(dir, "pressure/memory"), "some avg10=31.50 avg60=9.00 avg300=2.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");
    const stand = leg.replace(/for f in [^;]*;/, `for f in ${dir}/pressure/memory;`).replaceAll("^/proc/", `^${dir}/`);
    const proc = Bun.spawn(["sh", "-c", `${stand} brief "$@"; echo @@end`], { stdout: "pipe", stderr: "pipe" });
    const { frames } = splitFrames(await new Response(proc.stdout).text());
    expect(defined(frames[0]).get("psi_memory")).toHaveLength(2);
    expect(leg).toContain(" /proc/pressure/memory;");
    expect(defined(parseSample(new Map([...defined(splitFrames(first).frames[0]), ["psi_memory", defined(defined(frames[0]).get("psi_memory"))]]), null, 4)).psi.memory).toBe(31.5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("new readings: disk busy, packet loss and OOM kills", () => {
  const withOom = (s: string, busyMs: number, drop: number) =>
    s.replace("@@netdev", "@@vmstat\noom_kill 3\n@@netdev").replace(/(vda .*) 0 30 40/, `$1 0 ${busyMs} 40`).replace(/(enp0s3:\d+\s+\d+\s+0\s+)0/, `$1${drop}`);
  const [a, b] = splitFrames(withOom(first, 30, 0) + withOom(second, 1030, 8)).frames.map((f) => parseSample(f, null, 4));
  expect(toMetrics(defined(a), null).diskBusyPct).toBeNull();
  const m = toMetrics(defined(b), defined(a));
  expect(m.diskBusyPct).toBeCloseTo(50); // 1000 ms of I/O in 2 s
  expect(m.netBadPerS).toBe(4);
  expect(m.oomKills).toBe(3);
  expect(toMetrics(defined(parseSample(defined(splitFrames(first).frames[0]), null, 4)), null).oomKills).toBeNull(); // no vmstat section
});

// The script itself against the /proc of this computer, under each login shell a machine
// may have: bash and zsh where installed, and POSIX sh (dash on Linux, bash in POSIX mode
// on macOS). bash and zsh alone would hide a bashism. The collector reads /proc of a Linux
// machine, so on macOS the test is skipped.
const hasProc = existsSync("/proc/stat");
if (!hasProc) console.error("SKIP collector live-/proc: no /proc on this host (pinned on the Linux CI leg)");
else if (!["bash", "zsh", "sh"].some((s) => Bun.which(s))) console.error("SKIP collector live-/proc: none of bash/zsh/sh on PATH (pinned where a login shell exists)");
else for (const shell of ["bash", "zsh", "sh"]) {
  if (!Bun.which(shell)) {
    console.error(`SKIP collector live-/proc under ${shell}: ${shell} not on PATH (the other login-shell leg still runs)`);
    continue;
  }
  test(`collector under ${shell}: reads /proc only, with df and the process walk on the first two samples`, async () => {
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
    const i = defined(parseInfo(defined(info)));
    // The values depend on the host. Without the info section there would be 0
    // CPUs, no hostname and no page size.
    expect(i.cpus).toBeGreaterThan(0);
    expect(i.hostname).not.toBe("");
    expect(i.kernel).toStartWith("Linux ");
    expect(i.pageKiB).not.toBeNull();
    expect(i.pageKiB).toBeGreaterThan(0);
    // Compared with values read here in another way: a constant page size or an
    // old hostname would pass the checks above.
    expect(i.pageKiB).toBe(Number((await Bun.$`getconf PAGESIZE`.text()).trim()) / 1024);
    expect(i.hostname).toBe(hostname());
    expect(defined(defined(f1).get("stat")).every((l) => /^(cpu|ctxt )/.test(l))).toBe(true);
    expect(defined(defined(f1).get("meminfo")).length).toBe(5);
    expect(defined(f1).has("df") && defined(f1).has("pids") && defined(f2).has("pids")).toBe(true);
    expect(defined(defined(f1).get("pids")).every((l) => /^\d+ \d+ \d+ \d+ -?\d+ ./.test(l))).toBe(true);
    const a = defined(parseSample(defined(f1), null, i.pageKiB));
    const b = defined(parseSample(defined(f2), a, i.pageKiB));
    expect(a.top).toEqual([]);
    expect(b.top.length).toBeGreaterThan(0);
    expect(defined(b.top[0]).mem).not.toBeNull();
    expect(defined(parseSample(defined(splitFrames("@@uptime\n9 9\n@@loadavg\n1 1 1 1/1 1\n@@end\n").frames[0]), b, 4)).top).toBe(b.top); // kept for a sample without the walk
    const m = toMetrics(b, a);
    expect(m.cpuPct).not.toBeNull();
    expect(m.memTotalKiB).toBeGreaterThan(0);
    expect(m.ifaces.length).toBeGreaterThan(0);
    expect(m.oomKills).not.toBeNull();
    expect(m.tcpRetransPerS).not.toBeNull();
    expect(defined(f1).has("sockstat6")).toBe(existsSync("/proc/net/sockstat6"));
  }, 60_000);
}

test("the collector names its sections without FNR and FILENAME", () => {
  // Read by one awk, all files would stand under the first section where these two are
  // missing, and every sample would read empty. Each awk iterates ARGV[i] with getline.
  for (const s of [collectorScript(1), collectorScript(1, "summary"), collectorScript(1, "watch")]) {
    expect(s).not.toContain("FNR");
    expect(s).not.toContain("FILENAME");
    expect(s).toContain("BEGIN{for(i=1;i<ARGC;i++){fn=ARGV[i];");
  }
});

test("CRLF frames parse like LF frames", () => {
  const { frames, rest } = splitFrames("@@uptime\r\n1 2\r\n@@end\r\n");
  expect(frames[0]?.get("uptime")).toEqual(["1 2"]);
  expect(rest).toBe("");
});

test("a sample with a non-numeric uptime or load is rejected, and a zero window has no rates", () => {
  const bad = (up: string, load: string) => new Map([["uptime", [`${up} 0`]], ["loadavg", [load]]]) as never;
  expect(parseSample(bad("abc", "0 0 0 0/0 0"), null, null)).toBeNull();
  expect(parseSample(bad("100", "NaN 0 0 0/0 0"), null, null)).toBeNull();
  const [fa, fb] = splitFrames(first + first.replace("100.00 9000", "100.00 9000")).frames;
  const a = defined(parseSample(defined(fa), null, 4));
  const b = defined(parseSample(defined(fb), a, 4));
  const m = toMetrics(b, a);
  expect(m.netRxBps).toBeNull();
  expect(m.diskReadBps).toBeNull();
  expect(m.cpuPct).toBeNull();
});

test("a very large busy delta reads as 100%, a negative RSS as missing, and a very large one as 100%", () => {
  const fr = (up: string, cpu: string, pid: string) =>
    `@@uptime\n${up} 0\n@@loadavg\n0 0 0 1/1 1\n@@stat\n${cpu}\n@@meminfo\nMemTotal: 100000 kB\n@@pids\n${pid}\n@@end\n`;
  const a = defined(parseSample(defined(splitFrames(fr("100", "cpu 0 0 0 1000 0 0 0 0", "5 100 0 1000 100 proc")).frames[0]), null, 4));
  const b = defined(parseSample(defined(splitFrames(fr("102", "cpu 1e308 0 0 1000 0 0 0 0", "5 200 0 1000 -500 proc")).frames[0]), a, 4));
  expect(toMetrics(b, a).cpuPct).toBe(100);
  expect(b.top).toEqual([{ pid: 5, started: 1000, cpu: 50, mem: null, elapsedS: 92, comm: "proc" }]);
  const c = defined(parseSample(defined(splitFrames(fr("102", "cpu 1e308 0 0 1000 0 0 0 0", "5 200 0 1000 999999999 proc")).frames[0]), a, 4));
  expect(c.top?.[0]?.mem).toBe(100);
});

test("top percentages stay finite for very large ticks and RSS", () => {
  const fr = (up: string, pid: string, mt = "100000") =>
    `@@uptime\n${up} 0\n@@loadavg\n0 0 0 1/1 1\n@@stat\ncpu 0 0 0 1000 0 0 0 0\n@@meminfo\nMemTotal: ${mt} kB\n@@pids\n${pid}\n@@end\n`;
  const a = defined(parseSample(defined(splitFrames(fr("100", "5 0 0 1000 100 proc")).frames[0]), null, 4));
  // The percentage times 10 overflows; as Infinity it would become null in JSON.
  const b = defined(parseSample(defined(splitFrames(fr("102", "5 1e308 0 1000 100 proc")).frames[0]), a, 4));
  expect(Number.isFinite(defined(b.top[0]).cpu)).toBe(true);
  expect(defined(b.top[0]).cpu).toBeGreaterThan(0);
  expect(JSON.stringify(b.top)).not.toContain("null");
  // 1e308 pages in 1 KiB overflow on the way, but the share is 100% and not unknown.
  const c = defined(parseSample(defined(splitFrames(fr("102", "5 200 0 1000 1e308 proc", "1")).frames[0]), a, 4));
  expect(defined(c.top[0]).mem).toBe(100);
});

test("malformed ticks give no CPU share in top, and the next two good samples do", () => {
  const fr = (up: string, pid: string) =>
    `@@uptime\n${up} 0\n@@loadavg\n0 0 0 1/1 1\n@@stat\ncpu 0 0 0 1000 0 0 0 0\n@@meminfo\nMemTotal: 100000 kB\n@@pids\n${pid}\n@@end\n`;
  // With a negative utime in the first sample, the delta gave a row of 1,000,010%.
  const a = defined(parseSample(defined(splitFrames(fr("100", "5 -1000000 0 1000 100 proc")).frames[0]), null, 4));
  const b = defined(parseSample(defined(splitFrames(fr("101", "5 10 0 1000 100 proc")).frames[0]), a, 4));
  expect(b.top).toEqual([]);
  // Fractional ticks are no count either.
  const c = defined(parseSample(defined(splitFrames(fr("100", "5 1.5 0 1000 100 proc")).frames[0]), null, 4));
  const d = defined(parseSample(defined(splitFrames(fr("101", "5 200 0 1000 100 proc")).frames[0]), c, 4));
  expect(d.top).toEqual([]);
  // The rows stay in `byPid`, which the kill check uses, so the next good pair has a rate: 10 ticks in 1 s at 100 Hz
  // are 10%.
  const e = defined(parseSample(defined(splitFrames(fr("102", "5 20 0 1000 100 proc")).frames[0]), b, 4));
  expect(e.top[0]?.cpu).toBe(10);
});

test("malformed counters give no negative memory and no CPU above 100%", () => {
  const bad = (up: string, mem: string, cpu: string) =>
    `@uptime\n${up} 0\n@@loadavg\n0 0 0 1/1 1\n@@stat\n${cpu}\n@@meminfo\n${mem}\n@@end\n`.replace("@uptime", "@@uptime");
  const a = defined(parseSample(defined(splitFrames(bad("100", "MemTotal: 1000 kB\nMemAvailable: 500 kB\nSwapTotal: 100 kB\nSwapFree: 50 kB", "cpu 0 0 0 1000 0 0 0 0")).frames[0]), null, null));
  const b = defined(parseSample(defined(splitFrames(bad("102", "MemTotal: 1000 kB\nMemAvailable: 2000 kB\nSwapTotal: 100 kB\nSwapFree: 200 kB", "cpu 500 0 0 600 0 0 0 0")).frames[0]), a, null));
  const m = toMetrics(b, a);
  expect(m.memUsedKiB).toBeNull(); // more available than there is
  expect(m.swapUsedKiB).toBeNull();
  expect(m.cpuPct).toBe(100); // busy +500 of total +100
});

test("counters that overflow in a sum or a product are missing", () => {
  const fr = (stat: string, extra: string) =>
    `@@uptime\n100 0\n@@loadavg\n0 0 0 1/1 1\n@@stat\n${stat}\n@@meminfo\nMemTotal: 1000 kB\n${extra}@@end\n`;
  const one = (txt: string) => defined(parseSample(defined(splitFrames(txt).frames[0]), null, null));
  // Eight finite fields near 1e308 add up to Infinity.
  expect(one(fr("cpu 1e308 1e308 1e308 1e308 1e308 1e308 1e308 1e308 0 0", "")).cpu).toBeNull();
  // Four finite error and drop counters too: the interface is missing in this sample.
  expect(one(fr("cpu 0 0 0 1000 0 0 0 0", "@@netdev\neth0: 0 0 1e308 1e308 0 0 0 0 0 0 1e308 1e308 0 0 0 0\n")).net.size).toBe(0);
  // A sector count above about 3.5e305 overflows when multiplied by 512.
  expect(one(fr("cpu 0 0 0 1000 0 0 0 0", "@@diskstats\n 253 0 vda 100 0 1e306 10 50 0 1e306 20 0 30 40 0 0 0 0 0 0\n")).disk.size).toBe(0);
  // More digits than a float can hold: missing, not "0 kB" or 0 sockets.
  const huge = "9".repeat(400);
  const m = one(fr("cpu 0 0 0 1000 0 0 0 0", `@@sockstat\nTCP: inuse ${huge} orphan 0\n`).replace("MemTotal: 1000 kB", `MemTotal: ${huge} kB`));
  expect(toMetrics(m, null).memTotalKiB).toBeNull();
  expect(m.tcpInUse).toBeNull();
  // A real zero is a zero.
  const zero = one(fr("cpu 0 0 0 1000 0 0 0 0", "@@sockstat\nTCP: inuse 0 orphan 0\n").replace("MemTotal: 1000 kB", "MemTotal: 0 kB"));
  expect(zero.tcpInUse).toBe(0);
  expect(toMetrics(zero, null).memTotalKiB).toBe(0);
});

test("a malformed line of one core does not move the later cores", () => {
  const fr = (up: string, cpu0: string, cpu1: string) =>
    `@@uptime\n${up} 0\n@@loadavg\n0 0 0 1/1 1\n@@stat\ncpu 2000 0 0 2000 0 0 0 0 0 0\ncpu0 ${cpu0}\ncpu1 ${cpu1}\n@@meminfo\n@@end\n`;
  const a = defined(parseSample(defined(splitFrames(fr("100", "1000 0 0 1000 0 0 0 0 0 0", "1000 0 0 1000 0 0 0 0 0 0")).frames[0]), null, null));
  // cpu0 is malformed (negative idle), and the busy cpu1 must not appear as core 0.
  const b = defined(parseSample(defined(splitFrames(fr("200", "-5 0 0 1000 0 0 0 0 0 0", "2000 0 0 1000 0 0 0 0 0 0")).frames[0]), a, null));
  expect(b.cores).toHaveLength(2);
  expect(toMetrics(b, a).corePct).toEqual([null, 100]);
});

test("a core index past the cap is a malformed line", () => {
  const fr = (cores: string) =>
    `@@uptime\n100 0\n@@loadavg\n0 0 0 1/1 1\n@@stat\ncpu 2000 0 0 2000 0 0 0 0 0 0\n${cores}@@meminfo\n@@end\n`;
  const wild = defined(parseSample(defined(splitFrames(fr("cpu100000000 1 0 0 1000 0 0 0 0 0 0\n")).frames[0]), null, null));
  expect(wild.cores).toHaveLength(0);
  expect(toMetrics(wild, null).corePct).toEqual([]);
  // A high core within the cap keeps its index.
  const hi = defined(parseSample(defined(splitFrames(fr("cpu1024 1 0 0 1000 0 0 0 0 0 0\n")).frames[0]), null, null));
  expect(hi.cores).toHaveLength(1025);
  expect(hi.cores[1024]).not.toBeNull();
});

test("fields that are empty or not decimal are malformed", () => {
  const fr = (snmp: string) => `@@uptime\n100 0\n@@loadavg\n0 0 0 1/1 1\n@@snmp\n${snmp}\n@@end\n`;
  const head = "Tcp: RtoAlgorithm RetransSegs InErrs";
  // A double space is an empty value and not 0; 0x10 is no decimal number.
  expect(parseSample(defined(splitFrames(fr(`${head}\nTcp: 1  0`)).frames[0]), null, null)?.tcpRetrans).toBeNull();
  expect(parseSample(defined(splitFrames(fr(`${head}\nTcp: 1 0x10 0`)).frames[0]), null, null)?.tcpRetrans).toBeNull();
  expect(parseSample(defined(splitFrames(fr(`${head}\nTcp: 1 0b101 0`)).frames[0]), null, null)?.tcpRetrans).toBeNull();
  expect(parseSample(defined(splitFrames(fr(`${head}\nTcp: 1 42 0`)).frames[0]), null, null)?.tcpRetrans).toBe(42);
  // Without an uptime the sample is rejected.
  expect(parseSample(defined(splitFrames("@@uptime\n 0\n@@loadavg\n0 0 0 1/1 1\n@@end\n").frames[0]), null, null)).toBeNull();
  // The process rows are parsed as strictly: 0x10 becomes 0 and not 16, and a double
  // space is an empty utime, which does not move the fields behind it.
  const pidsOf = (pids: string) => {
    const p = defined(defined(parseSample(defined(splitFrames(`@@uptime\n100 0\n@@loadavg\n0 0 0 1/1 1\n@@pids\n${pids}\n@@end\n`).frames[0]), null, null)).procs);
    const out = new Map<number, { ticks: number; start: number; rssPages: number; comm: string }>();
    for (let i = 0; i < p.count; i++) {
      const line = defined(p.lines[p.lineIdx[i] ?? 0]);
      const start = p.commStart[i] ?? line.length;
      out.set(p.pids[i] ?? 0, { ticks: p.ticks[i] ?? NaN, start: p.starts[i] ?? NaN, rssPages: p.rssPages[i] ?? NaN, comm: start < line.length ? line.slice(start) : "" });
    }
    return out;
  };
  // A pid of 0x10 reads as 0 and is dropped, like every pid that cannot be killed.
  expect([...pidsOf("0x10 5 5 1000 10 A\n11 0 0 1000 10 B").entries()]).toEqual([
    [11, { ticks: 0, start: 1000, rssPages: 10, comm: "B" }],
  ]);
  expect([...pidsOf("12  5 1000 10 A").entries()]).toEqual([[12, { ticks: 5, start: 1000, rssPages: 10, comm: "A" }]]);
  expect([...pidsOf("12 0x10 0 1000 10 A").entries()]).toEqual([[12, { ticks: 0, start: 1000, rssPages: 10, comm: "A" }]]);
  // A row with a negative or fractional pid is dropped, because a row in `top` can be killed.
  expect([...pidsOf("-5 5 5 1000 10 A\n7 0 0 1000 10 B").entries()]).toEqual([[7, { ticks: 0, start: 1000, rssPages: 10, comm: "B" }]]);
  expect([...pidsOf("1.5 5 5 1000 10 A\n7 0 0 1000 10 B").entries()]).toEqual([[7, { ticks: 0, start: 1000, rssPages: 10, comm: "B" }]]);
  // Cut before rss, a line is dropped: it would show an rss of 0 and no name. Cut right
  // after rss, it keeps its row with an empty name.
  expect([...pidsOf("12 5 5 1000\n7 0 0 1000 10 B").entries()]).toEqual([[7, { ticks: 0, start: 1000, rssPages: 10, comm: "B" }]]);
  expect([...pidsOf("12 5 5 1000 10").entries()]).toEqual([[12, { ticks: 10, start: 1000, rssPages: 10, comm: "" }]]);
});

test("negative cpu fields, context switches and pids are malformed readings", () => {
  const fr = (up: string, cpu: string, ctxt: string, pids: string) =>
    `@@uptime\n${up} 0\n@@loadavg\n0 0 0 1/1 1\n@@stat\n${cpu}\nctxt ${ctxt}\n@@pids\n${pids}\n@@end\n`;
  const a = defined(parseSample(defined(splitFrames(fr("100", "cpu 0 0 0 0 0 0 0 0", "0", "7 0 0 5 good")).frames[0]), null, null));
  // With negative idle, busy would exceed the total and be clamped to 100%.
  const b = defined(parseSample(defined(splitFrames(fr("102", "cpu 200 0 0 -100 0 0 0 0", "-50", "7 100 0 5 good")).frames[0]), a, null));
  expect(b.cpu).toBeNull();
  expect(toMetrics(b, a).cpuPct).toBeNull();
  expect(b.ctxt).toBeNull();
  expect(toMetrics(b, a).ctxtPerS).toBeNull();
  // A rate needs a good value on both sides.
  const c = defined(parseSample(defined(splitFrames(fr("104", "cpu 300 0 0 200 0 0 0 0", "1000", "7 200 0 5 good")).frames[0]), b, null));
  expect(toMetrics(c, b).ctxtPerS).toBeNull(); // the previous value is missing
  const d = defined(parseSample(defined(splitFrames(fr("106", "cpu 400 0 0 300 0 0 0 0", "2000", "7 300 0 5 good")).frames[0]), c, null));
  expect(toMetrics(d, c).ctxtPerS).toBe(500);
  // Negative, fractional and unsafe pids never reach `top`.
  const e = defined(parseSample(defined(splitFrames(fr("108", "cpu 500 0 0 400 0 0 0 0", "3000", "-1 100 0 5 evil\n7.5 100 0 5 frac\n1e21 100 0 5 huge\n7 400 0 5 good")).frames[0]), d, null));
  expect(e.top.map((r) => r.pid)).toEqual([7]);
});

test("pids that the kill endpoint refuses (0, or above 4194304) never reach top", () => {
  const fr = (up: string, pids: string) =>
    `@@uptime\n${up} 0\n@@loadavg\n0 0 0 1/1 1\n@@pids\n${pids}\n@@end\n`;
  const a = defined(parseSample(defined(splitFrames(fr("100", "0 0 0 0 100 zero\n4194305 0 0 0 100 over\n5 0 0 0 100 good")).frames[0]), null, null));
  const b = defined(parseSample(defined(splitFrames(fr("102", "0 100 0 0 100 zero\n4194305 100 0 0 100 over\n5 100 0 0 100 good")).frames[0]), a, null));
  expect(b.top.map((r) => r.pid)).toEqual([5]);
});

test("a df mount point containing a space is kept whole", () => {
  const spaced = first.replace("6% /\n", "6% /mnt/my disk\n");
  const s = defined(parseSample(defined(splitFrames(spaced).frames[0]), null, 4));
  expect(s.fs.some((f) => f.mount === "/mnt/my disk")).toBe(true);
});

test("df rows wrapped onto two lines (BSD/macOS long device names) are joined, and the mount is kept", () => {
  const wrapped = (hdr: string, rows: string) =>
    `@@uptime\n100 0\n@@loadavg\n0 0 0 1/1 1\n@@stat\ncpu 0 0 0 1000 0 0 0 0\n@@meminfo\nMemTotal: 1000 kB\n@@df\n${hdr}\n${rows}@@end\n`;
  const one = (hdr: string, rows: string) => defined(parseSample(defined(splitFrames(wrapped(hdr, rows)).frames[0]), null, null)).fs;
  // A wrapped row without a type, then a normal one.
  expect(one("Filesystem 1024-blocks Used Available Capacity Mounted on",
    "/dev/disk3s5s1\n265591976 15172676 250402916 6% /\n/dev/vdc 1000 500 500 50% /data\n"))
    .toEqual([{ mount: "/", type: "", sizeKiB: 265575592, usedKiB: 15172676 }, { mount: "/data", type: "", sizeKiB: 1000, usedKiB: 500 }]);
  // Wrapped under `-T`: the type is kept.
  expect(one("Filesystem Type 1024-blocks Used Available Capacity Mounted on", "/dev/disk3s5s1\next4 1000 500 500 50% /\n"))
    .toEqual([{ mount: "/", type: "ext4", sizeKiB: 1000, usedKiB: 500 }]);
  // A wrapped pseudo filesystem is dropped by its device name.
  expect(one("Filesystem 1024-blocks Used Available Capacity Mounted on", "tmpfs\n1000 500 500 50% /run\n/dev/vdc 2000 100 1900 5% /data\n"))
    .toEqual([{ mount: "/data", type: "", sizeKiB: 2000, usedKiB: 100 }]);
  // A device name alone at the end gives no row.
  expect(one("Filesystem 1024-blocks Used Available Capacity Mounted on", "/dev/vdc 2000 100 1900 5% /data\n/dev/lonely\n"))
    .toEqual([{ mount: "/data", type: "", sizeKiB: 2000, usedKiB: 100 }]);
});

test("the df of the collector tries the next form until one prints a data row", async () => {
  // A df can accept `-T`, print its header alone and exit 0; that must not count
  // as an answer. A form that prints something and fails must not add a second
  // table. The part is cut out of collectorScript and run under sh with a stub
  // df on PATH.
  const script = collectorScript(1, "summary");
  const at = script.indexOf("echo @@df;");
  const marker = "printf '%s\\n' \"$_df\";";
  const leg = script.slice(script.indexOf("_to=0;"), script.indexOf("gpu=0;")) + script.slice(at, script.indexOf(marker) + marker.length);
  expect(leg).toContain("for _a in -kPT -kP -k;");
  expect(leg).toContain("_dfs /");
  // The parser reads a bare `6%` and decimal numbers, so the login locale of the
  // machine must not change the output of df or awk.
  expect(leg).toContain('LC_ALL=C df "$@"');
  expect(leg).toContain(String.raw`export LC_ALL=C; exec timeout 3 df \"\$@\"`);
  expect(script).toContain("LC_ALL=C awk '");
  const dir = mkdtempSync(join(tmpdir(), "dfstub-"));
  writeFileSync(join(dir, "df"), '#!/bin/sh\ncase "$*" in\n  *"-kPT"*) printf \'Filesystem Type 1024-blocks Used Available Capacity Mounted on\\n\'; exit 0 ;;\n  *"-kP"*) exit 1 ;;\n  *) printf \'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/vdc 1000 500 500 50%% /\\n\' ;;\nesac\n', { mode: 0o755 });
  const proc = Bun.spawn(["sh", "-c", leg], { stdout: "pipe", stderr: "pipe", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(out).toContain("@@df");
  expect(out).toContain("/dev/vdc 1000 500 500 50% /");
  // One table: the header of the first form is not sent.
  expect(out.match(/Filesystem/g)?.length).toBe(1);
  rmSync(dir, { recursive: true, force: true });
});

/** The `df` part of the collector script, run under `sh` with stand-ins on PATH. */
async function dfLeg(stubs: Record<string, string>, mode?: "summary", times = 1, wrap: string[] = []): Promise<string[]> {
  const script = collectorScript(1, mode);
  const at = script.indexOf("echo @@df;");
  const marker = "printf '%s\\n' \"$_df\";";
  const leg = script.slice(script.indexOf("_to=0;"), script.indexOf("gpu=0;")) + script.slice(at, script.indexOf(marker, at) + marker.length).repeat(times);
  const dir = mkdtempSync(join(tmpdir(), "dfleg-"));
  try {
    for (const [name, body] of Object.entries(stubs)) writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const proc = Bun.spawn([...wrap, "sh", "-c", leg], { stdout: "pipe", stderr: "pipe", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    const text = await new Response(proc.stdout).text();
    proc.kill();
    return text.split("\n").filter((l) => l.startsWith("/dev/")).map((l) => l.split(" ").at(-1) ?? "");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("a mount that no longer answers costs its own row, not the telemetry", async () => {
  if (!Bun.which("timeout")) return; // without `timeout`, as on macOS, df is read as it is
  const head = "echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'";
  const root = "echo '/dev/vda 1000 500 500 50% /'";
  const data = "echo '/dev/vdb 1000 970 30 97% /data'";
  const whole = `case "$*" in *" /") ${head}; ${root}; exit 0;; esac`;
  const start = performance.now();
  expect(await Promise.all([
    // A network server is gone: statfs waits, except for the local disks.
    dfLeg({ df: `case "$*" in *l*) ${head}; ${root}; ${data}; exit 0;; esac; exec sleep 20` }),
    // The same where -T with -l prints nothing, as on BSD.
    dfLeg({ df: `case "$*" in *Tl*) ${head}; exit 0;; *l*) ${head}; ${root}; ${data}; exit 0;; esac; exec sleep 20` }),
    // A dead FUSE mount counts as local, and a BusyBox df has no -l.
    dfLeg({ df: `${whole}; exec sleep 20` }),
    dfLeg({ df: `${whole}; case "$*" in *l*) exit 1;; esac; exec sleep 20` }),
  ])).toEqual([["/", "/data"], ["/", "/data"], ["/"], ["/"]]);
  expect(performance.now() - start).toBeLessThan(15_000);
}, 20_000);

test("a df that no signal ends costs its own rows, and is not started again while it waits", async () => {
  if (!Bun.which("timeout")) return;
  const row = (dev: string, mount: string) => `echo '/dev/${dev} 1000 500 500 50% ${mount}'`;
  const calls = join(mkdtempSync(join(tmpdir(), "dfcalls-")), "calls");
  // A FUSE process took the question and does not answer: here the signal is ignored, as in uninterruptible sleep.
  const df = `echo "$*" >> ${calls}; case "$*" in *l*|*" /") echo header; ${row("vda", "/")}; ${row("vdb", "/data")}; exit 0;; esac; trap '' TERM; exec sleep 12`;
  const start = performance.now();
  expect(await dfLeg({ df }, undefined, 3)).toEqual(["/", "/data", "/", "/data", "/", "/data"]);
  expect(performance.now() - start).toBeLessThan(10_000); // `timeout df` alone would wait for all twelve seconds
  expect(readFileSync(calls, "utf8")).toBe("-kPT\n-kPTl\n-kPTl\n-kPTl\n");
  rmSync(dirname(calls), { recursive: true, force: true });
}, 20_000);

test("a mount that answers again is back, also where nothing reaps the df that waited for it", async () => {
  // PID 1 is a program that never waits for the children it inherits, as in many containers.
  const own = ["unshare", "-Urpf", "--kill-child", "--mount-proc"];
  if (!Bun.which("timeout") || !Bun.which("unshare") || Bun.spawnSync([...own, "true"], { stdout: "ignore", stderr: "ignore" }).exitCode !== 0) return;
  const row = (dev: string, mount: string) => `echo '/dev/${dev} 1000 500 500 50% ${mount}'`;
  const once = join(mkdtempSync(join(tmpdir(), "dfonce-")), "once");
  // The first question takes 3 s. The round after it ends when that df has.
  const df = `case "$*" in *l*) sleep 1.5;; *) mkdir ${once} 2>/dev/null && sleep 3; nas=1;; esac; echo header; ${row("vda", "/")}; [ -z "$nas" ] || ${row("vdc", "/mnt/nas")}`;
  expect(await dfLeg({ df }, undefined, 2, [...own, "sh", "-c", '"$@" & exec sleep 12 > /dev/null', "sh"])).toEqual(["/", "/", "/mnt/nas"]);
  rmSync(dirname(once), { recursive: true, force: true });
}, 20_000);

test("a df that answers leaves no process behind, also where nothing reaps one that lost its parent", async () => {
  const own = ["unshare", "-Urpf", "--kill-child", "--mount-proc"];
  if (!Bun.which("timeout") || !Bun.which("unshare") || Bun.spawnSync([...own, "true"], { stdout: "ignore", stderr: "ignore" }).exitCode !== 0) return;
  const zombies = `"$@"; sleep 0.2; echo "/dev/zombies $(grep -ls '^State:.Z' /proc/[0-9]*/status | wc -l)"`;
  expect(await dfLeg({ df: "echo header; echo '/dev/vda 1000 500 500 50% /'" }, undefined, 3, [...own, "sh", "-c", `(${zombies}) & exec sleep 12 > /dev/null`, "sh"])).toEqual(["/", "/", "/", "0"]);
}, 20_000);

test("a share with spaces in its name is listed, and a file the container engine mounts is not", () => {
  const fs = (...rows: string[]) => defined(parseSample(new Map([["uptime", ["1.00 1"]], ["loadavg", ["0 0 0 1/2 3"]], ["df", rows]]), null, 4)).fs.map((f) => [f.mount, f.type, f.sizeKiB]);
  const typed = "Filesystem Type 1024-blocks Used Available Capacity Mounted on";
  const plain = "Filesystem 1024-blocks Used Available Capacity Mounted on";
  expect(fs(typed, "//nas/Media Files cifs 1000 990 10 99% /mnt/my media", "//nas/Old Files cifs 2000 100 1900 5% /mnt/old")).toEqual([["/mnt/my media", "cifs", 1000], ["/mnt/old", "cifs", 2000]]);
  expect(fs(plain, "//nas/Media Files 1000 990 10 99% /mnt/media")).toEqual([["/mnt/media", "", 1000]]);
  expect(fs(typed, "overlay overlay 1000 400 600 40% /", "/dev/sda1 ext4 9000 8900 100 99% /dev/termination-log")).toEqual([["/", "overlay", 1000]]);
});

test("an interface that has just appeared does not hide the packet errors of the others", () => {
  const at = (uptime: number, net: string[]) => defined(parseSample(new Map([["uptime", [`${uptime}.00 1`]], ["loadavg", ["0 0 0 1/2 3"]], ["netdev", net]]), null, 4));
  const eth = (rx: number, bad: number) => `eth0: ${rx} 1 ${bad} 0 0 0 0 0 0 0 0 0 0 0 0 0`;
  const before = at(100, [eth(1000, 5)]);
  const after = at(102, [eth(3000, 25), "veth1a2b: 90 1 0 0 0 0 0 0 90 1 0 0 0 0 0 0"]);
  expect(toMetrics(after, before)).toMatchObject({ netRxBps: 1000, netBadPerS: 10 });
  expect(toMetrics(after, null).netBadPerS).toBeNull();
});

test("disks are listed where timeout takes its seconds as -t", async () => {
  const df = "echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'; echo '/dev/vda 1000 500 500 50% /'";
  // BusyBox before 1.30: a bare number is the program to run.
  expect(await dfLeg({ df, timeout: '[ "$1" = -t ] || { echo "timeout: can\'t execute \'$1\'" >&2; exit 127; }; shift 2; exec "$@"' })).toEqual(["/"]);
});

test("the root of a container is storage, the image under an ostree system is not", () => {
  const fs = (rows: string[]) => defined(parseSample(new Map([["uptime", ["1.00 1"]], ["loadavg", ["0 0 0 1/2 3"]], ["df", ["header", ...rows]]]), null, 4)).fs;
  expect(fs(["overlay overlay 1000 400 600 40% /", "tmpfs tmpfs 64 0 64 0% /dev", "/dev/vda1 ext4 2000 100 1900 5% /data"])).toEqual([
    { mount: "/", type: "overlay", sizeKiB: 1000, usedKiB: 400 }, { mount: "/data", type: "ext4", sizeKiB: 2000, usedKiB: 100 },
  ]);
  expect(fs(["overlay 1000 400 600 40% /"])).toEqual([{ mount: "/", type: "", sizeKiB: 1000, usedKiB: 400 }]);
  expect(fs(["/dev/vda1 ext4 2000 100 1900 5% /", "overlay overlay 2000 100 1900 5% /var/lib/docker/overlay2/ab/merged"]).map((f) => f.mount)).toEqual(["/"]);
  expect(fs(["composefs overlay 24 24 0 100% /", "/dev/vda4 xfs 2000 100 1900 5% /sysroot"]).map((f) => f.mount)).toEqual(["/sysroot"]);
});

test("process ages in a container count from the boot that start times count from", () => {
  // An LXC container up for 100 s on a host up for a day: lxcfs gives the container an uptime of its own, but
  // `/proc/<pid>/stat` counts from the host's boot. The walk's own process has just started.
  const at = (uptime: number, ticks: number, prev: Sample | null) => {
    const now = 86_400 + uptime;
    return defined(parseSample(new Map([["uptime", [`${uptime}.00 1`]], ["loadavg", ["0 0 0 1/2 3"]],
      ["pids", [`5 ${ticks} 0 ${86_400 * 100} 0 init`, `6 ${ticks} 0 ${(now - 30) * 100} 0 job`, `${uptime} 0 0 ${now * 100} 0 awk`]]]), prev, 4));
  };
  const s = at(110, 100, at(100, 0, null));
  expect(s.top.map((p) => [p.comm, p.elapsedS])).toEqual([["init", 110], ["awk", 0]]);
  expect(at(120, 200, s).top.map((p) => [p.comm, p.elapsedS])).toEqual([["init", 120], ["awk", 0]]);
});

test("the files a container engine mounts and an automount point are not disks", () => {
  const fs = (...rows: string[]) => defined(parseSample(new Map([["uptime", ["1.00 1"]], ["loadavg", ["0 0 0 1/2 3"]], ["df", ["header", ...rows]]]), null, 4)).fs.map((f) => f.mount);
  expect(fs("overlay overlay 1000 930 70 93% /", "/dev/vda1 ext4 1000 930 70 93% /etc/hosts")).toEqual(["/"]);
  expect(fs("overlay overlay 1000 930 70 93% /", "/dev/vda1 ext4 1000 930 70 93% /etc/resolv.conf", "/dev/vdb ext4 1000 10 990 1% /data")).toEqual(["/", "/data"]);
  expect(fs("/dev/vda1 ext4 1000 500 500 50% /", "systemd-1 autofs 1000 990 10 99% /ai", "nas:/ai nfs4 1000 990 10 99% /ai")).toEqual(["/", "/ai"]);
});

test("snap images mounted through FUSE are not storage", () => {
  // An Ubuntu container cannot mount squashfs, so snapd uses FUSE. The rows are from a Proxmox container
  // (forum.proxmox.com, thread 171791): the images are read-only, always full, and raised a disk alert.
  const df = [
    "Filesystem Type 1024-blocks Used Available Capacity Mounted on",
    "vmpool/subvol-111-disk-0 zfs 536870912 229638144 307232768 43% /",
    "snapfuse fuse.snapfuse 51200 51200 0 100% /snap/snapd/24792",
    "squashfuse fuse.squashfuse 57344 57344 0 100% /snap/core18/2934",
  ];
  const s = defined(parseSample(new Map([["uptime", ["1.00 1"]], ["loadavg", ["0 0 0 1/2 3"]], ["df", df]]), null, 4));
  expect(s.fs).toEqual([{ mount: "/", type: "zfs", sizeKiB: 536870912, usedKiB: 229638144 }]);
});

test("a filesystem is as full as df says, not as its raw size suggests", () => {
  // ext4 keeps 5% for root and btrfs has space it cannot allocate, so nothing is left well before used reaches the size.
  // Rows of a full ext4 disk and of a btrfs disk, as df printed them.
  const df = ["header", "/dev/vda1 ext4 38389 36339 2 100% /", "/dev/nvme0n1p2 btrfs 5781878784 3846276264 1240364080 76% /data", "/dev/vdb ext4 1000 990 -40 105% /over"];
  const s = defined(parseSample(new Map([["uptime", ["1.00 1"]], ["loadavg", ["0 0 0 1/2 3"]], ["df", df]]), null, 4));
  expect(s.fs.map((f) => [f.mount, Math.ceil((100 * f.usedKiB) / f.sizeKiB)])).toEqual([["/", 100], ["/data", 76], ["/over", 100]]);
});

test("a mounted CD image is not storage", () => {
  // Read-only and always full. The rows are from a Linux guest with an ISO mounted.
  const df = ["Filesystem Type 1024-blocks Used Available Capacity Mounted on", "/dev/sda1 ext4 1000 500 500 50% /", "/dev/sdf iso9660 3298 3298 0 100% /srv/repo"];
  const s = defined(parseSample(new Map([["uptime", ["1.00 1"]], ["loadavg", ["0 0 0 1/2 3"]], ["df", df]]), null, 4));
  expect(s.fs.map((f) => f.mount)).toEqual(["/"]);
});

test("a running AppImage is not storage", () => {
  // It mounts itself read-only and always full, with its own file name as the device and FUSE type.
  const rows = (...df: string[]) => defined(parseSample(new Map([["uptime", ["1.00 1"]], ["loadavg", ["0 0 0 1/2 3"]], ["df", ["header", ...df]]]), null, 4)).fs.map((f) => f.mount);
  const root = "/dev/vda2 ext4 1000 500 500 50% /";
  expect(rows(root, "nvim.appimage fuse.nvim.appimage 35712 35712 0 100% /tmp/.mount_nvim.aKfPbLm")).toEqual(["/"]);
  expect(rows("nvim.appimage 35712 35712 0 100% /tmp/.mount_nvim.aKfPbLm")).toEqual([]); // df without types
  expect(rows(root, "me@nas:/data fuse.sshfs 1000 1000 0 100% /mnt/nas")).toEqual(["/", "/mnt/nas"]);
});

test("df without a type column (BSD/BusyBox fallback) still parses, pseudo filesystems dropped", () => {
  const noType = first
    .replace("Filesystem     Type  1024-blocks", "Filesystem 1024-blocks")
    .replace("/dev/vdc       ext4    265591976 15172676 250402916       6% /\n", "/dev/vdc 265591976 15172676 250402916 6% /mnt/my disk\n")
    .replace("shm            tmpfs     1048576        4   1048572       1% /dev/shm\n", "shm 1048576 4 1048572 1% /dev/shm\n")
    .replace("/dev/vdc       ext4    265591976 15172676 250402916       6% /workspace\n", "");
  const s = defined(parseSample(defined(splitFrames(noType).frames[0]), null, 4));
  expect(s.fs).toEqual([{ mount: "/mnt/my disk", type: "", sizeKiB: 265575592, usedKiB: 15172676 }]);
});

test("fractional values of whole counts are missing", () => {
  const fr = (load: string, extra: string) =>
    `@@uptime\n100 0\n@@loadavg\n${load}\n@@stat\ncpu 0 0 0 1000 0 0 0 0\n@@meminfo\nMemTotal: 1000 kB\n${extra}@@end\n`;
  const one = (txt: string) => defined(parseSample(defined(splitFrames(txt).frames[0]), null, null));
  const frac = one(fr("0 0 0 1.9/2.9 1", "@@vmstat\noom_kill 2.9\n"));
  expect([frac.procsRunning, frac.procsTotal, frac.oomKills]).toEqual([null, null, null]);
  const mf = one(fr("0 0 0 1/2 1", "@@sockstat\nTCP: inuse 19.9 orphan 0\n").replace("1000 kB", "1000.9 kB"));
  expect(toMetrics(mf, null).memTotalKiB).toBeNull();
  expect(mf.tcpInUse).toBeNull();
  const whole = one(fr("0 0 0 6/450 1", "@@vmstat\noom_kill 3\n@@sockstat\nTCP: inuse 19 orphan 0\n"));
  expect([whole.procsRunning, whole.procsTotal, whole.oomKills, whole.tcpInUse]).toEqual([6, 450, 3, 19]);
  // The IPv4 file leaves out a listener on [::] and all it accepts.
  const both = (v6: string) => one(fr("0 0 0 6/450 1", `@@sockstat\nTCP: inuse 19 orphan 0\n@@sockstat6\n${v6}`)).tcpInUse;
  expect([both("TCP6: inuse 12\nUDP6: inuse 5\n"), both(""), both("UDP6: inuse 5\n"), both("TCP6: inuse 1.5\n")]).toEqual([31, 19, 19, null]);
  // Malformed netdev counters drop the interface rather than fabricating 0.
  for (const bad of ["abc", "0x10", "1e309", "NaN"]) {
    const net = one(fr("0 0 0 1/1 1", `@@netdev\neth0: ${bad} 0 0 0 0 0 0 0 500 0 0 0\n`)).net;
    expect(net.size, bad).toBe(0);
  }
});

test("fractional counts of context switches and TCP retransmits are missing", () => {
  const fr = (up: string, ctxt: string, retrans: string) =>
    `@@uptime\n${up} 0\n@@loadavg\n0 0 0 1/1 1\n@@stat\ncpu 0 0 0 1000 0 0 0 0\nctxt ${ctxt}\n@@snmp\nTcp: RtoAlgorithm RetransSegs InErrs\nTcp: 1 ${retrans} 0\n@@end\n`;
  const a = defined(parseSample(defined(splitFrames(fr("100", "5000.5", "10.9")).frames[0]), null, null));
  const b = defined(parseSample(defined(splitFrames(fr("102", "7000.5", "20.9")).frames[0]), a, null));
  expect([a.ctxt, a.tcpRetrans, b.ctxt, b.tcpRetrans]).toEqual([null, null, null, null]);
  expect([toMetrics(b, a).ctxtPerS, toMetrics(b, a).tcpRetransPerS]).toEqual([null, null]);
  // A whole count is read, also in exponent notation.
  const c = defined(parseSample(defined(splitFrames(fr("104", "1e3", "42")).frames[0]), b, null));
  expect([c.ctxt, c.tcpRetrans]).toEqual([1000, 42]);
});

test("network and disk rows with fractional counters are missing", () => {
  const fr = (net: string, disk: string) =>
    `@@uptime\n100 0\n@@loadavg\n0 0 0 1/1 1\n@@netdev\n${net}\n@@diskstats\n${disk}\n@@end\n`;
  const goodNet = "eth0: 1000 0 0 0 0 0 0 0 500 0 0 0";
  const goodDisk = " 253 0 vda 0 0 10 0 0 0 20 0 0 0 0 0 0 0";
  // A fractional rx and a fractional disk-busy value each drop their own row.
  const fracRx = defined(parseSample(defined(splitFrames(fr("eth0: 1000.5 0 0 0 0 0 0 0 500 0 0 0", goodDisk)).frames[0]), null, null));
  expect(fracRx.net.size).toBe(0);
  expect(fracRx.disk.has("vda")).toBe(true);
  const fracBusy = defined(parseSample(defined(splitFrames(fr(goodNet, " 253 0 vda 0 0 10 0 0 0 20 0 0 5.5 0 0 0 0")).frames[0]), null, null));
  expect(fracBusy.net.has("eth0")).toBe(true);
  expect(fracBusy.disk.size).toBe(0);
  const whole = defined(parseSample(defined(splitFrames(fr(goodNet, goodDisk)).frames[0]), null, null));
  expect(whole.net.get("eth0")).toEqual({ rx: 1000, tx: 500, bad: 0 });
  expect(whole.disk.get("vda")).toEqual({ read: 5120, written: 10240, busyMs: 0 });
});

test("filesystem rows with fractional sizes or used past size are missing rows", () => {
  const fr = (row: string) =>
    `@@uptime\n100 0\n@@loadavg\n0 0 0 1/1 1\n@@stat\ncpu 0 0 0 1000 0 0 0 0\n@@meminfo\nMemTotal: 1000 kB\n@@df\nFilesystem Type 1024-blocks\n${row}\n@@end\n`;
  const fsOf = (row: string) => defined(parseSample(defined(splitFrames(fr(row)).frames[0]), null, null)).fs;
  expect(fsOf("/dev/x ext4 100.9 50 0 50% /")).toEqual([]);
  expect(fsOf("/dev/x ext4 100 200 0 200% /")).toEqual([]);
  expect(fsOf("/dev/x ext4 100 -5 0 0% /")).toEqual([]);
  expect(fsOf("/dev/x ext4 -100 -200 0 0% /")).toEqual([]);
  expect(fsOf("/dev/x ext4 100 50 50 50% /")).toEqual([{ mount: "/", type: "ext4", sizeKiB: 100, usedKiB: 50 }]);
});

test("per-process CPU caps at 100% per reported core, and a start time that cannot be used for a kill gives no top row", () => {
  const fr = (up: string, ut: string, start: string, cores: string) =>
    `@@uptime\n${up} 0\n@@loadavg\n0 0 0 1/1 1\n@@stat\ncpu 0 0 0 1000 0 0 0 0\n${cores}@@meminfo\nMemTotal: 100000 kB\n@@pids\n5 ${ut} 0 ${start} 100 proc\n@@end\n`;
  const oneCore = "cpu0 0 0 0 1000 0 0 0 0\n";
  const a = defined(parseSample(defined(splitFrames(fr("100", "0", "1000", oneCore)).frames[0]), null, 4));
  const b = defined(parseSample(defined(splitFrames(fr("102", "1e308", "1000", oneCore)).frames[0]), a, 4));
  expect(b.top[0]?.cpu).toBe(100);
  const four = "cpu0 0 0 0 0 0 0 0 0\ncpu1 0 0 0 0 0 0 0 0\ncpu2 0 0 0 0 0 0 0 0\ncpu3 0 0 0 0 0 0 0 0\n";
  const c1 = defined(parseSample(defined(splitFrames(fr("100", "0", "1000", four)).frames[0]), null, 4));
  const c2 = defined(parseSample(defined(splitFrames(fr("102", "400", "1000", four)).frames[0]), c1, 4));
  expect(c2.top[0]?.cpu).toBe(200);
  for (const start of ["-500", "100.5", "1e21"]) {
    const s1 = defined(parseSample(defined(splitFrames(fr("100", "0", start, oneCore)).frames[0]), null, 4));
    const s2 = defined(parseSample(defined(splitFrames(fr("102", "100", start, oneCore)).frames[0]), s1, 4));
    expect(s2.top, start).toEqual([]);
  }
});

test("GPU utilization is the highest valid reading of the sample", () => {
  const frames = splitFrames(first.replace("@@end", "@@gpu\n 12 \n[N/A]\n48\n101\n-1\n0x60\n@@end")).frames;
  const measured = defined(parseSample(defined(frames[0]), null, 4));
  expect(toMetrics(measured, null).gpuPct).toBe(48);
  const next = (values: string) => defined(parseSample(defined(splitFrames(first.replace("@@end", `${values}@@end`)).frames[0]), measured, 4));
  expect(toMetrics(next("@@gpu\n0\n"), measured).gpuPct).toBe(0);
  expect(toMetrics(next(""), measured).gpuPct).toBeNull();
  expect(toMetrics(next("@@gpu\n[N/A]\n"), measured).gpuPct).toBeNull();
});

test("GPU memory sums valid devices and temperature uses the hottest reading", () => {
  const [frame] = splitFrames(first.replace("@@end", "@@gpu\n9, 100, 200, 57\n40, 200, 600, 79\n[N/A], 900, 400, 999\n@@end")).frames;
  const sample = defined(parseSample(defined(frame), null, 4));
  expect(toMetrics(sample, null)).toMatchObject({
    gpuPct: 40, gpuMemoryUsedMiB: 300, gpuMemoryTotalMiB: 800, gpuTemperatureC: 79,
  });
});

test("DRM sysfs and NVIDIA readings combine with matching units and preserve missing data", () => {
  const gpu = (rows: string) => defined(parseSample(defined(splitFrames(first.replace("@@end", `@@gpu\n${rows}\n@@end`)).frames[0]), null, null));
  expect(gpu("sysfs,42,1572864,4194304,56500\n12,1,2,50")).toMatchObject({
    gpuPct: 42, gpuMemoryUsedMiB: 2.5, gpuMemoryTotalMiB: 6, gpuTemperatureC: 56.5,
  });
  expect(gpu("sysfs,,12,,")).toMatchObject({
    gpuPct: null, gpuMemoryUsedMiB: null, gpuMemoryTotalMiB: null, gpuTemperatureC: null,
  });
});

test("credential-shaped comm and info text is redacted at parse", () => {
  // A process chooses its own name, and the page shows it.
  const base = frame({ uptime: "100.00", cpu: "1000", cpu0: "1000", rx: 0, tx: 0, vdaRead: 0, vdaWritten: 0, ctxt: 1000, utime: 100 });
  const sample = frame({ uptime: "102.00", cpu: "2500", cpu0: "2500", rx: 0, tx: 0, vdaRead: 0, vdaWritten: 0, ctxt: 1000, utime: 250 }).replace("gauntlet", "Bearer COMMSECRETVALUE1 x");
  const [fa, fb] = splitFrames(base + sample).frames.map((x, i, arr) => parseSample(x, i ? parseSample(defined(arr[i - 1]), null, 4) : null, 4));
  const m = fa && fb ? toMetrics(defined(fb), defined(fa)) : null;
  expect(JSON.stringify(m)).not.toContain("COMMSECRETVALUE1");
  expect(m?.top[0]?.comm).toBe("Bearer [redacted] x");
  const [f] = splitFrames('@@info\n@@ostype\nLinux\n@@hostname\nBearer INFOSECRETVALUE1\n@@end\n').frames;
  expect(parseInfo(defined(f))?.hostname).toBe("Bearer [redacted]");
});

test("traffic of a container counts once in the network total", () => {
  // A container downloads 20 MB: the same bytes enter by eth0 and leave through the bridge and the container's interface.
  const row = (name: string, rx: number, tx: number) => `${name}: ${rx} 0 0 0 0 0 0 0 ${tx} 0 0 0 0 0 0 0`;
  const at = (up: number, rows: string[], prev: Parameters<typeof parseSample>[1]) => defined(parseSample(new Map([["uptime", [`${up} 1`]], ["loadavg", ["0 0 0 1/2 3"]], ["netdev", rows]]), prev, 4));
  const a = at(10, [row("eth0", 0, 0), row("docker0", 0, 0), row("veth7bb7984", 0, 0)], null);
  const b = at(20, [row("eth0", 20e6, 1000), row("docker0", 1000, 20e6), row("veth7bb7984", 1000, 20e6), row("vethnew", 0, 0)], a);
  const m = toMetrics(b, a);
  expect([m.netRxBps, m.netTxBps]).toEqual([2e6, 100]);
  expect(m.ifaces.map((i) => i.name)).toEqual(["eth0", "docker0", "veth7bb7984", "vethnew"]); // each still has its row
  // A VLAN carries its card's bytes under either usual name, and so does the end libvirt gives a VM directly on the card.
  const names = ["eno1", "eno1.10", "vlan10", "macvtap0"];
  const v = at(10, names.map((n) => row(n, 0, 0)), null);
  expect(toMetrics(at(20, names.map((n) => row(n, 20e6, 1000)), v), v).netRxBps).toBe(2e6);
  // Without any other interface these are all there is.
  const c = at(10, [row("tun0", 0, 0)], null);
  expect(toMetrics(at(20, [row("tun0", 5000, 0)], c), c).netRxBps).toBe(500);
});

test("an NVMe drive with multipath counts once", () => {
  // The kernel lists the path device (nvme0c0n1) beside the drive (nvme0n1). Linux 6.8 counts
  // each request on both; before, the drive stayed at zero and only the path counted.
  const row = (name: string, read: number, written: number, busy: number) => ` 259 0 ${name} 10 0 ${read} 5 10 0 ${written} 5 0 ${busy} 9 0 0 0 0 0 0\n`;
  const at = (up: number, disks: string, prev: Sample | null = null) => defined(parseSample(defined(splitFrames(`@@uptime\n${up} 1\n@@loadavg\n0 0 0 1/1 1\n@@diskstats\n${disks}@@end\n`).frames[0]), prev, 4));
  const rates = (before: string, after: string) => {
    const a = at(100, before);
    const m = toMetrics(at(101, after, a), a);
    return [m.diskReadBps, m.diskWriteBps, m.diskBusyPct];
  };
  const path = [row("nvme0c0n1", 2000, 4000, 100), row("nvme0c0n1", 4000, 8000, 600)] as const;
  const want = [2000 * 512, 4000 * 512, 50];
  expect(rates(path[0] + row("nvme0n1", 2000, 4000, 100), path[1] + row("nvme0n1", 4000, 8000, 600))).toEqual(want);
  expect(rates(path[0] + row("nvme0n1", 0, 0, 0), path[1] + row("nvme0n1", 0, 0, 0))).toEqual(want);
});

test("flat process table overwrites duplicate pids in place, keeps top 8 in tie order, and redacts surviving comms", () => {
  const mk = (up: number, rows: string[], prev: Sample | null = null) =>
    defined(parseSample(new Map([["uptime", [`${up}.00 1`]], ["loadavg", ["0 0 0 1/2 3"]], ["pids", rows]]), prev, 4));
  const prevRows = [
    "10 0 0 100 1 first",
    ...Array.from({ length: 12 }, (_, i) => `${20 + i} 0 0 100 1 worker-${i}`),
    "10 0 0 100 1 token=super-secret-value",
  ];
  const curRows = [
    "10 50 0 100 1 first",
    ...Array.from({ length: 12 }, (_, i) => `${20 + i} ${i < 9 ? 50 : 10} 0 100 1 worker-${i}`),
    "10 100 0 100 1 token=super-secret-value",
  ];
  const a = mk(100, prevRows);
  expect(a.procs?.count).toBe(13);
  const b = mk(102, curRows, a);
  expect(b.procs?.count).toBe(13);
  expect(b.top).toHaveLength(8);
  expect(b.top.map((r) => r.pid)).toEqual([10, 20, 21, 22, 23, 24, 25, 26]);
  expect(b.top[0]).toMatchObject({ pid: 10, cpu: 50, comm: "token=[redacted]" });
});

/**
 * Kernel telemetry read over one long-lived `sortie ssh ID SCRIPT` per machine (a new SSH
 * connection costs ~4s on a Grok VM, so polling with one call per sample is not viable).
 * The script prints sections headed `@@name`; each sample ends with `@@end`.
 */

/** Rows of `ps` kept per sample. */
const TOP_PROCESSES = 8;
const SECTOR_BYTES = 512; // /proc/diskstats always counts 512-byte sectors
/** df types that are not storage the workload fills. */
const PSEUDO_FS = new Set(["tmpfs", "devtmpfs", "squashfs", "proc", "sysfs", "overlay", "efivarfs", "ramfs"]);
/** Whole disks only: partitions would double-count their parent's I/O. */
const PARTITION = /^((sd|vd|xvd|hd)[a-z]+\d+|nvme\d+n\d+p\d+|mmcblk\d+p\d+)$/;
/** Not disks, or stacked on disks already counted (device mapper, md RAID). */
const VIRTUAL_DISK = /^(loop|ram|zram|dm-|md|sr)\d*/;

/** Remote loop; runs in the machine user's login shell (bash or zsh), so it stays POSIX. */
export function collectorScript(intervalS: number): string {
  if (!Number.isInteger(intervalS) || intervalS < 1) throw new Error("interval must be a positive integer");
  return [
    "echo @@info; uname -srm; hostname; nproc; grep -m1 'model name' /proc/cpuinfo; grep -m1 '^PRETTY_NAME=' /etc/os-release; echo @@end;",
    "while :; do",
    "echo @@uptime; cat /proc/uptime;",
    "echo @@loadavg; cat /proc/loadavg;",
    "echo @@stat; cat /proc/stat;",
    "echo @@meminfo; cat /proc/meminfo;",
    "echo @@netdev; cat /proc/net/dev;",
    "echo @@diskstats; cat /proc/diskstats;",
    "echo @@sockstat; cat /proc/net/sockstat 2>/dev/null;",
    "for p in cpu memory io; do echo @@psi_$p; cat /proc/pressure/$p 2>/dev/null; done;",
    "echo @@df; df -kPT 2>/dev/null;",
    `echo @@ps; ps -eo pid,pcpu,pmem,etimes,comm --sort=-pcpu 2>/dev/null | head -n ${TOP_PROCESSES + 1};`,
    `echo @@end; sleep ${intervalS}; done`,
  ].join(" ");
}

export type Sections = Map<string, string[]>;

/** Splits collector output into frames; returns complete frames and the unconsumed tail. */
export function splitFrames(buf: string): { frames: Sections[]; rest: string } {
  const frames: Sections[] = [];
  let start = 0;
  for (;;) {
    const end = buf.indexOf("@@end\n", start);
    if (end < 0) break;
    const sections: Sections = new Map();
    let cur: string[] | undefined;
    for (const line of buf.slice(start, end).split("\n")) {
      if (line.startsWith("@@")) {
        cur = [];
        sections.set(line.slice(2).trim(), cur);
      } else if (cur && line !== "") {
        cur.push(line);
      }
    }
    frames.push(sections);
    start = end + "@@end\n".length;
  }
  return { frames, rest: buf.slice(start) };
}

export type Info = { kernel: string; hostname: string; cpus: number; cpuModel: string | null; os: string | null };

export function parseInfo(s: Sections): Info | null {
  const l = s.get("info");
  if (!l || l.length < 3) return null;
  const model = l.find((x) => x.startsWith("model name"));
  const os = l.find((x) => x.startsWith("PRETTY_NAME="));
  return {
    kernel: l[0] ?? "",
    hostname: l[1] ?? "",
    cpus: Number(l[2]) || 0,
    cpuModel: model ? model.replace(/^model name\s*:\s*/, "") : null,
    os: os ? os.slice("PRETTY_NAME=".length).replace(/^"|"$/g, "") : null,
  };
}

type CpuTimes = { busy: number; total: number; iowait: number; steal: number };

/** Raw counters from one frame; rates need two. */
export type Sample = {
  uptime: number;
  load: [number, number, number];
  procsRunning: number;
  procsTotal: number;
  cpu: CpuTimes | null;
  cores: CpuTimes[];
  ctxt: number;
  mem: Record<string, number>;
  net: Map<string, { rx: number; tx: number }>;
  disk: Map<string, { read: number; written: number }>;
  tcpInUse: number | null;
  psi: Record<string, number | null>;
  fs: { mount: string; type: string; sizeKiB: number; usedKiB: number }[];
  top: { pid: number; cpu: number; mem: number; elapsedS: number; comm: string }[];
};

function cpuTimes(fields: string[]): CpuTimes {
  // user nice system idle iowait irq softirq steal (guest time is already inside user/nice)
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = fields.map(Number);
  const total = user + nice + system + idle + iowait + irq + softirq + steal;
  return { busy: total - idle - iowait, total, iowait, steal };
}

function psiAvg10(lines: string[] | undefined, kind: "some" | "full"): number | null {
  const line = lines?.find((l) => l.startsWith(kind + " "));
  const m = line?.match(/avg10=([\d.]+)/);
  return m ? Number(m[1]) : null;
}

export function parseSample(s: Sections): Sample | null {
  const up = s.get("uptime")?.[0];
  const load = s.get("loadavg")?.[0]?.split(/\s+/);
  if (!up || !load || load.length < 4) return null;
  const [running = "0", total = "0"] = (load[3] ?? "0/0").split("/");
  const sample: Sample = {
    uptime: Number(up.split(/\s+/)[0]),
    load: [Number(load[0]), Number(load[1]), Number(load[2])],
    procsRunning: Number(running),
    procsTotal: Number(total),
    cpu: null,
    cores: [],
    ctxt: 0,
    mem: {},
    net: new Map(),
    disk: new Map(),
    tcpInUse: null,
    psi: {
      cpu: psiAvg10(s.get("psi_cpu"), "some"),
      memory: psiAvg10(s.get("psi_memory"), "some"),
      io: psiAvg10(s.get("psi_io"), "some"),
    },
    fs: [],
    top: [],
  };
  for (const line of s.get("stat") ?? []) {
    const f = line.split(/\s+/);
    if (f[0] === "cpu") sample.cpu = cpuTimes(f.slice(1));
    else if (/^cpu\d+$/.test(f[0] ?? "")) sample.cores.push(cpuTimes(f.slice(1)));
    else if (f[0] === "ctxt") sample.ctxt = Number(f[1]);
  }
  for (const line of s.get("meminfo") ?? []) {
    const m = line.match(/^(\w+(?:\(\w+\))?):\s+(\d+)/);
    if (m?.[1] && m[2]) sample.mem[m[1]] = Number(m[2]);
  }
  for (const line of s.get("netdev") ?? []) {
    const m = line.match(/^\s*([^:\s]+):\s*(.*)$/);
    if (!m?.[1] || !m[2] || m[1] === "lo") continue;
    const f = m[2].trim().split(/\s+/).map(Number);
    sample.net.set(m[1], { rx: f[0] ?? 0, tx: f[8] ?? 0 });
  }
  for (const line of s.get("diskstats") ?? []) {
    const f = line.trim().split(/\s+/);
    const name = f[2] ?? "";
    if (!name || VIRTUAL_DISK.test(name) || PARTITION.test(name)) continue;
    sample.disk.set(name, { read: Number(f[5]) * SECTOR_BYTES, written: Number(f[9]) * SECTOR_BYTES });
  }
  const tcp = s.get("sockstat")?.find((l) => l.startsWith("TCP:"))?.match(/inuse (\d+)/);
  if (tcp) sample.tcpInUse = Number(tcp[1]);
  const seen = new Set<string>();
  for (const line of (s.get("df") ?? []).slice(1)) {
    const f = line.trim().split(/\s+/);
    const [dev = "", type = "", size = "", used = "", , , mount = ""] = f;
    if (PSEUDO_FS.has(type) || seen.has(dev)) continue;
    seen.add(dev);
    sample.fs.push({ mount, type, sizeKiB: Number(size), usedKiB: Number(used) });
  }
  for (const line of (s.get("ps") ?? []).slice(1)) {
    const f = line.trim().split(/\s+/);
    const [pid = "", cpu = "", mem = "", el = "", ...comm] = f;
    sample.top.push({ pid: Number(pid), cpu: Number(cpu), mem: Number(mem), elapsedS: Number(el), comm: comm.join(" ") });
  }
  return sample;
}

/** One telemetry point sent to the browser. Rates are null on the first sample. */
export type Metrics = {
  uptimeS: number;
  load: [number, number, number];
  procsRunning: number;
  procsTotal: number;
  cpuPct: number | null;
  iowaitPct: number | null;
  stealPct: number | null;
  corePct: (number | null)[];
  ctxtPerS: number | null;
  memTotalKiB: number | null;
  memUsedKiB: number | null;
  memCachedKiB: number | null;
  swapUsedKiB: number | null;
  netRxBps: number | null;
  netTxBps: number | null;
  ifaces: { name: string; rxBps: number | null; txBps: number | null }[];
  diskReadBps: number | null;
  diskWriteBps: number | null;
  tcpInUse: number | null;
  psi: Record<string, number | null>;
  fs: Sample["fs"];
  top: Sample["top"];
};

function pct(part: number, whole: number): number | null {
  return whole > 0 ? (100 * part) / whole : null;
}

function rate(cur: number, prev: number | undefined, dt: number): number | null {
  // A counter that fell (interface reset, wrap) has no honest rate for this window.
  return prev === undefined || dt <= 0 || cur < prev ? null : (cur - prev) / dt;
}

function sum(values: (number | null)[]): number | null {
  return values.some((v) => v === null) ? null : values.reduce<number>((a, v) => a + (v ?? 0), 0);
}

export function toMetrics(cur: Sample, prev: Sample | null): Metrics {
  const dt = prev ? cur.uptime - prev.uptime : 0;
  const cpuDelta = (a: CpuTimes | null | undefined, b: CpuTimes | null | undefined) =>
    a && b && a.total > b.total ? { busy: a.busy - b.busy, total: a.total - b.total, iowait: a.iowait - b.iowait, steal: a.steal - b.steal } : null;
  const d = cpuDelta(cur.cpu, prev?.cpu);
  const ifaces = [...cur.net].map(([name, v]) => ({
    name,
    rxBps: rate(v.rx, prev?.net.get(name)?.rx, dt),
    txBps: rate(v.tx, prev?.net.get(name)?.tx, dt),
  }));
  const disks = [...cur.disk].map(([name, v]) => ({
    r: rate(v.read, prev?.disk.get(name)?.read, dt),
    w: rate(v.written, prev?.disk.get(name)?.written, dt),
  }));
  const m = cur.mem;
  const total = m.MemTotal ?? null;
  const avail = m.MemAvailable ?? null;
  return {
    uptimeS: cur.uptime,
    load: cur.load,
    procsRunning: cur.procsRunning,
    procsTotal: cur.procsTotal,
    cpuPct: d ? pct(d.busy, d.total) : null,
    iowaitPct: d ? pct(d.iowait, d.total) : null,
    stealPct: d ? pct(d.steal, d.total) : null,
    corePct: cur.cores.map((c, i) => {
      const cd = cpuDelta(c, prev?.cores[i]);
      return cd ? pct(cd.busy, cd.total) : null;
    }),
    ctxtPerS: prev ? rate(cur.ctxt, prev.ctxt, dt) : null,
    memTotalKiB: total,
    memUsedKiB: total !== null && avail !== null ? total - avail : null,
    memCachedKiB: m.Cached ?? null,
    swapUsedKiB: m.SwapTotal !== undefined && m.SwapFree !== undefined ? m.SwapTotal - m.SwapFree : null,
    netRxBps: prev ? sum(ifaces.map((i) => i.rxBps)) : null,
    netTxBps: prev ? sum(ifaces.map((i) => i.txBps)) : null,
    ifaces,
    diskReadBps: prev ? sum(disks.map((x) => x.r)) : null,
    diskWriteBps: prev ? sum(disks.map((x) => x.w)) : null,
    tcpInUse: cur.tcpInUse,
    psi: cur.psi,
    fs: cur.fs,
    top: cur.top,
  };
}

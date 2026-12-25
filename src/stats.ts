import { defined } from "../defined.ts";
import { pctOf } from "../pct.ts";
/**
 * Stream kernel telemetry over one persistent `sortie ssh ID SCRIPT` per machine.
 * A new Grok VM connection costs ~4 s, ruling out per-sample SSH. Each sample
 * contains `@@name` sections and ends with `@@end`.
 */
import type { Sections } from "./frames.ts";
import { PID_MAX } from "./pid.ts";
import { redact } from "./redact.ts";
import { replaceLoneSurrogates } from "./text.ts";

/** Highest per-core index kept; a line past it is dropped as malformed. `cores[]` is sized by
 * index: a remote `cpu100000000` line would make a sparse array that `toMetrics` and the JSON
 * encoder walk hole by hole. */
const MAX_CORE_INDEX = 1024;
/** Processes kept per sample, busiest first. */
const TOP_PROCESSES = 8;
/** `df` and the /proc/<pid>/stat walk run on the first two samples (process CPU needs two readings), then every Nth. */
const SLOW_EVERY = 5;
/** Read each sample, in section order; the PSI files come last because a kernel with PSI off fails the read. */
const PROC_FILES = ["uptime", "loadavg", "stat", "meminfo", "vmstat", "net/dev", "diskstats", "net/sockstat", "net/sockstat6", "net/snmp", "pressure/cpu", "pressure/memory", "pressure/io"].map((f) => `/proc/${f}`);
/** Names each file's section (`net/dev` is `netdev`, `pressure/cpu` is `psi_cpu`) and keeps only the lines parsed below. */
const PROC_HEADER = 'sub("^/proc/(net/)?","",s);sub("^pressure/","psi_",s);sub("^dev$","netdev",s);';
const PROC_BODY = [
  'if(s=="stat"&&!/^(cpu|ctxt )/)continue;',
  'if(s=="meminfo"&&!/^(MemTotal|MemAvailable|Cached|SwapTotal|SwapFree):/)continue;',
  'if(s=="vmstat"&&!/^oom_kill /)continue;',
  'if(s=="snmp"&&!/^Tcp:/)continue;',
].join("");
const MS_PER_S = 1000;
/** Clock ticks per second in /proc/<pid>/stat: fixed at 100 by the kernel ABI on every architecture. */
const USER_HZ = 100;
/** Read once per connection, in place of uname, hostname, nproc and grep. `arch` exists from Linux 6.1. */
const INFO_FILES = ["/proc/sys/kernel/ostype", "/proc/sys/kernel/osrelease", "/proc/sys/kernel/arch", "/proc/sys/kernel/hostname", "/proc/cpuinfo", "/etc/os-release", "/proc/self/smaps"];
/** Sections named by file name; keeps the per-CPU lines that `parseInfo` counts, the first `model name` and `KernelPageSize`, and `PRETTY_NAME`. */
const INFO_HEADER = 'sub(".*/","",s);m=0;';
const INFO_BODY = [
  'if(s=="cpuinfo"&&!/^processor/&&!/^CPU implementer/&&!(/^model name/&&!m++))continue;',
  'if(s=="os-release"&&!/^PRETTY_NAME=/)continue;',
  'if(s=="smaps"){if(/^KernelPageSize/){print;break}continue}',
].join("");
/** /proc/<pid>/stat to `pid utime stime starttime rss comm`; comm sits in parentheses and may itself hold spaces and parentheses. */
const PID_FILTER = '{p=$0; sub(/^.*\\) /,"",p); split(p,f," "); c=$0; sub(/^[0-9]+ \\(/,"",c); sub(/\\) [^)]*$/,"",c); print $1, f[12], f[13], f[20], f[22], c}';
const SECTOR_BYTES = 512; // /proc/diskstats always counts 512-byte sectors
/** `df` types that are not storage the workload fills. */
const PSEUDO_FS = new Set(["tmpfs", "devtmpfs", "squashfs", "fuse.squashfuse", "fuse.snapfuse", "iso9660", "proc", "sysfs", "overlay", "efivarfs", "ramfs", "composefs", "autofs"]);
/** Files of the host that a container engine mounts into each container, from a disk that is not the container's. */
const CONTAINER_FILES = new Set(["/etc/hosts", "/etc/hostname", "/etc/resolv.conf", "/dev/termination-log"]);
/** Where a running AppImage mounts itself: read-only, always full, its FUSE type named after its file. */
const APPIMAGE_MOUNT = /\/\.mount_[^/]+$/;
/** Whole disks only: partitions would double-count their parent's I/O. */
const PARTITION = /^((sd|vd|xvd|hd)[a-z]+\d+|(nvme\d+n|mmcblk|nbd|rbd|pmem)\d+p\d+)$/;
/** Not disks, or stacked on disks already counted (device mapper, md RAID, ZFS volumes, bcache). */
const VIRTUAL_DISK = /^(loop|ram|zram|dm-|md|sr|zd|bcache)\d*/;
/** One path (`nvme0c0n1`) to a multipath NVMe drive (`nvme0n1`): the kernel lists both. */
const NVME_PATH = /^(nvme\d+)c\d+(n\d+)$/;
/** Bridges, container and VM ends, tunnels, bonds and VLANs (`eno1.10` or `vlan10`): another interface carries their outside traffic too. */
const STACKED_IFACE = /^(veth|docker|podman|br|virbr|lxdbr|incusbr|vmbr|fwbr|fwln|fwpr|vnet|lxc|cni|cali|cilium|flannel|vxlan|kube-|nomad|tailscale|tun|tap|wg|zt|dummy|bond|team|vlan|macv)|\.\d+$/;

/**
 * Telemetry stream modes: `full` runs the continuous detailed loop; `summary` emits
 * two brief frames (plus `df` and GPU on the second), then the detailed loop;
 * `watch` repeats the two brief frames for each `next` line on stdin, so a
 * recurring profile scan keeps one idle SSH connection between scans.
 */
export type StatsMode = "full" | "summary" | "watch";

/**
 * Remote loop; `sortie ssh` runs it in the machine user's login shell, so it stays POSIX.
 */
export function collectorScript(intervalS: number, mode: StatsMode = "full"): string {
  // Spliced into `sleep N`. Past the safe range the number is no longer the one the caller wrote.
  if (!Number.isSafeInteger(intervalS) || intervalS < 1) throw new Error("interval must be a positive integer");
  // One awk over all readable files, so each gets its section header, also an empty one.
  // Files open via `getline < fn` inside BEGIN, never `< "$f"` (bash opens a redirected
  // `/proc/self/smaps` before awk runs, leaving it empty) and `exit` ends BEGIN before
  // awk ever reads argv or ssh stdin (which would eat watch-mode `next` lines or block).
  // `rc < 0` skips files that vanished or turned unreadable; `rc == 0` keeps empty headers.
  const perFile = (header: string, body: string) =>
    `awk 'BEGIN{for(i=1;i<ARGC;i++){fn=ARGV[i];rc=(getline<fn);if(rc<0){close(fn);continue}s=fn;${header}print "@@" s;if(rc>0){do{${body}print}while((getline<fn)>0)}close(fn)}exit}' "$@" 2>/dev/null;`;
  const sample = perFile(PROC_HEADER, PROC_BODY);
  // `df` stays a program: filesystem usage comes from statfs(2), which no /proc file reports.
  // `-T` (print the type) is not in every df, so `-kP` and then `-k` follow, without a type
  // column. A leg counts only when its output holds a data row, whatever its exit status: a df
  // that fails on one mount can exit 0 with only its header, or print part of the table and
  // then fail. `||` alone would take the first as an empty list of filesystems, and print the
  // next table under the second. If no leg has a row, the last output stands.
  // `LC_ALL=C`: the parser needs a bare `6%` token and plain decimals, and an fr_FR `df`
  // prints `6 %`.
  // `df` waits for a mount whose server or FUSE process is gone, and all telemetry with it: after
  // two seconds the local disks are read alone, and if one of those hangs, or this `df` has no
  // `-l`, the root. No signal ends a `df` that waits for a FUSE process which took its question,
  // and `timeout` waits for `df`: so `df` runs in the background, and the time limit is on the
  // `cat` that reads it. While one is left waiting, the disks behind it are not asked again.
  const df = (path: "" | "/") => `echo @@df; _dfs ${path}; printf '%s\\n' "$_df";`;
  // Five seconds: without persistence mode the driver loads anew for each call. Plain `timeout`,
  // no `-s KILL`: some BusyBox builds reject the flag, which silently dropped the nvidia
  // reading. An nvidia-smi that ignores TERM stops the samples, and the stall watchdog
  // (`collector.ts`) then ends the stream. Skip when every known NVIDIA PCI device is suspended.
  const nvidia = 'if [ "$gpu" -eq 1 ]; then _run_nv=1; if [ -n "$_nv" ]; then _run_nv=0; for _d in $(printf "%s" "$_nv"); do if read -r _st < "$_d/power/runtime_status" 2>/dev/null && [ "$_st" = suspended ]; then continue; fi; _run_nv=1; break; done; fi; if [ "$_run_nv" -eq 1 ] && gpu_sample=$(timeout 5 nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>/dev/null); then printf "%s\\n" "$gpu_sample"; fi; fi;';
  // Shell builtins only. Skip suspended devices so a poll cannot wake an idle GPU.
  const gpu = [
    'echo @@gpu;', nvidia,
    'if [ "$_has_drm" -eq 1 ]; then for card in /sys/class/drm/*; do',
    'case "$card" in *-*) continue;; */card[0-9]*) ;; *) continue;; esac;',
    'dev=$card/device; [ -r "$dev/gpu_busy_percent" ] || continue;',
    // `|| [ -n "$v" ]` keeps a sysfs value without a trailing newline: POSIX `read`
    // assigns it and then returns nonzero at EOF, so a plain `|| v=` would erase it.
    'if read -r state < "$dev/power/runtime_status" && [ "$state" = suspended ]; then continue; fi;',
    'read -r busy < "$dev/gpu_busy_percent" || [ -n "$busy" ] || busy=;',
    'read -r used < "$dev/mem_info_vram_used" || [ -n "$used" ] || used=;',
    'read -r total < "$dev/mem_info_vram_total" || [ -n "$total" ] || total=;',
    'temp=; if [ -d "$dev/hwmon" ]; then for hw in "$dev"/hwmon/*; do read -r temp < "$hw/temp1_input" && break; [ -n "$temp" ] && break; done; fi;',
    'printf "sysfs,%s,%s,%s,%s\\n" "$busy" "$used" "$total" "$temp";',
    'done 2>/dev/null; fi;',
  ].join(" ");
  const tick = `echo @@end; sleep ${intervalS};`;
  const inputs = (files: string[]) => `set --; for f in ${files.join(" ")}; do [ -r $f ] && set -- "$@" $f; done;`;
  // Snapshots need only aggregate rates, memory with its pressure, and capacity. Defer host inventory until detail.
  const brief = perFile('sub("^/proc/(net/)?","",s);sub("^dev$","netdev",s);sub("^pressure/","psi_",s);', 'if(s=="stat"&&$1!="cpu")continue;if(s=="meminfo"&&!/^Mem(Total|Available):/)continue;');
  return [
    `read_gpu() { ${gpu} };`,
    // Run once to test it: the `timeout` of a BusyBox before 1.30 takes its seconds as `-t 2`.
    '_to=0; if timeout 1 true >/dev/null 2>&1; then _to=1; fi;',
    "_nl=$(printf '\\nx'); _nl=${_nl%x};",
    // One reading into `_df`, with `_late=1` when it hung; the first line is the pid of `df`. It stays a child, which its shell reaps, unless it hangs.
    `_dfr() { _late=0; if [ "$_to" -eq 0 ]; then _df=$(LC_ALL=C df "$@" 2>/dev/null); return; fi; _df=$(sh -c 'sh -c "echo \\$\\$; export LC_ALL=C; exec timeout 3 df \\"\\$@\\"" df "$@" | { timeout 2 cat || kill -PIPE $$; }' df "$@" 2>/dev/null) || _late=1; _pid=\${_df%%"$_nl"*}; case "$_df" in *"$_nl"*) _df=\${_df#*"$_nl"};; *) _df=;; esac; };`,
    '_rows() { case "$_df" in *"$_nl"*) ;; *) return 1;; esac; };',
    "_stuck=; _local=1;",
    // A container whose PID 1 reaps nothing keeps an ended df as a zombie, which `kill -0` still finds.
    `_dfs() { if [ -z "$_stuck" ] || ! kill -0 "$_stuck" 2>/dev/null || grep -qs '^State:[[:space:]]*Z' "/proc/$_stuck/status"; then _stuck=; _local=1; for _a in -kPT -kP -k; do _dfr "$_a" "$@"; [ "$_late" -eq 0 ] || break; _rows && break; done; [ "$_late" -eq 1 ] || return 0; _stuck=$_pid; fi;`,
    `for _a in -kPTl -kPl; do [ "$_local" -eq 1 ] || break; _dfr "$_a" "$@"; if [ "$_late" -eq 1 ]; then _stuck=$_pid; _local=0; elif _rows; then return 0; fi; done; _dfr -kP /; };`,
    '_has_drm=0; if [ -d /sys/class/drm ]; then for card in /sys/class/drm/*; do case "$card" in *-*) continue;; */card[0-9]*) [ -r "$card/device/gpu_busy_percent" ] && _has_drm=1 && break;; esac; done 2>/dev/null; fi;',
    '_nv=; gpu=0; if [ "$_to" -eq 1 ] && command -v nvidia-smi >/dev/null 2>&1; then gpu=1; for _d in /sys/bus/pci/devices/*; do [ -r "$_d/vendor" ] || continue; read -r _v < "$_d/vendor" || [ -n "$_v" ] || continue; [ "$_v" = 0x10de ] && _nv="$_nv $_d"; done 2>/dev/null; fi;',
    ...(mode === "summary" || mode === "watch" ? [
      inputs(["/proc/uptime", "/proc/loadavg", "/proc/stat", "/proc/meminfo", "/proc/net/dev", "/proc/diskstats", "/proc/pressure/memory"]),
      `brief() { ${brief} };`,
      ...(mode === "watch" ? ["while :; do"] : []),
      'brief "$@";', tick, 'brief "$@";', df("/"), "read_gpu;",
      mode === "watch"
        ? 'echo @@ready; echo @@end; read -r mode || exit 0; [ "$mode" = next ] || break; done;'
        : tick,
    ] : []),
    `echo @@info; ${inputs(INFO_FILES)} ${perFile(INFO_HEADER, INFO_BODY)} echo @@end;`,
    inputs(PROC_FILES),
    "n=0; while :; do",
    sample,
    `if [ $n -lt 2 ] || [ $((n % ${SLOW_EVERY})) -eq 0 ]; then`,
    df(""),
    // cat, not awk, opens the stat files: a process that exited after the glob must not end the read.
    `echo @@pids; cat /proc/[0-9]*/stat 2>/dev/null | LC_ALL=C awk '${PID_FILTER}'; fi;`,
    "read_gpu;",
    "n=$((n + 1));", tick, "done",
  ].join(" ");
}

export type Info = { kernel: string; hostname: string; cpus: number; cpuModel: string | null; os: string | null; pageKiB: number | null };

function isAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
}

/** Clean, NFC-fold, and redact remote text for display/storage. */
const cleanText = (s: string): string => redact(isAscii(s) ? s : replaceLoneSurrogates(s).normalize("NFC"));

/**
 * The `info` section of one sample frame (`@@name` sections from `splitFrames`): kernel,
 * hostname, CPU count and model, OS, page size. Returns `null` when the frame carries no
 * `info` section, so a partial first frame never renders as host data.
 */
export function parseInfo(s: Sections): Info | null {
  if (!s.has("info")) return null;
  const one = (name: string) => s.get(name)?.[0] ?? "";
  const cpuinfo = s.get("cpuinfo") ?? [];
  // cpus counts the `processor` lines, or the `CPU implementer` blocks of an ARM64
  // cpuinfo that has no `processor` lines.
  let model: string | undefined;
  let cpus = 0;
  let armCpus = 0;
  for (const x of cpuinfo) {
    if (model === undefined && x.startsWith("model name")) model = x;
    if (x.startsWith("processor")) cpus++;
    if (x.startsWith("CPU implementer")) armCpus++;
  }
  if (cpus === 0) cpus = armCpus;
  const os = s.get("os-release")?.[0];
  // Anchored: a loose search would read `4.5 kB` as 5 and `0x10 kB` as 10. An unsafe
  // magnitude is missing too, or it would put every memory share in `top` at 100%.
  const page = s.get("smaps")?.[0]?.match(/^KernelPageSize:\s+(\d+) kB$/);
  const pageKiB = page?.[1] ? numField(page[1], NaN) : NaN;
  return {
    // Remote text: no lone surrogate may reach the wire.
    kernel: cleanText([one("ostype"), one("osrelease"), one("arch")].filter(Boolean).join(" ")),
    hostname: cleanText(one("hostname")),
    cpus,
    cpuModel: model ? cleanText(model.replace(/^model name\s*:\s*/, "")) : null,
    os: os ? cleanText(os.slice("PRETTY_NAME=".length).replace(/^"|"$/g, "")) : null,
    pageKiB: Number.isSafeInteger(pageKiB) ? pageKiB || null : null,
  };
}

type CpuTimes = { busy: number; total: number; iowait: number; steal: number };

export type Sample = {
  uptime: number;
  load: [number, number, number];
  procsRunning: number | null;
  procsTotal: number | null;
  cpu: CpuTimes | null;
  gpuPct: number | null;
  gpuMemoryUsedMiB: number | null;
  gpuMemoryTotalMiB: number | null;
  gpuTemperatureC: number | null;
  /** Indexed by core number; a malformed core line holds its slot as null so later cores keep their index. */
  cores: (CpuTimes | null)[];
  /** Null when the ctxt read was malformed (negative, fractional or non-numeric): the rate is missing, never fabricated from 0. */
  ctxt: number | null;
  mem: Record<string, number>;
  oomKills: number | null;
  /** `bad` is errors plus drops, both directions. */
  net: Map<string, { rx: number; tx: number; bad: number }>;
  disk: Map<string, { read: number; written: number; busyMs: number }>;
  tcpInUse: number | null;
  /** TCP segments sent again since boot (`RetransSegs`). */
  tcpRetrans: number | null;
  psi: Record<string, number | null>;
  /** `sizeKiB` is used plus available, the whole that df's percentage is of: root's reserve and space btrfs cannot allocate are not in it. */
  fs: { mount: string; type: string; sizeKiB: number; usedKiB: number }[];
  /** The last /proc/<pid>/stat walk and the uptime it was read at. */
  procs: ProcsTable | null;
  /** `cpu` is the share of one core over the window between two walks; `mem` is null without a page size. `started` is the pid's /proc starttime in ticks: the kill guard's identity for this pid, since a recycled pid is a different process. */
  top: { pid: number; started: number; cpu: number; mem: number | null; elapsedS: number; comm: string }[];
};
/** Flat parallel arrays for one `/proc/<pid>/stat` walk, avoiding per-process objects and eager `comm` slicing. */
export type ProcsTable = {
  at: number;
  /** Seconds since the boot that start times count from: past `at` in a container whose uptime is its own. */
  now: number;
  count: number;
  pids: Int32Array;
  ticks: Float64Array;
  starts: Float64Array;
  rssPages: Float64Array;
  lineIdx: Int32Array;
  commStart: Int32Array;
  lines: string[];
  /** Open-addressing hash table mapping `pid` -> `slot + 1` (0 = empty). */
  index: Int32Array;
};

/** Look up `pid` in an open-addressing `Int32Array` index (load factor <= 0.5). Returns row index or -1. */
function pidSlot(index: Int32Array, pids: Int32Array, pid: number): number {
  const mask = index.length - 1;
  let h = (Math.imul(pid, 2654435761) >>> 0) & mask;
  while (true) {
    const entry = index[h] ?? 0;
    if (entry === 0) return -1;
    if (pids[entry - 1] === pid) return entry - 1;
    h = (h + 1) & mask;
  }
}

/**
 * One-decimal rounding. `v * 10` overflows for a finite `v` above ~1.8e307, and JSON would then
 * carry null where a number is typed: such a value is kept unrounded. Non-finite or non-positive
 * rates floor at 0. `+ 0` folds -0 into 0.
 */
function round1(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  const scaled = v * 10;
  return (Number.isFinite(scaled) ? Math.round(scaled) / 10 : v) + 0;
}

type TopRow = NonNullable<Sample["top"]>[number];

/** Insert `row` and its table index into the kept top list, busiest first, evicting the last past TOP_PROCESSES.
 * On a tie the row that came first stays ahead and is never displaced. */
function keepTop(rows: TopRow[], keptIdx: number[], idx: number, row: TopRow): void {
  let i = 0;
  while (i < rows.length && defined(rows[i]).cpu >= row.cpu) i++;
  if (i >= TOP_PROCESSES) return;
  rows.splice(i, 0, row);
  keptIdx.splice(i, 0, idx);
  if (rows.length > TOP_PROCESSES) {
    rows.pop();
    keptIdx.pop();
  }
}

function busiest(cur: ProcsTable, prev: Sample["procs"], memTotalKiB: number | undefined, pageKiB: number | null, cpuCap: number): Sample["top"] {
  if (!prev || !(cur.at > prev.at)) return [];
  const rows: Sample["top"] = [];
  const keptIdx: number[] = [];
  const prevIndex = prev.index;
  const prevPids = prev.pids;
  const prevStarts = prev.starts;
  const prevTicks = prev.ticks;
  const prevNow = prev.now;
  const curPids = cur.pids;
  const curTicks = cur.ticks;
  const curStarts = cur.starts;
  const curRss = cur.rssPages;
  const dt = cur.at - prev.at;
  let floor = -Infinity; // cpu of the last kept row once the list is full: cheaper rows never enter
  for (let i = 0; i < cur.count; i++) {
    const pid = curPids[i] ?? 0;
    const ticks = curTicks[i] ?? NaN;
    const start = curStarts[i] ?? NaN;
    const prevIdx = pidSlot(prevIndex, prevPids, pid);
    // Same pid with another start time is a new process: all its ticks fall inside the window.
    const base = prevIdx >= 0 && prevStarts[prevIdx] === start ? (prevTicks[prevIdx] ?? NaN) : start / USER_HZ >= prevNow ? 0 : null;
    // A negative or fractional tick count on either side is malformed: skip the row for this
    // window (a -1e6 base showed as 1,000,010%). It stays in `procs`, so the next pair of good
    // readings has a rate again.
    if (base === null || !Number.isFinite(ticks) || ticks < 0 || !Number.isInteger(ticks) || !Number.isFinite(base) || base < 0 || !Number.isInteger(base) || ticks < base) continue;
    // Capped at 100% per core. The cap comes before round1, which would make an infinite share
    // (a huge tick delta in a tiny window) 0.
    const cpuPct = ((ticks - base) / USER_HZ / dt) * 100;
    const cpu = round1(Math.min(cpuPct, cpuCap));
    if (rows.length >= TOP_PROCESSES && !(cpu > floor)) continue; // cannot displace the weakest kept row
    // Divide first: rss * page can overflow where the share is finite.
    const rssPages = curRss[i] ?? NaN;
    const memPct = pageKiB !== null && memTotalKiB && Number.isFinite(rssPages) && rssPages >= 0 ? (rssPages / memTotalKiB) * pageKiB * 100 : null;
    // A resident set cannot exceed RAM: an overflow reads as 100 too.
    const mem = memPct === null ? null : round1(Math.min(100, memPct));
    keepTop(rows, keptIdx, i, { pid, started: start, cpu, mem, elapsedS: Math.round(cur.now - start / USER_HZ), comm: "" });
    if (rows.length >= TOP_PROCESSES) floor = defined(rows[rows.length - 1]).cpu;
  }
  // Slice, clean, NFC-fold, and redact only the surviving top rows instead of every PID in /proc.
  for (let k = 0; k < rows.length; k++) {
    const idx = defined(keptIdx[k]);
    const line = defined(cur.lines[cur.lineIdx[idx] ?? 0]);
    const start = cur.commStart[idx] ?? line.length;
    if (start < line.length) defined(rows[k]).comm = cleanText(line.slice(start));
  }
  return rows;
}

function cpuTimes(fields: string[]): CpuTimes | null {
  // user nice system idle iowait irq softirq steal (guest time is already inside user/nice)
  // Non-numeric or overflowing fields count as 0: a malformed counter must not poison rates with NaN or Infinity.
  const user = numField(fields[0]);
  const nice = numField(fields[1]);
  const system = numField(fields[2]);
  const idle = numField(fields[3]);
  const iowait = numField(fields[4]);
  const irq = numField(fields[5]);
  const softirq = numField(fields[6]);
  const steal = numField(fields[7]);
  // A negative field is malformed, so the reading is missing: busy = total - idle could exceed
  // total and show as 100%.
  if (user < 0 || nice < 0 || system < 0 || idle < 0 || iowait < 0 || irq < 0 || softirq < 0 || steal < 0) return null;
  const total = user + nice + system + idle + iowait + irq + softirq + steal;
  // Eight finite fields near 1e308 sum to Infinity.
  if (!Number.isFinite(total)) return null;
  return { busy: total - idle - iowait, total, iowait, steal };
}

function psiAvg10(lines: string[] | undefined, kind: "some" | "full"): number | null {
  const line = lines?.find((l) => l.startsWith(`${kind} `));
  // Capture the field whole: a match on its leading digits would read `avg10=1e308` as 1 and
  // `avg10=0x32` as 0.
  const m = line?.match(/avg10=(\S+)/);
  if (!m) return null;
  const v = numField(m[1], NaN);
  // avg10 is a percentage: a value past 100 is malformed.
  return Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
}

const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function numField(v: string | undefined, fallback = 0): number {
  // Strict decimal only: `Number()` would read `0x10` as 16 and the empty string as 0, and a
  // malformed field would pass for a counter.
  const n = v === undefined || !DECIMAL.test(v) ? NaN : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** `numField` of `line[pos..end)`, without a slice for a plain digit run in the safe-integer range. */
function digitField(line: string, pos: number, end: number): number {
  let v = 0;
  let digits = end > pos;
  for (let i = pos; i < end; i++) {
    const c = line.charCodeAt(i);
    if (c < 48 || c > 57) { digits = false; break; }
    v = v * 10 + (c - 48);
    if (v > Number.MAX_SAFE_INTEGER) { digits = false; break; }
  }
  return digits ? v : numField(line.slice(pos, end));
}

/** Scan `/proc/<pid>/stat` lines into parallel typed arrays with a single-probe open-addressing PID index. */
function parseProcs(pids: string[], uptime: number): ProcsTable {
  const pidsLen = pids.length;
  const maxRows = Math.max(16, pidsLen);
  let tableSize = 32;
  while (tableSize < maxRows * 2) tableSize <<= 1;
  const mask = tableSize - 1;
  const procPids = new Int32Array(maxRows);
  const procTicks = new Float64Array(maxRows);
  const procStarts = new Float64Array(maxRows);
  const procRss = new Float64Array(maxRows);
  const procLineIdx = new Int32Array(maxRows);
  const procCommStart = new Int32Array(maxRows);
  const procIndex = new Int32Array(tableSize);
  let count = 0;
  let newest = 0;
  for (let lineIdx = 0; lineIdx < pidsLen; lineIdx++) {
    const line = defined(pids[lineIdx]);
    const len = line.length;
    let pos = 0;
    let pid = 0;
    let t1 = 0;
    let t2 = 0;
    let start = 0;
    let rssPages = 0;
    let c = 0;
    let s0 = 0;
    // Fast path: 5 plain ASCII unsigned integer fields separated by single spaces.
    while (pos < len && (c = line.charCodeAt(pos)) >= 48 && c <= 57) { pid = pid * 10 + (c - 48); pos++; }
    const ok1 = pos > s0 && pos - s0 <= 15 && pos < len && c === 32;
    if (ok1) { pos++; s0 = pos; while (pos < len && (c = line.charCodeAt(pos)) >= 48 && c <= 57) { t1 = t1 * 10 + (c - 48); pos++; } }
    const ok2 = ok1 && pos > s0 && pos - s0 <= 15 && pos < len && c === 32;
    if (ok2) { pos++; s0 = pos; while (pos < len && (c = line.charCodeAt(pos)) >= 48 && c <= 57) { t2 = t2 * 10 + (c - 48); pos++; } }
    const ok3 = ok2 && pos > s0 && pos - s0 <= 15 && pos < len && c === 32;
    if (ok3) { pos++; s0 = pos; while (pos < len && (c = line.charCodeAt(pos)) >= 48 && c <= 57) { start = start * 10 + (c - 48); pos++; } }
    const ok4 = ok3 && pos > s0 && pos - s0 <= 15 && pos < len && c === 32;
    if (ok4) { pos++; s0 = pos; while (pos < len && (c = line.charCodeAt(pos)) >= 48 && c <= 57) { rssPages = rssPages * 10 + (c - 48); pos++; } }
    let ticks = t1 + t2;
    const fast = ok4 && pos > s0 && pos - s0 <= 15 && (pos === len || c === 32);
    if (fast) {
      if (pos < len) pos++;
    } else {
      let p = 0;
      let sp = line.indexOf(" ", p);
      let end = sp < 0 ? len : sp;
      pid = digitField(line, p, end);
      p = sp < 0 ? len : sp + 1;
      sp = line.indexOf(" ", p); end = sp < 0 ? len : sp;
      const ft1 = digitField(line, p, end);
      p = sp < 0 ? len : sp + 1;
      sp = line.indexOf(" ", p); end = sp < 0 ? len : sp;
      ticks = ft1 + digitField(line, p, end);
      p = sp < 0 ? len : sp + 1;
      sp = line.indexOf(" ", p); end = sp < 0 ? len : sp;
      start = digitField(line, p, end);
      p = sp < 0 ? len : sp + 1;
      sp = line.indexOf(" ", p); end = sp < 0 ? len : sp;
      rssPages = digitField(line, p, end);
      if (p >= len) continue;
      pos = sp < 0 ? len : sp + 1;
      if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(start) || start < 0) continue;
    }
    if (pid < 2 || pid > PID_MAX) continue;
    let h = (Math.imul(pid, 2654435761) >>> 0) & mask;
    let entry: number;
    while ((entry = procIndex[h] ?? 0) !== 0) {
      if (procPids[entry - 1] === pid) break;
      h = (h + 1) & mask;
    }
    const slot = entry !== 0 ? entry - 1 : count++;
    procPids[slot] = pid;
    procTicks[slot] = ticks;
    procStarts[slot] = start;
    procRss[slot] = rssPages;
    procLineIdx[slot] = lineIdx;
    procCommStart[slot] = pos;
    if (entry === 0) procIndex[h] = slot + 1;
    if (start > newest) newest = start;
  }
  return { at: uptime, now: Math.max(uptime, newest / USER_HZ), count, pids: procPids, ticks: procTicks, starts: procStarts, rssPages: procRss, lineIdx: procLineIdx, commStart: procCommStart, lines: pids, index: procIndex };
}

/** `prev` supplies the filesystems and processes on the samples that skip them; `pageKiB` is `Info.pageKiB`. */
export function parseSample(s: Sections, prev: Sample | null, pageKiB: number | null): Sample | null {
  const up = s.get("uptime")?.[0];
  const load = s.get("loadavg")?.[0]?.split(/\s+/);
  if (!up || !load || load.length < 4) return null;
  const uptimeS = numField(up.split(/\s+/)[0], NaN);
  const loads = [numField(load[0], NaN), numField(load[1], NaN), numField(load[2], NaN)];
  // A negative uptime or load is malformed.
  if (!Number.isFinite(uptimeS) || uptimeS < 0 || loads.some((v) => !Number.isFinite(v) || v < 0)) return null;
  const [running = "0", total = "0"] = (load[3] ?? "0/0").split("/");
  const runningN = numField(running, NaN);
  const totalN = numField(total, NaN);
  const sample: Sample = {
    uptime: uptimeS,
    load: [defined(loads[0]), defined(loads[1]), defined(loads[2])],
    procsRunning: Number.isSafeInteger(runningN) && runningN >= 0 ? runningN : null,
    procsTotal: Number.isSafeInteger(totalN) && totalN >= 0 ? totalN : null,
    cpu: null,
    gpuPct: null,
    gpuMemoryUsedMiB: null,
    gpuMemoryTotalMiB: null,
    gpuTemperatureC: null,
    cores: [],
    ctxt: null,
    mem: Object.create(null) as Record<string, number>,
    oomKills: null,
    net: new Map(),
    disk: new Map(),
    tcpInUse: null,
    tcpRetrans: null,
    psi: {
      cpu: psiAvg10(s.get("psi_cpu"), "some"),
      memory: psiAvg10(s.get("psi_memory"), "some"),
      io: psiAvg10(s.get("psi_io"), "some"),
    },
    fs: s.has("df") ? [] : (prev?.fs ?? []),
    procs: prev?.procs ?? null,
    top: prev?.top ?? [],
  };
  for (const line of s.get("gpu") ?? []) {
    const sysfs = line.startsWith("sysfs,");
    const [pct, rawUsed, rawTotal, rawTemp] = (sysfs ? line.slice(6) : line).split(",").map((v) => numField(v.trim(), NaN));
    const scale = sysfs ? 1048576 : 1;
    const used = (rawUsed ?? NaN) / scale;
    const total = (rawTotal ?? NaN) / scale;
    const temp = (rawTemp ?? NaN) / (sysfs ? 1000 : 1);
    if (pct !== undefined && pct >= 0 && pct <= 100) sample.gpuPct = Math.max(pct, sample.gpuPct ?? 0);
    if (temp >= 0 && temp <= 150) sample.gpuTemperatureC = Math.max(temp, sample.gpuTemperatureC ?? 0);
    if (used >= 0 && used <= total && total > 0 && total <= 1_000_000) {
      sample.gpuMemoryUsedMiB = (sample.gpuMemoryUsedMiB ?? 0) + used;
      sample.gpuMemoryTotalMiB = (sample.gpuMemoryTotalMiB ?? 0) + total;
    }
  }
  const oom = s.get("vmstat")?.find((l) => l.startsWith("oom_kill "));
  if (oom) {
    const v = numField(oom.split(" ")[1], NaN);
    // A count is a whole number, here and below: a fractional or negative one is malformed and stays null.
    sample.oomKills = Number.isSafeInteger(v) && v >= 0 ? v : null;
  }
  for (const line of s.get("stat") ?? []) {
    const f = line.split(/\s+/);
    if (f[0] === "cpu") sample.cpu = cpuTimes(f.slice(1));
    else if (/^cpu\d+$/.test(f[0] ?? "")) {
      // `toMetrics` pairs cores[i] with prev.cores[i]: a malformed core holds its slot as null, or
      // every later core would shift and take another core's delta.
      const coreIndex = Number(defined(f[0]).slice(3));
      if (Number.isSafeInteger(coreIndex) && coreIndex <= MAX_CORE_INDEX) sample.cores[coreIndex] = cpuTimes(f.slice(1));
    } else if (f[0] === "ctxt") {
      const v = numField(f[1], NaN);
      sample.ctxt = Number.isSafeInteger(v) && v >= 0 ? v : null;
    }
  }
  for (const line of s.get("meminfo") ?? []) {
    // The digit run must end the value: "1000.9 kB" is malformed, not 1000.
    const m = line.match(/^(\w+(?:\(\w+\))?):\s+(\d+)(?=\s|$)/);
    // NaN, not numField's fallback 0: a digit run past the float range would be stored as a real
    // "0 kB" and serve as a denominator. The field is missing instead.
    const v = m?.[1] && m[2] ? numField(m[2], NaN) : NaN;
    if (m?.[1] && Number.isFinite(v)) sample.mem[m[1]] = v;
  }
  for (const line of s.get("netdev") ?? []) {
    const m = line.match(/^\s*([^:\s]+):\s*(.*)$/);
    if (!m?.[1] || !m[2] || m[1] === "lo") continue;
    const f = m[2].trim().split(/\s+/).map((x) => numField(x, NaN));
    // A malformed counter, or a line cut before field 11, makes the interface missing in this
    // sample: tx=0 from a cut line would give the next sample a false rate. Only the fields read
    // below decide, so a bad packet count does not drop the interface.
    if (f.length < 12 || [f[0], f[2], f[3], f[8], f[10], f[11]].some((v) => v === undefined || !Number.isSafeInteger(v) || v < 0)) continue;
    const bad = (f[2] ?? 0) + (f[3] ?? 0) + (f[10] ?? 0) + (f[11] ?? 0);
    if (!Number.isFinite(bad)) continue;
    sample.net.set(replaceLoneSurrogates(m[1]).normalize("NFC"), { rx: f[0] ?? 0, tx: f[8] ?? 0, bad });
  }
  for (const line of s.get("diskstats") ?? []) {
    const f = line.trim().split(/\s+/);
    const name = f[2] ?? "";
    if (!name || VIRTUAL_DISK.test(name) || PARTITION.test(name)) continue;
    const readSectors = numField(f[5], NaN);
    const writtenSectors = numField(f[9], NaN);
    const busyMs = numField(f[12], NaN);
    if (!Number.isSafeInteger(readSectors) || !Number.isSafeInteger(writtenSectors) || !Number.isSafeInteger(busyMs) || readSectors < 0 || writtenSectors < 0 || busyMs < 0) continue;
    const read = readSectors * SECTOR_BYTES;
    const written = writtenSectors * SECTOR_BYTES;
    if (!Number.isFinite(read) || !Number.isFinite(written)) continue;
    sample.disk.set(replaceLoneSurrogates(name).normalize("NFC"), { read, written, busyMs });
  }
  // Newer kernels count a request on the drive and on its path; older ones leave the drive at zero.
  for (const name of sample.disk.keys()) {
    const drive = sample.disk.get(name.replace(NVME_PATH, "$1$2"));
    if (NVME_PATH.test(name) && drive && drive.read + drive.written > 0) sample.disk.delete(name);
  }
  // As for meminfo: "inuse 19.9" is malformed, not 19, and an overflowing count is missing, not 0.
  const tcp = (file: string, missing: number): number => {
    const line = s.get(file)?.find((l) => /^TCP6?:/.test(l));
    if (line === undefined) return missing;
    return numField(line.match(/inuse (\d+)(?=\s|$)/)?.[1], NaN);
  };
  // The IPv6 file holds a listener on [::] and all it accepts, over IPv4 too. A missing file or
  // one with no TCP6: line (e.g., UDP6 only) contributes 0; a malformed TCP6: line stays NaN.
  const tcpInUse = tcp("sockstat", NaN) + tcp("sockstat6", 0);
  if (Number.isFinite(tcpInUse)) sample.tcpInUse = tcpInUse;
  // /proc/net/snmp gives a line of names and a line of values per protocol.
  const [names, values] = (s.get("snmp") ?? []).map((l) => l.split(" "));
  const at = names?.indexOf("RetransSegs") ?? -1;
  if (at >= 0 && values?.[at] !== undefined) {
    const v = numField(values[at], NaN);
    sample.tcpRetrans = Number.isSafeInteger(v) && v >= 0 ? v : null;
  }
  const seen = new Set<string>();
  // `df` can put a device name too long for its column on a line of its own, with the
  // numbers on the next. Join the two, or the mount and its disk alert would be missing.
  const dfRows: string[] = [];
  let heldDev = "";
  const [dfHead = "", ...dfLines] = s.get("df") ?? [];
  for (const line of dfLines) {
    const trimmed = line.trim();
    if (trimmed && !/\s/.test(trimmed)) {
      heldDev = trimmed;
    } else if (heldDev) {
      dfRows.push(`${heldDev} ${trimmed}`);
      heldDev = "";
    } else {
      dfRows.push(line);
    }
  }
  for (const line of dfRows) {
    const f = line.trim().split(/\s+/);
    // dev [type] size used avail cap mount, counted from the capacity (`6%`): a share has spaces in its device
    // (`//nas/Media Files`), and only `-T` prints a type, which the header says.
    const capAt = f.findIndex((t) => /^\d+%$/.test(t));
    const hasType = /^Filesystem\s/.test(dfHead) ? /\sType\s/.test(dfHead) : capAt === 5;
    const [size = "", used = "", avail = ""] = f.slice(Math.max(0, capAt - 3), Math.max(0, capAt));
    const type = hasType ? (f[capAt - 4] ?? "") : "";
    const dev = f.slice(0, Math.max(0, capAt - (hasType ? 4 : 3))).join(" ");
    const mount = f.slice(capAt + 1).join(" ");
    // No type column: a pseudo filesystem shows its name as the device (or the
    // mount, for a tmpfs under /dev/shm whose device column reads `shm`).
    // The root of a container is an overlay, and what its workload fills.
    const pseudo = (name: string) => PSEUDO_FS.has(name) && !(name === "overlay" && mount === "/");
    if (pseudo(type) || pseudo(dev) || APPIMAGE_MOUNT.test(mount) || mount === "/dev/shm" || mount === "/dev" || CONTAINER_FILES.has(mount) || seen.has(dev)) continue;
    seen.add(dev);
    const sizeKiB = numField(size, NaN);
    const usedKiB = numField(used, NaN);
    const availKiB = Math.max(0, numField(avail, NaN)); // negative once root has written into its reserve
    if (!Number.isSafeInteger(sizeKiB) || !Number.isSafeInteger(usedKiB) || !Number.isSafeInteger(availKiB) || sizeKiB < 0 || usedKiB < 0 || usedKiB > sizeKiB) continue;
    // Mount and type are shown on the page and in alerts, so redact them.
    sample.fs.push({ mount: cleanText(mount), type: cleanText(type), sizeKiB: usedKiB + availKiB, usedKiB });
  }
  const pids = s.get("pids");
  if (pids) {
    // The walk lists the processes that make it, which started just now.
    sample.procs = parseProcs(pids, sample.uptime);
    // The CPU cap is 100% for each core in this sample; without per-core lines there is none.
    sample.top = busiest(sample.procs, prev?.procs ?? null, sample.mem.MemTotal, pageKiB && Number.isFinite(pageKiB) ? pageKiB : null, sample.cores.length ? sample.cores.length * 100 : Number.POSITIVE_INFINITY);
  }
  return sample;
}

/** One telemetry point sent to the browser. Rates are null on the first sample. */
export type Metrics = Pick<Sample, "load" | "procsRunning" | "procsTotal" | "gpuPct" | "gpuMemoryUsedMiB" | "gpuMemoryTotalMiB" | "gpuTemperatureC" | "oomKills" | "tcpInUse" | "psi" | "fs" | "top"> & {
  uptimeS: number;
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
  /** Busiest disk's share of the window spent with I/O in flight. */
  diskBusyPct: number | null;
  /** Packets lost to errors or drops per second, all interfaces. */
  netBadPerS: number | null;
  tcpRetransPerS: number | null;
};

function rate(cur: number, prev: number | undefined, dt: number): number | null {
  // A falling counter (interface reset or wrap) invalidates this window's rate.
  if (prev === undefined || !(dt > 0) || !Number.isFinite(cur) || !Number.isFinite(prev) || !Number.isFinite(dt) || cur < prev) return null;
  const v = (cur - prev) / dt;
  return Number.isFinite(v) ? v : null;
}

function sum(values: (number | null)[]): number | null {
  if (!values.length || values.some((v) => v === null || !Number.isFinite(v))) return null;
  const v = values.reduce<number>((a, x) => a + (x ?? 0), 0);
  return Number.isFinite(v) ? v : null;
}

/**
 * Rates for one sample against the previous one (`null` prev: gauges only, every rate
 * `null`). A field whose reading was missing or malformed is `null`, never 0.
 */
export function toMetrics(cur: Sample, prev: Sample | null): Metrics {
  const dt = prev ? cur.uptime - prev.uptime : 0;
  const cpuDelta = (a: CpuTimes | null | undefined, b: CpuTimes | null | undefined) =>
    a && b && a.total > b.total ? { busy: a.busy - b.busy, total: a.total - b.total, iowait: a.iowait - b.iowait, steal: a.steal - b.steal } : null;
  const d = cpuDelta(cur.cpu, prev?.cpu);
  const ifaces: Metrics["ifaces"] = [];
  const outside: Metrics["ifaces"] = [];
  // An interface that is new in this sample has no rate yet: a container that starts must not hide the others' errors.
  const bad: (number | null)[] = [];
  for (const [name, v] of cur.net) {
    const before = prev?.net.get(name);
    const iface = {
      name,
      rxBps: rate(v.rx, before?.rx, dt),
      txBps: rate(v.tx, before?.tx, dt),
    };
    ifaces.push(iface);
    if (!STACKED_IFACE.test(name)) outside.push(iface);
    if (before) bad.push(rate(v.bad, before.bad, dt));
  }
  const counted = outside.length ? outside : ifaces;
  const disks = [...cur.disk].map(([name, v]) => ({
    r: rate(v.read, prev?.disk.get(name)?.read, dt),
    w: rate(v.written, prev?.disk.get(name)?.written, dt),
    busy: rate(v.busyMs, prev?.disk.get(name)?.busyMs, dt),
  }));
  const m = cur.mem;
  const total = m.MemTotal ?? null;
  const avail = m.MemAvailable ?? null;
  const nonNegDiff = (a: number | null | undefined, b: number | null | undefined): number | null => {
    if (a === null || a === undefined || b === null || b === undefined) return null;
    const d = a - b;
    return Number.isFinite(d) && d >= 0 ? d : null;
  };
  return {
    uptimeS: cur.uptime,
    load: cur.load,
    procsRunning: cur.procsRunning,
    procsTotal: cur.procsTotal,
    cpuPct: d ? pctOf(d.busy, d.total) : null,
    gpuPct: cur.gpuPct,
    gpuMemoryUsedMiB: cur.gpuMemoryUsedMiB,
    gpuMemoryTotalMiB: cur.gpuMemoryTotalMiB,
    gpuTemperatureC: cur.gpuTemperatureC,
    iowaitPct: d ? pctOf(d.iowait, d.total) : null,
    stealPct: d ? pctOf(d.steal, d.total) : null,
    corePct: cur.cores.map((c, i) => {
      const cd = cpuDelta(c, prev?.cores[i]);
      return cd ? pctOf(cd.busy, cd.total) : null;
    }),
    ctxtPerS: prev && cur.ctxt !== null && prev.ctxt !== null ? rate(cur.ctxt, prev.ctxt, dt) : null,
    memTotalKiB: total,
    memUsedKiB: nonNegDiff(total, avail),
    memCachedKiB: m.Cached ?? null,
    swapUsedKiB: nonNegDiff(m.SwapTotal, m.SwapFree),
    netRxBps: prev ? sum(counted.map((i) => i.rxBps)) : null,
    netTxBps: prev ? sum(counted.map((i) => i.txBps)) : null,
    ifaces,
    diskReadBps: prev ? sum(disks.map((x) => x.r)) : null,
    diskWriteBps: prev ? sum(disks.map((x) => x.w)) : null,
    // A loop, since Math.max(...spread) can overflow the argument limit on a machine with many disks.
    diskBusyPct: (() => {
      let peak: number | null = null;
      for (const x of disks) {
        if (x.busy === null) return null;
        if (peak === null || x.busy > peak) peak = x.busy;
      }
      return peak === null || !prev ? null : Math.min(100, (peak / MS_PER_S) * 100);
    })(),
    netBadPerS: prev ? sum(bad) : null,
    oomKills: cur.oomKills,
    tcpInUse: cur.tcpInUse,
    tcpRetransPerS: cur.tcpRetrans === null || !prev || prev.tcpRetrans === null ? null : rate(cur.tcpRetrans, prev.tcpRetrans, dt),
    psi: cur.psi,
    fs: cur.fs,
    top: cur.top,
  };
}

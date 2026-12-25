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

/** Highest per-core index kept: `cores[]` is index-sized, so a remote `cpu100000000` line
 * must not size a sparse array `toMetrics` then walks (and JSON-serializes) hole by hole.
 * 1024 is past every deployed core count; an index past it is a malformed line, dropped. */
const MAX_CORE_INDEX = 1024;
/** Processes kept per sample, busiest first. */
const TOP_PROCESSES = 8;
/** `df` and the /proc/<pid>/stat walk run on the first two samples (process CPU needs two readings), then every Nth. */
const SLOW_EVERY = 5;
/** Read each sample, in section order; the PSI files come last because a kernel with PSI off fails the read. */
const PROC_FILES = ["uptime", "loadavg", "stat", "meminfo", "vmstat", "net/dev", "diskstats", "net/sockstat", "net/sockstat6", "net/snmp", "pressure/cpu", "pressure/memory", "pressure/io"].map((f) => `/proc/${f}`);
/** Names each file's section (`net/dev` is `netdev`, `pressure/cpu` is `psi_cpu`) and keeps only the lines parsed below. `fn` is the operand path passed by the shell loop below: BusyBox awk (musl remotes) has no `FNR`/`FILENAME`, so a single multi-file awk would merge every file under the first section name there. */
const PROC_FILTER = [
  'BEGIN{s=fn; sub("^/proc/(net/)?","",s); sub("^pressure/","psi_",s); sub("^dev$","netdev",s); print "@@" s}',
  's=="stat"&&!/^(cpu|ctxt )/{next}',
  's=="meminfo"&&!/^(MemTotal|MemAvailable|Cached|SwapTotal|SwapFree):/{next}',
  's=="vmstat"&&!/^oom_kill /{next}',
  's=="snmp"&&!/^Tcp:/{next}',
  "{print}",
].join(" ");
const MS_PER_S = 1000;
/** Clock ticks per second in /proc/<pid>/stat: fixed at 100 by the kernel ABI on every architecture. */
const USER_HZ = 100;
/** Read once per connection, in place of uname, hostname, nproc and grep. `arch` exists from Linux 6.1. */
const INFO_FILES = ["/proc/sys/kernel/ostype", "/proc/sys/kernel/osrelease", "/proc/sys/kernel/arch", "/proc/sys/kernel/hostname", "/proc/cpuinfo", "/etc/os-release", "/proc/self/smaps"];
/** Sections named by file name; keeps every per-CPU line, the first `model name` and `KernelPageSize`, and `PRETTY_NAME`. x86/ARM64 `processor : N` (ARM32/S390), or ARM64's per-CPU `CPU implementer` block (no `processor` line there). `fn` is the operand path from the shell loop (see PROC_FILTER: BusyBox awk lacks `FNR`/`FILENAME`). */
const INFO_FILTER = [
  'BEGIN{s=fn; sub(".*/","",s); print "@@" s}',
  's=="cpuinfo"&&!/^processor/&&!/^CPU implementer/&&!(/^model name/&&!m++){next}',
  's=="os-release"&&!/^PRETTY_NAME=/{next}',
  's=="smaps"{if(/^KernelPageSize/){print; exit} next}',
  "{print}",
].join(" ");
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
 * Telemetry stream modes, named once: `full` runs the continuous detailed loop;
 * `summary` emits two brief frames (plus `df` and GPU on the second), then the
 * detailed loop; `watch` wraps the two brief frames in a `read` loop that waits
 * for a `next` line on stdin before repeating, so a recurring profile scan holds
 * the SSH connection idle between scans instead of polling.
 */
export type StatsMode = "full" | "summary" | "watch";

/**
 * Remote loop; `sortie ssh` runs it in the machine user's login shell, so it stays POSIX.
 */
export function collectorScript(intervalS: number, mode: StatsMode = "full"): string {
  // Safe-integer, like every sibling splice/numeric guard (`workloadTTL`, pid): `2**53` is an
  // integer whose decimal spelling no longer names the value the caller passed, and splicing
  // it into `sleep N` would pace the remote loop on a number the caller never chose.
  if (!Number.isSafeInteger(intervalS) || intervalS < 1) throw new Error("interval must be a positive integer");
  // Every awk leg loops per operand and passes the path as `fn`: BusyBox awk
  // (musl remotes) has no `FNR`/`FILENAME`, so one multi-file invocation would
  // merge all files under the first section name there. Naming the operand
  // (not `< "$f"`) also keeps `/proc/self/smaps` resolving to awk itself — a
  // shell redirect opens it as the shell, whose smaps lacks the KernelPageSize
  // line under bash. With no readable operand the loop runs zero awks, so
  // nothing reads the ssh stdin (watch mode `next` lines; the detailed loop
  // would block forever on a stream held open by the server).
  const perFile = (filter: string) => `for f in "$@"; do [ -r "$f" ] && awk -v fn="$f" '${filter}' "$f" 2>/dev/null; done;`;
  const sample = perFile(PROC_FILTER);
  // `df` stays a program: filesystem usage comes from statfs(2), which no /proc file reports.
  // `-T` (print the type) is GNU-only: BSD/BusyBox df reject it and print
  // nothing, so fall back to plain `df -k` (no type column; the parser
  // below detects the missing column from the shifted numeric fields).
  // Each leg's output is captured and required to hold a data row (a second
  // line; command substitution strips trailing newlines, so a header-only
  // capture has none) rather than trusting its exit status alone (the PSLIST
  // pattern in probes.ts): a df that accepts the flags but errors per-mount
  // can exit 0 with only its header — or print a partial table then fail —
  // and `||` alone would either suppress every fallback (header-only table,
  // filesystems read as `[]`) or, where the failed leg still printed rows,
  // stack the next leg's whole table under the first. The last leg prints
  // whatever it produced (header-only included): it is the best answer left.
  // `LC_ALL=C` on every df leg: the parser keys the type/capacity columns off a
  // bare `6%` token and the numbers parse as strict decimals, so a remote login
  // locale must not localize either (fr_FR `df` prints `6 %`). Same pin as
  // journalScript's `ls`/`sort` legs (gauntlet.ts).
  // `df` waits for a mount whose server or FUSE process is gone, and all telemetry with it: after
  // two seconds the local disks are read alone, and if one of those hangs, or this `df` has no
  // `-l`, the root. No signal ends a `df` that waits for a FUSE process which took its question,
  // and `timeout` waits for `df`: so `df` runs in the background, and the time limit is on the
  // `cat` that reads it. While one is left waiting, the disks behind it are not asked again.
  const df = (path: "" | "/") => `echo @@df; _dfs ${path}; printf '%s\\n' "$_df";`;
  // Five seconds: without persistence mode the driver loads anew for each call. Plain `timeout`: coreutils `-s KILL` is absent from BusyBox timeout
  // (Alpine/BusyBox: first signal is TERM by `-s`, and a wedged nvidia-smi
  // ignoring TERM would hang the collector sample — but `gpu=1` is only set
  // when `timeout` exists, and the outer `sortie ssh` probe has its own
  // timeout, so TERM suffices; the old `-s KILL` silently disabled the nvidia
  // leg entirely on BusyBox hosts where `timeout` rejects the flag).
  const nvidia = 'if [ "$gpu" -eq 1 ]; then if gpu_sample=$(timeout 5 nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>/dev/null); then printf "%s\\n" "$gpu_sample"; fi; fi;';
  // Shell builtins only. Skip suspended devices so a poll cannot wake an idle GPU.
  const gpu = [
    'echo @@gpu;', nvidia,
    'if [ -d /sys/class/drm ]; then for card in /sys/class/drm/*; do',
    'case "$card" in *-*) continue;; */card[0-9]*) ;; *) continue;; esac;',
    'dev=$card/device; [ -r "$dev/gpu_busy_percent" ] || continue;',
    // `|| [ -n "$v" ]` keeps a sysfs value a driver wrote without a trailing
    // newline: POSIX `read` assigns it, then returns nonzero at EOF, so the
    // plain `|| v=` erased a good reading (same guard as the Paseo pid read).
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
  // Snapshots need only aggregate rates, RAM and capacity. Defer host inventory until detail.
  const brief = perFile('BEGIN{s=fn;sub("^/proc/(net/)?","",s);sub("^dev$","netdev",s);print "@@" s} s=="stat"&&$1!="cpu"{next} s=="meminfo"&&!/^Mem(Total|Available):/{next} {print}');
  return [
    `read_gpu() { ${gpu} };`,
    // Run once to test it: the `timeout` of a BusyBox before 1.30 takes its seconds as `-t 2`.
    '_to=0; if timeout 1 true >/dev/null 2>&1; then _to=1; fi;',
    "_nl=$(printf '\\nx'); _nl=${_nl%x};",
    // One reading into `_df`, with `_late=1` when it hung; the first line is the pid of `df`. It stays a child, which its shell reaps, unless it hangs.
    `_dfr() { _late=0; if [ "$_to" -eq 0 ]; then _df=$(LC_ALL=C df "$@" 2>/dev/null); return; fi; _df=$(sh -c 'sh -c "echo \\$\\$; exec env LC_ALL=C timeout 3 df \\"\\$@\\"" df "$@" | { timeout 2 cat || kill -PIPE $$; }' df "$@" 2>/dev/null) || _late=1; _pid=\${_df%%"$_nl"*}; case "$_df" in *"$_nl"*) _df=\${_df#*"$_nl"};; *) _df=;; esac; };`,
    '_rows() { case "$_df" in *"$_nl"*) ;; *) return 1;; esac; };',
    "_stuck=; _local=1;",
    // A container whose PID 1 reaps nothing keeps an ended df as a zombie, which `kill -0` still finds.
    `_dfs() { if [ -z "$_stuck" ] || ! kill -0 "$_stuck" 2>/dev/null || grep -qs '^State:[[:space:]]*Z' "/proc/$_stuck/status"; then _stuck=; _local=1; for _a in -kPT -kP -k; do _dfr "$_a" "$@"; [ "$_late" -eq 0 ] || break; _rows && break; done; [ "$_late" -eq 1 ] || return 0; _stuck=$_pid; fi;`,
    `for _a in -kPTl -kPl; do [ "$_local" -eq 1 ] || break; _dfr "$_a" "$@"; if [ "$_late" -eq 1 ]; then _stuck=$_pid; _local=0; elif _rows; then return 0; fi; done; _dfr -kP /; };`,
    'gpu=0; if [ "$_to" -eq 1 ] && command -v nvidia-smi >/dev/null 2>&1; then gpu=1; fi;',
    ...(mode === "summary" || mode === "watch" ? [
      inputs(["/proc/uptime", "/proc/loadavg", "/proc/stat", "/proc/meminfo", "/proc/net/dev", "/proc/diskstats"]),
      `brief() { ${brief} };`,
      ...(mode === "watch" ? ["while :; do"] : []),
      'brief "$@";', tick, 'brief "$@";', df("/"), "read_gpu;",
      mode === "watch"
        ? 'echo @@ready; echo @@end; read -r mode || exit 0; [ "$mode" = next ] || break; done;'
        : tick,
    ] : []),
    // Only files this kernel has: `inputs` keeps readable operands only; `perFile` skips each unreadable one.
    `echo @@info; ${inputs(INFO_FILES)} ${perFile(INFO_FILTER)} echo @@end;`,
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

/**
 * The `info` section of one sample frame (`@@name` sections from `splitFrames`): kernel,
 * hostname, CPU count and model, OS, page size. Returns `null` when the frame carries no
 * `info` section, so a partial first frame never renders as host data.
 */
export function parseInfo(s: Sections): Info | null {
  if (!s.has("info")) return null;
  const one = (name: string) => s.get(name)?.[0] ?? "";
  const cpuinfo = s.get("cpuinfo") ?? [];
  // One pass: model is the first "model name" line. cpus counts per-CPU lines:
  // `processor : N` on x86/ARM32/S390, `CPU implementer` blocks on ARM64 (no
  // `processor` line there, so a processor count alone read 0 on arm64 hosts).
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
  // Anchored to the smaps line the awk filter emits (`^KernelPageSize`): an unanchored
  // search would read the digits after a shift (`4.5 kB` -> 5, `0x10 kB` -> 10) as a
  // page size, and the safe-integer gate below reads an unsafe magnitude as missing
  // instead of saturating every top-row memory share through this multiplier.
  const page = s.get("smaps")?.[0]?.match(/^KernelPageSize:\s+(\d+) kB$/);
  const pageKiB = page?.[1] ? numField(page[1], NaN) : NaN;
  return {
    // Hostname, OS and CPU model are remote text: clean any lone surrogate (a kernel string is
    // bytes decoded by collectOutput, so this is defense for the JSON-ingestion path) before it
    // reaches the wire as an unpaired half.
    kernel: redact(replaceLoneSurrogates([one("ostype"), one("osrelease"), one("arch")].filter(Boolean).join(" ")).normalize("NFC")),
    hostname: redact(replaceLoneSurrogates(one("hostname")).normalize("NFC")),
    cpus,
    cpuModel: model ? redact(replaceLoneSurrogates(model.replace(/^model name\s*:\s*/, "")).normalize("NFC")) : null,
    os: os ? redact(replaceLoneSurrogates(os.slice("PRETTY_NAME=".length).replace(/^"|"$/g, "")).normalize("NFC")) : null,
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
  procs: { at: number; /** Seconds since the boot that start times count from: past `at` in a container whose uptime is its own. */ now: number; byPid: Map<number, Proc> } | null;
  /** `cpu` is the share of one core over the window between two walks; `mem` is null without a page size. `started` is the pid's /proc starttime in ticks: the kill guard's identity for this pid, since a recycled pid is a different process. */
  top: { pid: number; started: number; cpu: number; mem: number | null; elapsedS: number; comm: string }[];
};
type Proc = { ticks: number; start: number; rssPages: number; comm: string };

/**
 * One-decimal rounding that cannot manufacture Infinity: `Math.round(v * 10) / 10` overflows for a
 * finite `v` above ~1.8e307 (JSON would then carry null where a number is typed), so a value that
 * large is already far past one-decimal precision and is kept unrounded. Non-finite or non-positive
 * rates floor at 0. `+ 0` folds -0 into 0.
 */
function round1(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  const scaled = v * 10;
  return (Number.isFinite(scaled) ? Math.round(scaled) / 10 : v) + 0;
}

type TopRow = NonNullable<Sample["top"]>[number];

/** Insert `row` into the kept top list, busiest first, evicting the last past TOP_PROCESSES.
 * Ties keep the earlier pid (sort stability over Map order, as the full sort did); equal-cpu
 * rows past the cap are dropped rather than displacing a kept one. */
function keepTop(rows: TopRow[], row: TopRow): void {
  let i = 0;
  while (i < rows.length && defined(rows[i]).cpu >= row.cpu) i++;
  if (i >= TOP_PROCESSES) return;
  rows.splice(i, 0, row);
  if (rows.length > TOP_PROCESSES) rows.pop();
}

function busiest(cur: NonNullable<Sample["procs"]>, prev: Sample["procs"], memTotalKiB: number | undefined, pageKiB: number | null, cpuCap: number): Sample["top"] {
  if (!prev || !(cur.at > prev.at)) return [];
  const rows: Sample["top"] = [];
  let floor = -Infinity; // cpu of the last kept row once the list is full: cheaper rows never enter
  for (const [pid, p] of cur.byPid) {
    const before = prev.byPid.get(pid);
    // Same pid with another start time is a new process: all its ticks fall inside the window.
    const base = before?.start === p.start ? before.ticks : p.start / USER_HZ >= prev.now ? 0 : null;
    // A malformed tick reading on either side (negative or fractional, like every other
    // counter here) makes the CPU share unmeasurable this window: skip the row rather
    // than delta against noise (a -1e6 base fabricated a 1,000,010% reading). A merely huge
    // integral reading still deltas and caps per core. The row
    // stays in `byPid`, so a later well-formed pair rates normally.
    if (base === null || !Number.isFinite(p.ticks) || p.ticks < 0 || !Number.isInteger(p.ticks) || !Number.isFinite(base) || base < 0 || !Number.isInteger(base) || p.ticks < base) continue;
    // A process cannot burn more CPU than every core together: cap at 100% per core. The cap
    // also folds an infinite share (a huge tick delta in a tiny window) to the cap instead of
    // round1's 0. `+ 0` folds the -0 a negative-tick reading rounds to into the wire 0.
    const cpuPct = ((p.ticks - base) / USER_HZ / (cur.at - prev.at)) * 100;
    const cpu = round1(Math.min(cpuPct, cpuCap));
    if (rows.length >= TOP_PROCESSES && !(cpu > floor)) continue; // cannot displace the weakest kept row
    // Ratio first, then the page factor, then *100: rssPages/memTotalKiB is the share, and forming
    // rss*page first overflows a finite share at the top of the range into Infinity (handled below).
    const memPct = pageKiB !== null && memTotalKiB && Number.isFinite(p.rssPages) ? (p.rssPages / memTotalKiB) * pageKiB * 100 : null;
    // A resident set cannot be negative or exceed RAM: clamp the malformed cases instead of printing them as a percentage.
    // A finite rss share that times out to Infinity still clamps to 100: overflow here means over-full, not unknown.
    const mem = memPct === null ? null : round1(Number.isFinite(memPct) ? Math.min(100, Math.max(0, memPct)) : memPct > 0 ? 100 : 0);
    keepTop(rows, {
      pid,
      started: p.start,
      cpu,
      mem,
      elapsedS: Math.round(cur.now - p.start / USER_HZ),
      comm: p.comm,
    });
    if (rows.length >= TOP_PROCESSES) floor = defined(rows[rows.length - 1]).cpu;
  }
  return rows;
}

function cpuTimes(fields: string[]): CpuTimes | null {
  // user nice system idle iowait irq softirq steal (guest time is already inside user/nice)
  // Non-numeric or overflowing fields count as 0: a malformed counter must not poison rates with NaN or Infinity.
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = fields.map((x) => numField(x));
  // Counters are non-negative: a negative field is malformed, so the CPU read is missing
  // this sample — busy = total - idle would otherwise exceed total and clamp to a fabricated 100%.
  if ([user, nice, system, idle, iowait, irq, softirq, steal].some((v) => v < 0)) return null;
  const total = user + nice + system + idle + iowait + irq + softirq + steal;
  // Eight finite fields near 1e308 sum to Infinity: that read is malformed, not a CPU at infinite ticks.
  if (!Number.isFinite(total)) return null;
  return { busy: total - idle - iowait, total, iowait, steal };
}

function psiAvg10(lines: string[] | undefined, kind: "some" | "full"): number | null {
  const line = lines?.find((l) => l.startsWith(`${kind} `));
  // Capture the field whole (to whitespace) and hold it to the same strict decimal as
  // `numField`: a partial-prefix match would read `avg10=1e308` as 1 and `avg10=0x32` as 0,
  // fabricating a stall share from a malformed field instead of missing telemetry.
  const m = line?.match(/avg10=(\S+)/);
  if (!m) return null;
  const v = numField(m[1], NaN);
  // avg10 is a percentage (0-100 by construction): a larger finite read is malformed, not a real stall share.
  return Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
}

const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function numField(v: string | undefined, fallback = 0): number {
  // Strict decimal only: `Number()` also reads hex/binary (`0x10` -> 16) and the empty string as 0,
  // which would turn a malformed remote field into a plausible counter instead of the fallback.
  const n = v === undefined || !DECIMAL.test(v) ? NaN : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** In-place digit-run scan of `line[pos..end)`: short pure-digit runs accumulate without a slice; anything else (empty, hex, signed, exponential, or past the safe-integer bound) falls back to the strict-decimal `numField` parse. */
function digitField(line: string, pos: number, end: number): number {
  let v = 0;
  let digits = end > pos;
  for (let i = pos; i < end; i++) {
    const c = line.charCodeAt(i);
    if (c < 48 || c > 57) { digits = false; break; }
    v = v * 10 + (c - 48);
    // Past the safe-integer bound the accumulate rounds, so fall back to numField's exact parse.
    if (v > Number.MAX_SAFE_INTEGER) { digits = false; break; }
  }
  return digits ? v : numField(line.slice(pos, end));
}

/** `prev` supplies the filesystems and processes on the samples that skip them; `pageKiB` is `Info.pageKiB`. */
export function parseSample(s: Sections, prev: Sample | null, pageKiB: number | null): Sample | null {
  const up = s.get("uptime")?.[0];
  const load = s.get("loadavg")?.[0]?.split(/\s+/);
  if (!up || !load || load.length < 4) return null;
  const uptimeS = numField(up.split(/\s+/)[0], NaN);
  const loads = [numField(load[0], NaN), numField(load[1], NaN), numField(load[2], NaN)];
  // Uptime and load averages are non-negative counters: a negative read is malformed, not a quiet machine.
  if (!Number.isFinite(uptimeS) || uptimeS < 0 || loads.some((v) => !Number.isFinite(v) || v < 0)) return null;
  const [running = "0", total = "0"] = (load[3] ?? "0/0").split("/");
  // Counts are non-negative integers; a negative or fractional read is malformed and stays null.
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
    // A kill count is a whole number: a fractional read is malformed, never "2.9 since boot".
    sample.oomKills = Number.isSafeInteger(v) && v >= 0 ? v : null;
  }
  for (const line of s.get("stat") ?? []) {
    const f = line.split(/\s+/);
    if (f[0] === "cpu") sample.cpu = cpuTimes(f.slice(1));
    else if (/^cpu\d+$/.test(f[0] ?? "")) {
      // `cores[]` is indexed by core number downstream (`toMetrics` pairs cores[i] with prev.cores[i]):
      // a malformed core must hold its slot as null, not shift every later core one slot down
      // and attribute its delta to the wrong core.
      const coreIndex = Number(defined(f[0]).slice(3));
      if (Number.isSafeInteger(coreIndex) && coreIndex <= MAX_CORE_INDEX) sample.cores[coreIndex] = cpuTimes(f.slice(1));
    } else if (f[0] === "ctxt") {
      const v = numField(f[1], NaN);
      // A context-switch count is a whole number: a fractional read is malformed, never a fraction of a switch.
      sample.ctxt = Number.isSafeInteger(v) && v >= 0 ? v : null;
    }
  }
  for (const line of s.get("meminfo") ?? []) {
    // The digit run must end the value: "1000.9 kB" is malformed, never a silently truncated 1000.
    const m = line.match(/^(\w+(?:\(\w+\))?):\s+(\d+)(?=\s|$)/);
    // A digit run past the float range overflows to Infinity, which numField's 0 fallback would
    // store as a fabricated "0 kB" total (displayed as a real zero, and a 0 denominator for shares):
    // the field is missing instead, like every other unmeasured counter.
    const v = m?.[1] && m[2] ? numField(m[2], NaN) : NaN;
    if (m?.[1] && Number.isFinite(v)) sample.mem[m[1]] = v;
  }
  for (const line of s.get("netdev") ?? []) {
    const m = line.match(/^\s*([^:\s]+):\s*(.*)$/);
    if (!m?.[1] || !m[2] || m[1] === "lo") continue;
    const f = m[2].trim().split(/\s+/).map((x) => numField(x));
    // Counters are whole and non-negative: a negative or fractional read is malformed, so
    // the interface is missing this sample. A line cut before field 11 (torn read) is missing
    // too: `f[8] ?? 0` would fabricate tx=0 and a spurious rate into the next whole sample.
    // Only the fields read below decide malformation: a fractional packet count the rates
    // never use must not drop a whole interface (its counters are kernel integers regardless).
    if (f.length < 12 || [f[0], f[2], f[3], f[8], f[10], f[11]].some((v) => v === undefined || !Number.isSafeInteger(v) || v < 0)) continue;
    const bad = (f[2] ?? 0) + (f[3] ?? 0) + (f[10] ?? 0) + (f[11] ?? 0);
    if (!Number.isFinite(bad)) continue; // four finite counters can still sum past the float range
    sample.net.set(replaceLoneSurrogates(m[1]).normalize("NFC"), { rx: f[0] ?? 0, tx: f[8] ?? 0, bad });
  }
  for (const line of s.get("diskstats") ?? []) {
    const f = line.trim().split(/\s+/);
    const name = f[2] ?? "";
    if (!name || VIRTUAL_DISK.test(name) || PARTITION.test(name)) continue;
    const readSectors = numField(f[5], NaN);
    const writtenSectors = numField(f[9], NaN);
    const busyMs = numField(f[12], NaN);
    // Sector and busy counters are whole and non-negative: a negative or fractional read is
    // malformed, so the disk is missing this sample.
    if (!Number.isSafeInteger(readSectors) || !Number.isSafeInteger(writtenSectors) || !Number.isSafeInteger(busyMs) || readSectors < 0 || writtenSectors < 0 || busyMs < 0) continue;
    const read = readSectors * SECTOR_BYTES;
    const written = writtenSectors * SECTOR_BYTES;
    if (!Number.isFinite(read) || !Number.isFinite(written)) continue; // a sector count past ~3.5e305 overflows the byte product
    sample.disk.set(replaceLoneSurrogates(name).normalize("NFC"), { read, written, busyMs });
  }
  // Newer kernels count a request on the drive and on its path; older ones leave the drive at zero.
  for (const name of sample.disk.keys()) {
    const drive = sample.disk.get(name.replace(NVME_PATH, "$1$2"));
    if (NVME_PATH.test(name) && drive && drive.read + drive.written > 0) sample.disk.delete(name);
  }
  // Same whole-count rule as meminfo: "inuse 19.9" is malformed, never a truncated 19.
  // Same overflow as meminfo: a digit run past the float range is missing, never a fabricated 0 sockets.
  const tcp = (file: string) => numField(s.get(file)?.find((l) => /^TCP6?:/.test(l))?.match(/inuse (\d+)(?=\s|$)/)?.[1], NaN);
  // The IPv6 file holds a listener on [::] and all it accepts, over IPv4 too. A kernel without IPv6 has no such file.
  const tcpInUse = tcp("sockstat") + (s.get("sockstat6")?.length ? tcp("sockstat6") : 0);
  if (Number.isFinite(tcpInUse)) sample.tcpInUse = tcpInUse;
  // /proc/net/snmp gives a line of names and a line of values per protocol.
  const [names, values] = (s.get("snmp") ?? []).map((l) => l.split(" "));
  const at = names?.indexOf("RetransSegs") ?? -1;
  if (at >= 0 && values?.[at] !== undefined) {
    const v = numField(values[at], NaN);
    // A retransmit count is a whole number too (the oom_kill rule): fractional reads are missing.
    sample.tcpRetrans = Number.isSafeInteger(v) && v >= 0 ? v : null;
  }
  const seen = new Set<string>();
  // BSD/macOS (and long-device GNU) `df` wraps a device name too long for its
  // column onto its own line, numbers on the next: a lone single-token line is
  // the first half of such a row, never a filesystem of its own — hold it as a
  // prefix for the next line so the row reads whole instead of dropping the
  // mount (and its disk alert) entirely. A lone token with no following line
  // (end of output) is simply never emitted, and a folded row must still pass
  // every field check below, so no fabricated row can result.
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
    // Sizes are non-negative whole KiB with used within size: a negative, fractional, or
    // over-full read is malformed, so the filesystem is missing this sample.
    if (!Number.isSafeInteger(sizeKiB) || !Number.isSafeInteger(usedKiB) || !Number.isSafeInteger(availKiB) || sizeKiB < 0 || usedKiB < 0 || usedKiB > sizeKiB) continue;
    // Mount/type are displayed remote text (fs rows, disk alerts): redact at parse, like
    // probe lines and journal agents, so a credential-shaped mount never reaches the page.
    sample.fs.push({ mount: redact(replaceLoneSurrogates(mount).normalize("NFC")), type: redact(replaceLoneSurrogates(type).normalize("NFC")), sizeKiB: usedKiB + availKiB, usedKiB });
  }
  const pids = s.get("pids");
  if (pids) {
    // Split in place: `line.split(" ")` plus a join reassembles the comm per process, and a
    // many-thousand-process machine pays that on every slow sample just to keep eight rows.
    const byPid = new Map<number, Proc>();
    let newest = 0;
    for (const line of pids) {
      // Five sequential field reads over [pos, next space): digit tokens scan in place
      // via `digitField` (no `slice`+`Number` per field); any token that is not a short
      // digit run keeps the strict-decimal parse, so `0x10` reads as the malformed
      // fallback 0 (never 16), an empty field (adjacent spaces) reads as 0 without
      // shifting later fields, and `1e3`, `-5` and over-safe-integer runs parse strictly.
      let pos = 0;
      let sp = line.indexOf(" ", pos);
      let end = sp < 0 ? line.length : sp;
      const pid = digitField(line, pos, end);
      pos = sp < 0 ? line.length : sp + 1;
      sp = line.indexOf(" ", pos); end = sp < 0 ? line.length : sp;
      const t1 = digitField(line, pos, end);
      pos = sp < 0 ? line.length : sp + 1;
      sp = line.indexOf(" ", pos); end = sp < 0 ? line.length : sp;
      const ticks = t1 + digitField(line, pos, end);
      pos = sp < 0 ? line.length : sp + 1;
      sp = line.indexOf(" ", pos); end = sp < 0 ? line.length : sp;
      const start = digitField(line, pos, end);
      pos = sp < 0 ? line.length : sp + 1;
      sp = line.indexOf(" ", pos); end = sp < 0 ? line.length : sp;
      const rssPages = digitField(line, pos, end);
      // The walk always emits six fields (`pid utime stime starttime rss comm`): a line
      // cut mid-fields has no comm slot to read, and the fields past the cut read as the
      // 0 fallback above — a torn row, dropped like every other malformed one. A line
      // ending exactly at rss (all five numeric fields whole, comm cut off) keeps its
      // row with an empty comm. `sp` here is the space after rss, or -1 at line end:
      // the comm slot exists only when the line ran past rss, so a cut before rss (the
      // last space is before it, not after) drops while a cut at rss keeps. Both read
      // `sp < 0`, so the cut-before-rss case is the one where the rss field itself never
      // started (`pos` at line end when it was read) — the only way the token is empty
      // at line end; a cut at rss leaves a non-empty token ending at line end.
      if (pos >= line.length) continue;
      pos = sp < 0 ? line.length : sp + 1;
      const comm = pos >= line.length ? "" : redact(replaceLoneSurrogates(line.slice(pos)).normalize("NFC"));
      // The pid is the row's identity (the kill guard trusts it): a negative, fractional, or
      // unsafe pid is a malformed row, dropped — never shown in `top` as a killable pid.
      // 0 and pids past the kill endpoint's cap (`PID_MAX` in src/pid.ts) are
      // refused there too, so they must not reach `top` as rows whose end button 400s.
      // Negative or fractional ticks/RSS are malformed counters: the row stays (its pid/start are
      // still the kill identity `busiest` reads), but `busiest` refuses a bad tick base, so a
      // negative-utime reading cannot fabricate a vast CPU share against the next sample; RSS
      // share there clamps.
      if (!Number.isSafeInteger(pid) || pid < 2 || pid > PID_MAX) continue;
      // Starttime is the kill guard's second half: the kill endpoint requires a non-negative
      // safe integer, so a row carrying any other start could never be ended from its button.
      if (!Number.isSafeInteger(start) || start < 0) continue;
      byPid.set(pid, { ticks, start, rssPages, comm });
      if (start > newest) newest = start;
    }
    // The walk lists the processes that make it, which started just now.
    sample.procs = { at: sample.uptime, now: Math.max(sample.uptime, newest / USER_HZ), byPid };
    // Per-process CPU cap: 100% per core this sample reported; no per-core lines leaves it uncapped.
    sample.top = busiest(sample.procs, prev?.procs ?? null, sample.mem.MemTotal, pageKiB && Number.isFinite(pageKiB) ? pageKiB : null, sample.cores.length ? sample.cores.length * 100 : Number.POSITIVE_INFINITY);
  }
  return sample;
}

/** One telemetry point sent to the browser. Rates are null on the first sample. Gauge fields carried through verbatim from `Sample` share its type via `Pick`, so the two cannot drift. */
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
 * `null`). A field is `null` when its read was missing or malformed: a rate over a zero
 * baseline would read as a real zero, so missing telemetry stays missing end to end.
 */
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
  const outside = ifaces.filter((i) => !STACKED_IFACE.test(i.name));
  const counted = outside.length ? outside : ifaces;
  // An interface that is new in this sample has no rate yet: a container that starts must not hide the others' errors.
  const bad = [...cur.net].flatMap(([name, v]) => { const before = prev?.net.get(name); return before ? [rate(v.bad, before.bad, dt)] : []; });
  const disks = [...cur.disk].map(([name, v]) => ({
    r: rate(v.read, prev?.disk.get(name)?.read, dt),
    w: rate(v.written, prev?.disk.get(name)?.written, dt),
    busy: rate(v.busyMs, prev?.disk.get(name)?.busyMs, dt),
  }));
  const m = cur.mem;
  const total = m.MemTotal ?? null;
  const avail = m.MemAvailable ?? null;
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
    memUsedKiB: total !== null && avail !== null && Number.isFinite(total - avail) && total - avail >= 0 ? total - avail : null,
    memCachedKiB: m.Cached ?? null,
    swapUsedKiB: m.SwapTotal !== undefined && m.SwapFree !== undefined && Number.isFinite(m.SwapTotal - m.SwapFree) && m.SwapTotal - m.SwapFree >= 0 ? m.SwapTotal - m.SwapFree : null,
    netRxBps: prev ? sum(counted.map((i) => i.rxBps)) : null,
    netTxBps: prev ? sum(counted.map((i) => i.txBps)) : null,
    ifaces,
    diskReadBps: prev ? sum(disks.map((x) => x.r)) : null,
    diskWriteBps: prev ? sum(disks.map((x) => x.w)) : null,
    // Loop max, not Math.max(...spread): spread can overflow the argument limit on a many-disk machine, and the map allocated an array just to read it.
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

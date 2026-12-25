/**
 * Argument helpers shared by the entry points: `src/server.ts` (through
 * `src/cli.ts`), `scripts/sbom.ts` and `scripts/compile.ts`. A leaf, so the
 * scripts do not load the server's config, history and Nomad modules for them.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Closest known flag for a mistyped one, by edit distance on the folded
 * spelling, or null when nothing is close: `--hlep`, `--verson` and `-v` (for
 * `-V`) name the flag that was meant.
 * The fold is the fleet search's (`src/log-search.ts`, `web/app.ts`) without
 * the invisible-character and lone-surrogate steps: NFC first, so an NFD
 * spelling costs no extra edit, then full case folding by upper and lower
 * twice, so `--VERſION` reads as `--version` (`toLowerCase` alone keeps the
 * long s; a dotted capital I folds to i plus a combining dot, never to a plain
 * i).
 */
export function suggestedFlag(arg: string, known: readonly string[] = ["--help", "--version", "--backup-history", "--verify-history", "-h", "-V"]): string | null {
  const fold = (s: string): string => s.normalize("NFC").toUpperCase().toLowerCase().toUpperCase().toLowerCase().replaceAll("ς", "σ");
  if (fold(arg) === "-v" && known.includes("-V")) return "-V";
  // Over code points: in UTF-16 units each astral character counts twice, and `--hep\u{1F600}`
  // would be too far from `--help` to be suggested.
  const distance = (a: string, b: string): number => {
    const ac = [...a];
    const bc = [...b];
    let prev = Array.from({ length: bc.length + 1 }, (_, i) => i);
    for (let i = 1; i <= ac.length; i++) {
      const cur = [i];
      for (let j = 1; j <= bc.length; j++) {
        const cost = ac[i - 1] === bc[j - 1] ? 0 : 1;
        cur.push(Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost));
      }
      prev = cur;
    }
    return prev[bc.length] ?? 99;
  };
  let best: string | null = null;
  let bestD = 99;
  for (const k of known) {
    const d = distance(fold(arg), fold(k));
    const limit = k.startsWith("--") ? Math.max(1, Math.floor(k.length / 3)) : 0;
    if (d <= limit && d < bestD) { best = k; bestD = d; }
  }
  return best;
}

/**
 * The user's argv with a leading `--` put back. Bun strips it before the script
 * sees process.argv (verified on the pinned Bun: `-- --flag` arrives as the
 * bare flag, and a bare `--` as no arguments, so a separator the parser refuses
 * would start the server). The kernel's command line still has it: when that is
 * readable and its tail equals the visible argv, the lost separator is
 * restored; otherwise the visible argv is returned unchanged.
 */
export function expandSeparator(rawCmdline: string[] | null, visible: string[]): string[] {
  if (rawCmdline === null) return visible;
  const tail = rawCmdline.slice(rawCmdline.length - visible.length);
  if (tail.length !== visible.length || tail.some((word, i) => word !== visible[i])) return visible;
  const before = rawCmdline[rawCmdline.length - visible.length - 1];
  if (before !== "--") return visible;
  return ["--", ...visible];
}

/** Kernel argv of this process where the platform exposes it (Linux `/proc/self/cmdline`, macOS `sysctl` `KERN_PROCARGS2`), else null. Empty words are dropped on both. */
export function rawArgv(): string[] | null {
  if (process.platform === "darwin") return darwinArgv();
  try {
    const parts = readFileSync(join("/proc", "self", "cmdline"), "utf8").split("\u0000").filter((part) => part !== "");
    return parts.length > 0 ? parts : null;
  } catch {
    return null;
  }
}

/**
 * macOS has no /proc: read this process's argv through `sysctl({CTL_KERN,
 * KERN_PROCARGS2, pid})`. The buffer is a native-endian int32 argc, the
 * NUL-terminated exec path, NUL padding, then argc NUL-terminated words
 * (environment follows and is never read). Any failure is null, as on Linux.
 */
function darwinArgv(): string[] | null {
  try {
    const lib = dlopen("/usr/lib/libSystem.B.dylib", {
      sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    });
    try {
      const mib = new Int32Array([1, 49, process.pid]); // CTL_KERN, KERN_PROCARGS2
      const size = new BigUint64Array(1);
      if (lib.symbols.sysctl(ptr(mib), 3, null, ptr(size), null, 0) !== 0 || size[0] === 0n) return null;
      const buf = new Uint8Array(Number(size[0]));
      if (lib.symbols.sysctl(ptr(mib), 3, ptr(buf), ptr(size), null, 0) !== 0) return null;
      const end = Math.min(buf.length, Number(size[0]));
      if (end < 4) return null;
      const argc = new DataView(buf.buffer).getInt32(0, true);
      let pos = 4;
      while (pos < end && buf[pos] !== 0) pos++; // exec path
      while (pos < end && buf[pos] === 0) pos++; // padding
      const words: string[] = [];
      const decoder = new TextDecoder();
      for (let i = 0; i < argc && pos < end; i++) {
        let stop = pos;
        while (stop < end && buf[stop] !== 0) stop++;
        if (stop === end) return null; // truncated word
        words.push(decoder.decode(buf.subarray(pos, stop)));
        pos = stop + 1;
      }
      if (words.length !== argc) return null;
      const parts = words.filter((word) => word !== "");
      return parts.length > 0 ? parts : null;
    } finally {
      lib.close();
    }
  } catch {
    return null;
  }
}

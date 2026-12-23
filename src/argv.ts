/**
 * Shared executable-argv helpers, as a leaf: kernel-separator recovery
 * (`expandSeparator`/`rawArgv`) and near-miss flag suggestion
 * (`suggestedFlag`) for the two shipped entry points (`src/server.ts` via
 * `src/cli.ts`, and `scripts/sbom.ts`). Keeping them out of `cli.ts` stops the
 * SBOM generator importing the server config/history graph (config -> history
 * sqlite, nomad) for two pure helpers, and stops it re-growing a weaker copy
 * of the suggestion fold.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Closest known flag for a mistyped one, by edit distance on the
 * case-folded spelling, or null when nothing is close. `--hlep`,
 * `--verson` and `-v` (for `-V`) each name the flag the operator meant
 * in the usage line instead of leaving a bare "unknown argument".
 * The fold is the fleet fold's (`src/log-search.ts`, `web/app.ts`), minus
 * the well-formed/lone-surrogate clean argv never needs: NFC first (an NFD
 * spelling of a flag folds like the NFC one instead of costing an extra
 * combining-mark edit), then full case folding via upper+lower twice (long
 * s and dotless i fold to s/i, so `--VERſION` reads as `--version`, where
 * bare `toLowerCase` left the long s; dotted capital I still folds to
 * i+combining dot, never plain i).
 */
export function suggestedFlag(arg: string, known: readonly string[] = ["--help", "--version", "--backup-history", "--verify-history", "-h", "-V"]): string | null {
  const fold = (s: string): string => s.normalize("NFC").toUpperCase().toLowerCase().toUpperCase().toLowerCase().replaceAll("ς", "σ");
  if (fold(arg) === "-v" && known.includes("-V")) return "-V";
  // Edit distance over code points, not UTF-16 units: an astral typo (`--hep\u{1F600}`,
  // `--versoin\u{1F600}`) is within the limit in code points, but each astral character
  // counts twice in units and pushed the distance past it, so the suggestion vanished.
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
 * Raw user argv, recovering a leading separator that Bun strips before the
 * script sees process.argv (verified on the pinned Bun: a leading separator
 * before a flag reaches the script as the bare flag, and a bare separator
 * as no arguments at all, so without this a separator the parser declares
 * unknown would silently serve). The kernel cmdline still carries the
 * untouched words, so when it exists and its tail matches the script-visible
 * argv exactly, a lost leading separator is restored. Every other form (no
 * kernel cmdline readable, tail differing) falls back to the visible argv
 * unchanged: no worse than before, never a guessed serve. The parser below
 * stays pure over its input; only the entry point expands argv through here.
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
    // Platform path join, not a hand-joined "/": on a host whose separator
    // differs the literal would name nothing and the separator recovery
    // above would silently never fire.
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

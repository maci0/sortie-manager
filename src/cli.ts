/* Executable-entry surface of bun src/server.ts: argv parsing, help/version text, the ready config line, last-resort global error capture. Extracted from src/server.ts so the entry reads top-down (startServer, then main) and CLI tests import the parser without booting the server module graph. */
import { codepoint } from "../codepoint.ts";
import { BIND_HOST, type Config } from "./config.ts";
import { errFields, logLine, logUnhandled } from "./log.ts";
import type { Schema } from "./sortie.ts";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Last-resort capture for escapes no handler claimed: structured line, then Bun's fatal exit. Production only (`main`); tests never install it. `now` is the injected wall clock, so an escape line stamps the same instant a replay fixes; the default keeps the real clock. */
export function installGlobalErrorCapture(now: () => number = () => Date.now()): void {
  process.on("unhandledRejection", (e: unknown) => {
    logUnhandled("unhandledRejection", e, now);
    process.exit(1);
  });
  process.on("uncaughtException", (e: Error) => {
    logUnhandled("uncaughtException", e, now);
    process.exit(1);
  });
}

/**
 * CLI surface of the one executable entry point (`bun src/server.ts` / `bun start`):
 * no subcommands, two flags beyond `--help`/`--version` (`--backup-history
 * <dest>` and `--verify-history <source>`, below); every setting is a
 * `SORTIE_MANAGER_*` environment variable (see `loadConfig`, `config.example`).
 *
 * Exit codes (declared map): 0 success (help, version, graceful SIGINT/SIGTERM
 * shutdown); 1 runtime failure (sortie missing or schema unreadable, port taken,
 * uncaught escape, second shutdown signal); 2 usage/config failure (unknown
 * argument, invalid `SORTIE_MANAGER_*` value). Diagnostics are JSON lines on
 * stderr (`logLine`); stdout carries only help/version text on those exits, and a
 * successful start prints the login link as a bare line on stderr (the one line
 * that bears the token; stdout stays clean of it). `--help` and `--version` read no configuration and spawn
 * no `sortie`: they work with a broken env and no sortie installed.
 *
 * Effects: read-only for `--help`/`--version`/`--verify-history`; `--backup-history` writes one
 * snapshot file and exits; serving is long-running and
 * idempotent to start (a second start refuses the taken port, exit 1).
 * `package.json` is the version source; it is read at runtime so `--version`
 * cannot drift from the manifest (`tests/release.test.ts` pins the manifest).
 */
export function packageVersion(): string {
  try {
    const pkg = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(import.meta.dir, "..", "package.json")))) as { version?: unknown };
    // A manifest that parses but carries no usable version is a broken
    // install, not an unknown one: name both spellings on stderr instead
    // of silently printing "unknown" as if the version were merely absent.
    if (!(typeof pkg.version === "string" && pkg.version)) {
      logLine("error", "package.json carries no usable version", { path: "package.json" });
      return "unknown";
    }
    return pkg.version;
  } catch (e) {
    // Name the read that failed: a bare "unknown" version gives the operator
    // no way to tell a renamed manifest from corrupt JSON or a permission
    // error without inspecting this source.
    logLine("error", "cannot read package.json version", { path: "package.json", ...errFields(e) });
    return "unknown";
  }
}

export const CLI_HELP = (version: string): string =>
  [
    `sortie-manager ${version} — browser cockpit for sortie (fleet, terminals, profiles)`,
    "",
    "Usage: bun src/server.ts [OPTIONS]",
    "       bun start [OPTIONS]        (same entry point, via package.json)",
    "",
    "The server binds 127.0.0.1 only. It takes no positional arguments; its sole",
    "subcommand-like modes are --backup-history/--verify-history below. Configuration is by environment variable only (no --config flag;",
    "Bun auto-loads .env files from the working directory, real environment wins).",
    "",
    "Options:",
    "  -h, --help       Print this help to stdout and exit 0",
    "  -V, --version    Print the version to stdout and exit 0",
    "  --backup-history <dest>",
    "                   Write a consistent, fsynced snapshot of the history",
    "                   database to absolute <dest> (must not exist, mode 0600)",
    "                   and exit 0 without serving or spawning sortie; needs",
    "                   SORTIE_MANAGER_HISTORY. See docs/recovery.md.",
    "  --verify-history <source>",
    "                   Read-only restore proof of absolute <source>: exit 0 iff",
    "                   the history file would open on restore (integrity, foreign",
    "                   keys, schema pin, privacy gate); exit 1 naming the first",
    "                   failure, without modifying it. No config consulted.",
    "",
    "Environment (SORTIE_MANAGER_*; unknown names abort startup, exit 2):",
    "  SORTIE_MANAGER_PORT            Port on 127.0.0.1 (default 7777, range 1..65535)",
    "  SORTIE_MANAGER_SORTIE          sortie executable: PATH name or absolute path (default sortie)",
    "  SORTIE_MANAGER_INTERVAL        Telemetry seconds per watched machine (default 2, range 1..60)",
    "  SORTIE_MANAGER_PROFILES_DIR    Custom profile scripts dir (default $XDG_CONFIG_HOME/sortie-manager/profiles)",
    "  SORTIE_MANAGER_MAX_MACHINES, SORTIE_MANAGER_MAX_TTL_SECONDS",
    "                                 Optional launch budgets (see config.example)",
    "  SORTIE_MANAGER_NOMAD           Absolute path to a Nomad catalog file (optional)",
    "  SORTIE_MANAGER_OTLP_TOKEN, SORTIE_MANAGER_HISTORY,",
    "  SORTIE_MANAGER_HISTORY_WATCH, SORTIE_MANAGER_ALERT_ROUTES",
    "                                 Optional ingest/history settings (see config.example, README)",
    "  XDG_CONFIG_HOME, HOME          Only relocate the default profiles dir (exact names)",
    "",
    "Exit codes: 0 ok/help/version/graceful shutdown · 1 runtime failure",
    "            (sortie missing, port taken) · 2 usage or config error.",
    "Logs are JSON lines on stderr; diagnostics never mix into stdout.",
    "Serving runs in the foreground until SIGINT/SIGTERM (exit 0); a second",
    "start on a taken port refuses, exit 1 (idempotent to start).",
    "",
    "Examples:",
    "  bun src/server.ts",
    "  SORTIE_MANAGER_PORT=8080 bun src/server.ts",
    "  SORTIE_MANAGER_HISTORY=/path/to/metrics.db bun src/server.ts --backup-history /path/to/snapshot.db",
    "  make demo        # serve the invented fleet without a real sortie",
    "",
  ].join("\n");

/** Result of parsing the server's argv, before any config is loaded. `usage` carries the full stderr line naming the offending argument (or the missing value), so the caller prints it plus help to stderr and exits 2. `backup` carries the validated snapshot destination of `--backup-history <dest>`. */
export type CliParse =
  | { kind: "run" }
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "backup-history"; dest: string }
  | { kind: "verify-history"; source: string }
  | { kind: "usage"; message: string };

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
export function suggestedFlag(arg: string): string | null {
  const known = ["--help", "--version", "--backup-history", "--verify-history", "-h", "-V"];
  const fold = (s: string): string => s.normalize("NFC").toUpperCase().toLowerCase().toUpperCase().toLowerCase().replaceAll("ς", "σ");
  if (fold(arg) === "-v") return "-V";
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

/** Kernel argv of this process where the platform exposes it, else null. */
export function rawArgv(): string[] | null {
  try {
    // Platform path join, not a hand-joined "/": on a host whose separator
    // differs the literal would name nothing and the separator recovery
    // above would silently never fire (macOS has no /proc at all, which the
    // catch already covers as null).
    const parts = readFileSync(join("/proc", "self", "cmdline"), "utf8").split("\u0000").filter((part) => part !== "");
    return parts.length > 0 ? parts : null;
  } catch {
    return null;
  }
}

export function parseCliArgs(args: string[]): CliParse {
  const arg = args[0];
  if (arg === undefined) return { kind: "run" };
  // Exactly one flag, nothing after it: `--help extra` is a usage error
  // (exit 2), not help exit 0, so scripts probing garbage fail loudly.
  // The usage line names the actual problem (unknown flag, trailing
  // garbage after a known flag, or a missing/invalid backup destination),
  // never the known flag itself as if it were unknown.
  if ((arg === "-h" || arg === "--help") && args.length === 1) return { kind: "help" };
  if ((arg === "-V" || arg === "--version") && args.length === 1) return { kind: "version" };
  if (arg === "-h" || arg === "--help" || arg === "-V" || arg === "--version") return { kind: "usage", message: `sortie-manager: ${arg} takes no other arguments` };
  // `=`-joined spellings name their flag instead of reading as unknown:
  // `--backup-history=<dest>` is one known flag in the wrong form, and
  // `--help=`/`--version=` are known boolean flags handed a value.
  if (arg.startsWith("--backup-history=")) return { kind: "usage", message: "sortie-manager: --backup-history takes a separate destination argument (not --backup-history=<dest>)" };
  if (arg.startsWith("--verify-history=")) return { kind: "usage", message: "sortie-manager: --verify-history takes a separate source argument (not --verify-history=<source>)" };
  if (arg.startsWith("--help=") || arg.startsWith("--version=")) return { kind: "usage", message: `sortie-manager: ${arg.slice(0, arg.indexOf("="))} takes no value` };
  if (arg === "--backup-history") {
    // Offline operator snapshot of the configured history database (see
    // docs/recovery.md): the only non-serving mode besides help/version,
    // so a cron backup can run in a separate process without a live
    // server. Exactly one absolute destination, nothing after it.
    const dest = args[1];
    if (dest === undefined || !isAbsolute(dest) || dest.includes("\u0000")) return { kind: "usage", message: "sortie-manager: --backup-history requires an absolute destination path" };
    if (args.length !== 2) return { kind: "usage", message: "sortie-manager: --backup-history takes exactly one destination path" };
    return { kind: "backup-history", dest };
  }
  if (arg === "--verify-history") {
    // Offline restore proof (docs/recovery.md): read-only check that a
    // snapshot (or the live DB) is exactly as restorable as the open
    // path would demand, without touching it. The scheduled job runs
    // this against the newest off-host copy so a copy that landed
    // unopenable alerts there, not at the next disaster. Exactly one
    // absolute source, nothing after it; no config is consulted, so the
    // proof runs even when the serving env is broken.
    const source = args[1];
    if (source === undefined || !isAbsolute(source) || source.includes("\u0000")) return { kind: "usage", message: "sortie-manager: --verify-history requires an absolute source path" };
    if (args.length !== 2) return { kind: "usage", message: "sortie-manager: --verify-history takes exactly one source path" };
    return { kind: "verify-history", source };
  }
  // `--` alone is not a separator here: the server takes no positional
  // arguments, so it is an unknown argument like any other, never a
  // silent serve. An empty argument names itself (a trailing space in a
  // script's word list), and a near-miss flag suggests the intended one.
  if (arg === "") return { kind: "usage", message: "sortie-manager: unknown argument: (empty)" };
  const hint = suggestedFlag(arg);
  return { kind: "usage", message: hint ? `sortie-manager: unknown argument: ${arg} (did you mean ${hint}?)` : `sortie-manager: unknown argument: ${arg}` };
}

/**
 * Effective-config fields for the `ready` line (secrets excluded: no session
 * token, no OTLP token, no Nomad token — only whether ingest is on).
 * Every optional logs explicitly (`null`/`false`), never by omission, so a
 * `.env` that silently dropped a setting reads differently from one that set it.
 */
export function readyFields(cfg: Config, port: number, schema: Schema): Record<string, string | number | boolean | null> {
  return {
    sortie_version: schema.version,
    profiles: schema.profiles.join(","),
    bindHost: BIND_HOST,
    port,
    sortie: cfg.sortie,
    intervalS: cfg.intervalS,
    profilesDir: cfg.profilesDir,
    launchLimitMachines: cfg.launchLimits?.maxMachines ?? null,
    launchLimitTtlSeconds: cfg.launchLimits?.maxTtlSeconds ?? null,
    history: cfg.history?.file ?? null,
    historyWatch: cfg.history ? cfg.history.watch.join(",") : null,
    alertRoutes: cfg.history ? [...cfg.history.routes].sort(codepoint).join(",") : null,
    nomadJobs: cfg.nomad ? cfg.nomad.jobs.map((j) => j.ID).join(",") : null,
    nomadManaged: cfg.nomad ? cfg.nomad.managed === true : null,
    // Port, transport and token-auth state — booleans only, never the token or any
    // path or key material: `nomadJobs`/`nomadManaged` alone left the ready line
    // unable to prove the operator's belief that Nomad runs on 4646 over pinned
    // HTTPS with an ACL token, the exact belief a stray `.env` used to falsify
    // silently (wrong port, plaintext downgrade, token dropped) downstream.
    nomadPort: cfg.nomad?.port ?? null,
    nomadTls: cfg.nomad ? cfg.nomad.tls !== undefined : null,
    nomadTokenAuth: cfg.nomad ? cfg.nomad.token !== undefined : null,
    otlpIngest: cfg.otlpToken !== undefined,
  };
}

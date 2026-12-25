/* Executable-entry surface of bun src/server.ts: argv parsing, help/version text, the ready config line, last-resort global error capture. Extracted from src/server.ts so the entry reads top-down (startServer, then main) and CLI tests import the parser without booting the server module graph. */
import { codepoint } from "../codepoint.ts";
import { suggestedFlag } from "./argv.ts";
import { BIND_HOST, type Config } from "./config.ts";
import { EMBEDDED_VERSION } from "./embedded.ts";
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
  // A closed stderr (`2>&1 | head`, a dead log collector) fails asynchronously, past `logLine`'s
  // catch: with no listener here EPIPE is itself an uncaught exception, and the next log line
  // would end the server through the capture above. Losing the lines is the intended outcome.
  process.stderr.on("error", () => {});
}

/**
 * CLI surface of the one executable entry point (`bun src/server.ts` / `bun start`):
 * no subcommands, two flags beyond `--help`/`--version` (`--backup-history
 * <dest>` and `--verify-history <source>`, below); every setting is a
 * `SORTIE_MANAGER_*` environment variable (see `loadConfig`, `config.example`).
 *
 * Exit codes (declared map): 0 success (help, version, graceful SIGINT/SIGTERM/SIGHUP
 * shutdown); 1 runtime failure (sortie missing or schema unreadable, port taken,
 * uncaught escape); 2 usage/config failure (unknown
 * argument, invalid `SORTIE_MANAGER_*` value). Diagnostics are JSON lines on
 * stderr (`logLine`); stdout carries help/version text or, on a successful start,
 * the login link, the one line that bears the token (`sortie manager` reads it
 * there). `--help` and `--version` read no configuration and spawn
 * no `sortie`: they work with a broken env and no sortie installed.
 *
 * Effects: read-only for `--help`/`--version`/`--verify-history`; `--backup-history` writes one
 * snapshot file and exits; serving is long-running and
 * idempotent to start (a second start refuses the taken port, exit 1).
 * `package.json` is the version source; it is read at runtime so `--version`
 * cannot drift from the manifest (`tests/release.test.ts` pins the manifest).
 */
export function packageVersion(): string {
  if (EMBEDDED_VERSION !== null) return EMBEDDED_VERSION;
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

/** Help text. `standalone` is the compiled binary (`make build`), which has neither `bun`, `package.json` nor `make` beside it. */
export const CLI_HELP = (version: string, standalone: boolean = EMBEDDED_VERSION !== null): string => {
  const command = standalone ? "sortie-manager" : "bun src/server.ts";
  return [
    `sortie-manager ${version}: browser cockpit for sortie (fleet, terminals, profiles)`,
    "",
    `Usage: ${command} [OPTIONS]`,
    ...(standalone ? [] : ["       bun start [OPTIONS]        (same entry point, via package.json)"]),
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
    "  XDG_CONFIG_HOME, HOME          Relocate the default profiles dir (exact names); sortie inherits both",
    "",
    "Exit codes: 0 ok/help/version/graceful shutdown · 1 runtime failure",
    "            (sortie missing, port taken) · 2 usage or config error.",
    "Logs are JSON lines on stderr; stdout carries only the login link.",
    "Serving runs in the foreground until SIGINT, SIGTERM or SIGHUP (exit 0;",
    "SIGHUP not under nohup). Launches in progress are rolled back by sortie",
    "0.33.1 and later.",
    "A second start on a taken port refuses, exit 1 (idempotent to start).",
    "",
    "Examples:",
    `  ${command}`,
    `  SORTIE_MANAGER_PORT=8080 ${command}`,
    `  SORTIE_MANAGER_HISTORY=/path/to/metrics.db ${command} --backup-history /path/to/snapshot.db`,
    ...(standalone ? [] : ["  make demo        # serve the invented fleet without a real sortie"]),
    "",
  ].join("\n");
};

/** Result of parsing the server's argv, before any config is loaded. `usage` carries the full stderr line naming the offending argument (or the missing value), so the caller prints it plus help to stderr and exits 2. `backup` carries the validated snapshot destination of `--backup-history <dest>`. */
export type CliParse =
  | { kind: "run" }
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "backup-history"; dest: string }
  | { kind: "verify-history"; source: string }
  | { kind: "usage"; message: string };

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

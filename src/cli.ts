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

/** What a file descriptor shows: `tty` adds the lines written for a person, `color` the escapes. A pipe gets neither, so scripts and `sortie manager` read the plain text. */
export type Screen = { tty: boolean; color: boolean };
export const screenOf = (tty: boolean, env: Record<string, string | undefined>): Screen => ({ tty, color: tty && !env["NO_COLOR"] && env["TERM"] !== "dumb" });
const PIPE: Screen = { tty: false, color: false };
const paint = (screen: Screen, sgr: string, text: string): string => (screen.color ? `\x1b[${sgr}m${text}\x1b[0m` : text);
const BOLD = "1";
/** Bright blue, the nearest of the terminal's own sixteen colors to the mark. */
const MARKED = "94";
const RED = "1;31";

const commandName = (standalone: boolean): string => (standalone ? "sortie-manager" : "bun src/server.ts");

/** Help text. `standalone` is the compiled binary (`make build`), which has neither `bun`, `package.json` nor `make` beside it. */
export const CLI_HELP = (version: string, standalone: boolean = EMBEDDED_VERSION !== null, screen: Screen = PIPE): string => {
  const command = commandName(standalone);
  const head = (t: string): string => paint(screen, BOLD, t);
  const name = (t: string): string => paint(screen, MARKED, t);
  return [
    head(`sortie-manager ${version}`),
    "Browser cockpit for sortie: fleet, terminals and profiles.",
    "",
    `${head("Usage:")} ${command} [OPTIONS]`,
    ...(standalone ? [] : ["       bun start [OPTIONS]        the same, through package.json"]),
    "",
    "Without an option it serves on 127.0.0.1 only and prints a sign-in link. It runs",
    "in the foreground until SIGINT, SIGTERM or SIGHUP. There are no positional",
    "arguments and no --config flag: settings are environment variables. Bun also",
    "loads .env files from the working directory; the real environment wins.",
    "",
    head("Options:"),
    `  ${name("-h, --help")}       Print this help and exit`,
    `  ${name("-V, --version")}    Print the version and exit`,
    `  ${name("--backup-history")} <dest>`,
    "                   Write a consistent, fsynced snapshot of the history database",
    "                   to absolute <dest> (must not exist, mode 0600) and exit.",
    "                   Needs SORTIE_MANAGER_HISTORY. Does not serve or start sortie.",
    `  ${name("--verify-history")} <source>`,
    "                   Check, read-only, that absolute <source> would open on",
    "                   restore: integrity, foreign keys, schema pin, privacy gate.",
    "                   Names the first failure and exits 1. Reads no settings.",
    "                   docs/recovery.md explains both.",
    "",
    `${head("Environment")} (an unknown SORTIE_MANAGER_* name stops startup):`,
    `  ${name("SORTIE_MANAGER_PORT")}             Port on 127.0.0.1, 1 to 65535. Default 7777`,
    `  ${name("SORTIE_MANAGER_SORTIE")}           Name on PATH or absolute path. Default sortie`,
    `  ${name("SORTIE_MANAGER_INTERVAL")}         Seconds between samples, 1 to 60. Default 2`,
    `  ${name("SORTIE_MANAGER_PROFILES_DIR")}     Your launch scripts. Default`,
    "                                  $XDG_CONFIG_HOME/sortie-manager/profiles",
    `  ${name("SORTIE_MANAGER_MAX_MACHINES")}     Most machines at a time`,
    `  ${name("SORTIE_MANAGER_MAX_TTL_SECONDS")}  Longest workload lifetime, also the default`,
    `  ${name("SORTIE_MANAGER_NOMAD")}            Absolute path of a Nomad job catalog`,
    `  ${name("SORTIE_MANAGER_OTLP_TOKEN")}       Bearer token that allows trace ingestion`,
    `  ${name("SORTIE_MANAGER_HISTORY")}          Absolute path of the metric history file`,
    `  ${name("SORTIE_MANAGER_HISTORY_WATCH")}    Session IDs to record, comma-separated`,
    `  ${name("SORTIE_MANAGER_ALERT_ROUTES")}     history, log or both`,
    `  ${name("XDG_CONFIG_HOME, HOME")}           Move the default profiles directory (exact`,
    "                                  names); sortie inherits both",
    "  config.example and README.md give the details.",
    "",
    head("Exit codes:"),
    "  0  help, version, or a stop by signal (SIGHUP is ignored under nohup)",
    "  1  runtime failure: sortie missing, port taken",
    "  2  usage or settings error",
    "",
    `${head("Output:")} the sign-in link is on stdout, the log on stderr as JSON lines.`,
    "Launches in progress at a stop are rolled back by sortie 0.33.1 and later.",
    "",
    head("Examples:"),
    `  ${command}`,
    `  SORTIE_MANAGER_PORT=8080 ${command}`,
    `  SORTIE_MANAGER_HISTORY=/path/to/metrics.db ${command} --backup-history /path/to/snapshot.db`,
    ...(standalone ? [] : ["  make demo        # serve the invented fleet without a real sortie"]),
    "",
  ].join("\n");
};

/** Answer to a wrong argument. A terminal gets the error and where to look, as the whole help would push the error out of sight. */
export const usageText = (message: string, version: string, screen: Screen = PIPE, standalone: boolean = EMBEDDED_VERSION !== null): string =>
  screen.tty ? `${paint(screen, RED, message)}\nAll options: ${commandName(standalone)} --help\n` : `${message}\n${CLI_HELP(version, standalone)}`;

/** The sign-in link. `sortie manager` reads the `open` line, as spelled here, from a pipe; a terminal gets the same line with what to know about it. */
export const signInText = (link: string, version: string, screen: Screen = PIPE): string => {
  const line = `open ${link}`;
  return screen.tty
    ? `\n${paint(screen, BOLD, `Sortie Manager ${version}`)}\nOpen this link to sign in:\n\n${paint(screen, MARKED, line)}\n\nIt gives a shell on every machine, so keep it private. It works until\nsortie-manager stops, for 7 days at most. Stop with Ctrl-C.\n\n`
    : `${line}\n`;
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

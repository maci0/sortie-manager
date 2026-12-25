import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defined } from "../defined.ts";
import { loadConfig } from "../src/config.ts";
import { MetricHistory, historyConfig } from "../src/history.ts";
import { expandSeparator } from "../src/argv.ts";
import { readArtifacts } from "../src/artifacts.ts";
import { CLI_HELP, installGlobalErrorCapture, parseCliArgs, readyFields, screenOf, signInText, usageText } from "../src/cli.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";
import { parseSchema } from "../src/sortie.ts";
import { splitFrames } from "../src/frames.ts";
import { collectOutput, GROUP_SPAWN, killGroup } from "../src/spawn.ts";
import { collectorScript, parseSample, toMetrics } from "../src/stats.ts";
import { termArgv } from "../src/termargv.ts";

const root = join(import.meta.dir, "..");
const serverTs = join(root, "src", "server.ts");
const pkgVersion = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;

type Run = { code: number; out: string; err: string };

async function run(argv: string[], env: Record<string, string> = {}): Promise<Run> {
  const proc = Bun.spawn(argv, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    cwd: root,
    env: { ...process.env, ...env },
    ...GROUP_SPAWN,
  });
  const { out, err, code } = await collectOutput(proc, { timeoutMs: 60_000, maxBytes: 1 << 20 });
  return { code: code ?? -1, out, err };
}

const bun = process.execPath;

test("parseCliArgs: help/version, --backup-history and --verify-history are the only flags; anything else is a named usage error", () => {
  expect(parseCliArgs([])).toEqual({ kind: "run" });
  expect(parseCliArgs(["--help"])).toEqual({ kind: "help" });
  expect(parseCliArgs(["-h"])).toEqual({ kind: "help" });
  expect(parseCliArgs(["--version"])).toEqual({ kind: "version" });
  expect(parseCliArgs(["-V"])).toEqual({ kind: "version" });
  // The usage line names the actual problem: the unknown flag itself, the
  // known flag carrying trailing garbage, or the missing/invalid backup
  // destination — never a known flag mislabelled as unknown.
  expect(parseCliArgs(["serve"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: serve" });
  expect(parseCliArgs(["--port=9999"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: --port=9999" });
  expect(parseCliArgs(["--", "--help"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: --" });
  expect(parseCliArgs(["--"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: --" });
  expect(parseCliArgs(["--backup-history", "/tmp/snapshot.db"])).toEqual({ kind: "backup-history", dest: "/tmp/snapshot.db" });
  // Missing, relative, NUL-bearing, or followed-by-garbage destinations are usage errors, never a vague serve.
  expect(parseCliArgs(["--backup-history"])).toEqual({ kind: "usage", message: "sortie-manager: --backup-history requires an absolute destination path" });
  expect(parseCliArgs(["--backup-history", "relative.db"])).toEqual({ kind: "usage", message: "sortie-manager: --backup-history requires an absolute destination path" });
  expect(parseCliArgs(["--backup-history", "/tmp/a.db\u0000x"])).toEqual({ kind: "usage", message: "sortie-manager: --backup-history requires an absolute destination path" });
  expect(parseCliArgs(["--backup-history", "/tmp/a.db", "extra"])).toEqual({ kind: "usage", message: "sortie-manager: --backup-history takes exactly one destination path" });
  expect(parseCliArgs(["--verify-history", "/tmp/snapshot.db"])).toEqual({ kind: "verify-history", source: "/tmp/snapshot.db" });
  expect(parseCliArgs(["--verify-history"])).toEqual({ kind: "usage", message: "sortie-manager: --verify-history requires an absolute source path" });
  expect(parseCliArgs(["--verify-history", "relative.db"])).toEqual({ kind: "usage", message: "sortie-manager: --verify-history requires an absolute source path" });
  expect(parseCliArgs(["--verify-history", "/tmp/a.db\u0000x"])).toEqual({ kind: "usage", message: "sortie-manager: --verify-history requires an absolute source path" });
  expect(parseCliArgs(["--verify-history", "/tmp/a.db", "extra"])).toEqual({ kind: "usage", message: "sortie-manager: --verify-history takes exactly one source path" });
  expect(parseCliArgs(["--verify-history=/tmp/snapshot.db"])).toEqual({ kind: "usage", message: "sortie-manager: --verify-history takes a separate source argument (not --verify-history=<source>)" });
  expect(parseCliArgs(["--verify-histori"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: --verify-histori (did you mean --verify-history?)" });
  // Trailing garbage after help/version is usage exit 2, never silent help/version exit 0.
  expect(parseCliArgs(["--help", "extra"])).toEqual({ kind: "usage", message: "sortie-manager: --help takes no other arguments" });
  expect(parseCliArgs(["--version", "extra"])).toEqual({ kind: "usage", message: "sortie-manager: --version takes no other arguments" });
  expect(parseCliArgs(["-h", "--version"])).toEqual({ kind: "usage", message: "sortie-manager: -h takes no other arguments" });
  // `=`-joined spellings name their flag: `--backup-history=<dest>` is a known
  // flag in the wrong form, `--help=`/`--version=` hand a boolean flag a value.
  expect(parseCliArgs(["--backup-history=/tmp/snapshot.db"])).toEqual({ kind: "usage", message: "sortie-manager: --backup-history takes a separate destination argument (not --backup-history=<dest>)" });
  expect(parseCliArgs(["--help=foo"])).toEqual({ kind: "usage", message: "sortie-manager: --help takes no value" });
  expect(parseCliArgs(["--version=foo"])).toEqual({ kind: "usage", message: "sortie-manager: --version takes no value" });
  // A near-miss flag names the intended one (case-folded edit distance,
  // `-v` for `-V`), an empty argument names itself, and a distant typo
  // gets no guess: exit stays 2, stdout stays empty, help rides stderr.
  expect(parseCliArgs(["--hlep"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: --hlep (did you mean --help?)" });
  expect(parseCliArgs(["--verson"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: --verson (did you mean --version?)" });
  expect(parseCliArgs(["-v"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: -v (did you mean -V?)" });
  expect(parseCliArgs(["--HELP"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: --HELP (did you mean --help?)" });
  // The suggestion fold is the fleet fold (NFC + full folding), not bare toLowerCase: long s
  // and dotless i fold to s/i, an NFD spelling folds like NFC, and dotted capital I never
  // folds to plain i (it still costs the extra combining-dot edit, within the limit here).
  expect(parseCliArgs(["--VER\u017fION"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: --VER\u017fION (did you mean --version?)" });
  expect(parseCliArgs(["--HE\u0131P"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: --HE\u0131P (did you mean --help?)" });
  expect(parseCliArgs(["--he\u0301lp"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: --he\u0301lp (did you mean --help?)" });
  expect(parseCliArgs(["--H\u0130P"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: --H\u0130P (did you mean --help?)" });
  expect(parseCliArgs(["--backup-histori"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: --backup-histori (did you mean --backup-history?)" });
  // Distance counts code points: an astral character is one edit, not two UTF-16 units,
  // so these spellings stay within the limit their ASCII twins meet.
  expect(parseCliArgs(["--hep\ud83d\ude00"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: --hep\ud83d\ude00 (did you mean --help?)" });
  expect(parseCliArgs(["--versoin\ud83d\ude00"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: --versoin\ud83d\ude00 (did you mean --version?)" });
  expect(parseCliArgs([""])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: (empty)" });
  expect(parseCliArgs(["--bogus"])).toEqual({ kind: "usage", message: "sortie-manager: unknown argument: --bogus" });
});

test("readyFields logs every optional explicitly and never a secret value", () => {
  const schema = parseSchema({ version: "9.9.9", commands: [
    { name: "run", args: [{ name: "--backend", enum: ["ssh"] }] },
    { name: "doctor", args: [{ name: "--profile", enum: ["gauntlet", "shell"] }] },
  ] });
  const base = loadConfig({ XDG_CONFIG_HOME: "/xdg" });
  const off = readyFields(base, 7777, schema);
  // Off optionals are present-but-null/false, never omitted: a log query or
  // eyeball must tell "budget unset" from "field never added" apart.
  expect(off).toMatchObject({
    port: 7777, sortie: "sortie", intervalS: 2,
    launchLimitMachines: null, launchLimitTtlSeconds: null,
    history: null, historyWatch: null, alertRoutes: null,
    nomadJobs: null, nomadManaged: null, nomadPort: null, nomadTls: null, nomadTokenAuth: null,
    otlpIngest: false,
  });
  const secretShape = "a".repeat(43);
  const on = readyFields(loadConfig({
    XDG_CONFIG_HOME: "/xdg",
    SORTIE_MANAGER_MAX_MACHINES: "7",
    SORTIE_MANAGER_MAX_TTL_SECONDS: "120",
    SORTIE_MANAGER_HISTORY: "/tmp/metrics.sqlite",
    SORTIE_MANAGER_HISTORY_WATCH: "20261211-122115",
    SORTIE_MANAGER_ALERT_ROUTES: "log,history",
    SORTIE_MANAGER_OTLP_TOKEN: secretShape,
  }), 8080, schema);
  expect(on).toMatchObject({
    port: 8080, launchLimitMachines: 7, launchLimitTtlSeconds: 120,
    history: "/tmp/metrics.sqlite", historyWatch: "20261211-122115",
    alertRoutes: "history,log", otlpIngest: true,
  });
  // Nomad reaches the ready line as port/transport/auth state only: enough to prove
  // what the operator configured (target port, TLS on/off, token auth on/off) from
  // the startup log, and never the token itself or a credential path. The token
  // catalog loads only at 0600 (see tests/nomad.test.ts), so the fixture does too.
  const nomadDir = mkdtempSync(join(tmpdir(), "manager-ready-nomad-"));
  try {
    const nomadPath = join(nomadDir, "jobs.json");
    const nomadToken = "ready-line-nomad-token-must-never-appear";
    writeFileSync(nomadPath, JSON.stringify({ port: 4650, token: nomadToken, jobs: [{ ID: "demo" }] }), { mode: 0o600 });
    const withNomad = readyFields(loadConfig({ XDG_CONFIG_HOME: "/xdg", SORTIE_MANAGER_NOMAD: nomadPath }), 7777, schema);
    expect(withNomad).toMatchObject({ nomadJobs: "demo", nomadManaged: false, nomadPort: 4650, nomadTls: false, nomadTokenAuth: true });
    expect(JSON.stringify(withNomad)).not.toContain(nomadToken);
    expect(JSON.stringify(withNomad)).not.toContain(nomadPath);
  } finally { rmSync(nomadDir, { recursive: true, force: true }); }
  // No secret value rides the ready line: not the OTLP token, not a session token shape.
  expect(JSON.stringify({ off, on })).not.toContain(secretShape);
});

const freePort = () => new Promise<number>((resolve) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); }); });

test("`sortie manager` finds the login link on stdout, and its repeated interrupts let the cleanup finish", async () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-as-sortie-"));
  const port = await freePort();
  const proc = Bun.spawn([bun, "src/server.ts"], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe", cwd: root, ...GROUP_SPAWN,
    env: { ...process.env, SORTIE_MANAGER_PROFILES_DIR: join(dir, "profiles"), SORTIE_MANAGER_SORTIE: join(root, "tests", "fixtures", "fake-sortie"), SORTIE_MANAGER_PORT: String(port) },
  });
  try {
    const err = new Response(proc.stderr).text();
    const reader = proc.stdout.getReader();
    let out = "";
    while (!out.includes("\n")) {
      const { done, value } = await reader.read();
      if (done) break;
      out += new TextDecoder().decode(value);
    }
    // The expression in sortie's internal/cli/manager.go; it opens the first line that matches.
    const link = /^open http:\/\/127\.0\.0\.1:[0-9]{1,5}\/login#([A-Za-z0-9_-]+)$/.exec(out.trimEnd());
    expect(link).not.toBeNull();
    // Ctrl-C reaches the server from the terminal and from sortie. The second one used to end it mid-cleanup.
    while (proc.exitCode === null && proc.signalCode === null) { proc.kill("SIGINT"); await Bun.sleep(0); }
    expect({ code: await proc.exited, signal: proc.signalCode }).toEqual({ code: 0, signal: null });
    expect(await err).toContain('"msg":"shutdown signal"');
    expect(await err).not.toContain(defined(link?.[1]));
  } finally { proc.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

/** A server started by `sh -c <before>; exec …`, up to its ready line. */
async function upServer(dir: string, before: string) {
  const proc = Bun.spawn(["sh", "-c", `${before} exec "$0" src/server.ts`, bun], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe", cwd: root, ...GROUP_SPAWN,
    env: { ...process.env, SORTIE_MANAGER_PROFILES_DIR: join(dir, "profiles"), SORTIE_MANAGER_SORTIE: join(root, "tests", "fixtures", "fake-sortie"), SORTIE_MANAGER_PORT: String(await freePort()) },
  });
  const err = new Response(proc.stderr).text();
  await proc.stdout.getReader().read();
  return { proc, err };
}

test("closing the terminal window stops the server like Ctrl-C, unless nohup asked to go on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-hangup-"));
  const [plain, kept] = await Promise.all([upServer(dir, ""), upServer(dir, 'trap "" HUP;')]);
  try {
    for (const { proc } of [plain, kept]) proc.kill("SIGHUP");
    expect({ code: await plain.proc.exited, signal: plain.proc.signalCode }).toEqual({ code: 0, signal: null });
    expect(await plain.err).toContain('"signal":"SIGHUP"');
    kept.proc.kill("SIGTERM");
    expect(await kept.proc.exited).toBe(0);
    expect(await kept.err).toContain('"signal":"SIGTERM"');
    expect(await kept.err).not.toContain('"signal":"SIGHUP"');
  } finally {
    for (const { proc } of [plain, kept]) proc.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a port this user may not listen on is a bind failure too", async () => {
  if (process.platform !== "linux" || process.getuid?.() === 0 || Number(readFileSync("/proc/sys/net/ipv4/ip_unprivileged_port_start", "utf8")) <= 80) return;
  const dir = mkdtempSync(join(tmpdir(), "manager-bind-denied-"));
  try {
    const r = await run([bun, serverTs], {
      SORTIE_MANAGER_HISTORY: join(dir, "metrics.db"),
      SORTIE_MANAGER_PROFILES_DIR: join(dir, "profiles"),
      SORTIE_MANAGER_SORTIE: join(root, "tests", "fixtures", "fake-sortie"),
      SORTIE_MANAGER_PORT: "80",
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain('"msg":"cannot bind"');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a corrupt history database at startup is named as a history open failure, not a bind failure", async () => {
  // `MetricHistory` opens after `Bun.serve` inside `startServer`, so its throw used
  // to reach main's catch as `cannot bind` with the configured port — sending the
  // operator to free a port that was never taken while the real cause (a corrupt
  // or wrongly-permissioned DB file) sat unmentioned. The bind case keeps its label.
  const dir = mkdtempSync(join(tmpdir(), "manager-history-startup-"));
  const db = join(dir, "metrics.db");
  try {
    writeFileSync(db, "not a sqlite database");
    chmodSync(db, 0o600);
    const r = await run([bun, serverTs], {
      SORTIE_MANAGER_HISTORY: db,
      SORTIE_MANAGER_PROFILES_DIR: join(dir, "profiles"),
      SORTIE_MANAGER_SORTIE: join(root, "tests", "fixtures", "fake-sortie"),
      SORTIE_MANAGER_PORT: "17777",
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain('"msg":"cannot open history database"');
    expect(r.err).toContain(db);
    expect(r.err).not.toContain('"msg":"cannot bind"');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a taken port with history configured is a bind failure, not a history failure", async () => {
  // `startServer` binds before opening history, so a taken port reaches main's
  // catch with history merely configured. Labelling it `cannot open history
  // database` sent the operator to inspect a healthy DB while the port stayed
  // taken; the bind case must win on the error's own EADDRINUSE shape.
  const dir = mkdtempSync(join(tmpdir(), "manager-bind-history-"));
  const blocker = createServer();
  try {
    const port = await new Promise<number>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve((blocker.address() as { port: number }).port)));
    const r = await run([bun, serverTs], {
      SORTIE_MANAGER_HISTORY: join(dir, "metrics.db"),
      SORTIE_MANAGER_PROFILES_DIR: join(dir, "profiles"),
      SORTIE_MANAGER_SORTIE: join(root, "tests", "fixtures", "fake-sortie"),
      SORTIE_MANAGER_PORT: String(port),
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain('"msg":"cannot bind"');
    expect(r.err).toContain(`"port":${port}`);
    expect(r.err).not.toContain('"msg":"cannot open history database"');
  } finally {
    blocker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("server --help exits 0 on stdout with empty stderr, reading no config", async () => {
  const r = await run([bun, serverTs, "--help"]);
  expect(r.code).toBe(0);
  expect(r.err).toBe("");
  expect(r.out).toContain("Usage: bun src/server.ts");
  expect(r.out).toContain("--help");
  expect(r.out).toContain("--version");
  expect(r.out).toContain("SORTIE_MANAGER_PORT");
  expect(r.out).toContain("Exit codes");
  // The history flags require absolute paths, so help must say so in prose,
  // not only in the (exit 2) rejection the wrong spelling earns.
  expect(r.out).toContain("absolute <dest>");
  expect(r.out).toContain("absolute <source>");
  // A broken env must not change help: no config load, no sortie spawn.
  const bad = await run([bun, serverTs, "--help"], { SORTIE_MANAGER_PORT: "notanint", SORTIE_MANAGER_PROT: "9999" });
  expect(bad.code).toBe(0);
  expect(bad.err).toBe("");
  expect(bad.out).toContain("Usage: bun src/server.ts");
});

test("help names the command that runs this copy: the standalone binary has no bun, package.json or make", () => {
  const standalone = CLI_HELP("1.2.3", true);
  expect(standalone).toContain("\nUsage: sortie-manager [OPTIONS]\n\n");
  expect(standalone).toContain("\n  SORTIE_MANAGER_PORT=8080 sortie-manager\n");
  expect(standalone).toContain(" sortie-manager --backup-history /path/to/snapshot.db\n");
  expect(standalone).not.toMatch(/src\/server\.ts|bun start|make demo/);
  // Everything else is the same text in both.
  const source = CLI_HELP("1.2.3");
  const shared = source.split("\n").filter((l) => !/^ {7}bun start|^ {2}make demo/.test(l)).join("\n");
  expect(shared.replaceAll("bun src/server.ts", "sortie-manager")).toBe(standalone);
});

test("a terminal gets color and notes, a pipe the same bytes as ever", () => {
  const plain = (s: string) => Bun.stripANSI(s);
  const pipe = screenOf(false, { TERM: "xterm" });
  const color = screenOf(true, { TERM: "xterm" });
  expect(pipe).toEqual({ tty: false, color: false });
  expect(color).toEqual({ tty: true, color: true });
  expect(screenOf(true, { TERM: "dumb" })).toEqual({ tty: true, color: false });
  expect(screenOf(true, { NO_COLOR: "1" })).toEqual({ tty: true, color: false });
  expect(screenOf(true, { NO_COLOR: "" })).toEqual({ tty: true, color: true });
  const link = "http://127.0.0.1:7777/login#abc";
  expect(signInText(link, "1.2.3", pipe)).toBe(`open ${link}\n`);
  for (const screen of [color, screenOf(true, { NO_COLOR: "1" })]) {
    const shown = signInText(link, "1.2.3", screen);
    expect(plain(shown).split("\n")).toContain(`open ${link}`);
    expect(shown.split("abc")).toHaveLength(2);
    expect(shown.includes("\x1b")).toBe(screen.color);
  }
  const help = CLI_HELP("1.2.3", false, color);
  expect(help).toContain("\x1b[");
  expect(plain(help)).toBe(CLI_HELP("1.2.3", false, pipe));
  for (const line of CLI_HELP("1.2.3").split("\n")) if (!line.includes("/path/to/")) expect(line.length, line).toBeLessThanOrEqual(80);
  // A pipe gets the whole help after the error, a terminal the way to it.
  expect(usageText("sortie-manager: bad", "1.2.3", pipe, false)).toBe(`sortie-manager: bad\n${CLI_HELP("1.2.3", false)}`);
  expect(plain(usageText("sortie-manager: bad", "1.2.3", color, false))).toBe("sortie-manager: bad\nAll options: bun src/server.ts --help\n");
});

test("server --version prints the package.json version on stdout, exit 0", async () => {
  for (const flag of ["--version", "-V"]) {
    const r = await run([bun, serverTs, flag]);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.out).toBe(`sortie-manager ${pkgVersion}\n`);
  }
});

test("server usage errors name the actual problem, exit 2 on stderr with help, nothing on stdout", async () => {
  // A known flag with trailing garbage and a backup flag missing/invalid
  // its destination each name themselves; neither is mislabelled
  // "unknown argument: --help" / "unknown argument: --backup-history".
  for (const [args, line] of [
    [[serverTs, "--help", "extra"], "sortie-manager: --help takes no other arguments"],
    [[serverTs, "--backup-history"], "sortie-manager: --backup-history requires an absolute destination path"],
    [[serverTs, "--backup-history", "relative.db"], "sortie-manager: --backup-history requires an absolute destination path"],
  ] as const) {
    const r = await run([bun, ...args]);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toContain(line);
    expect(r.err).toContain("Usage: bun src/server.ts");
    expect(r.err).not.toContain("unknown argument: --help");
  }
});

test("server unknown argument exits 2, help on stderr, nothing on stdout", async () => {
  const r = await run([bun, serverTs, "bogus-arg"]);
  expect(r.code).toBe(2);
  expect(r.out).toBe("");
  expect(r.err).toContain("unknown argument: bogus-arg");
  expect(r.err).toContain("Usage: bun src/server.ts");
  // Usage wins over a broken env too: no config error masks the argument error.
  const bad = await run([bun, serverTs, "--port=9999"], { SORTIE_MANAGER_PORT: "notanint" });
  expect(bad.code).toBe(2);
  expect(bad.out).toBe("");
  expect(bad.err).toContain("unknown argument: --port=9999");
});

test("expandSeparator restores only a stripped leading separator the kernel cmdline proves", () => {
  // Bun strips one leading separator before the script sees argv, so the
  // visible tail alone cannot tell a bare flag from the separated spelling.
  // The recovery trusts the kernel words only when the visible argv is
  // their exact tail; anything else falls back unchanged.
  expect(expandSeparator(null, ["--help"])).toEqual(["--help"]);
  expect(expandSeparator(["bun", "server.ts"], [])).toEqual([]);
  expect(expandSeparator(["bun", "server.ts", "--"], [])).toEqual(["--"]);
  expect(expandSeparator(["bun", "server.ts", "--", "--help"], ["--help"])).toEqual(["--", "--help"]);
  expect(expandSeparator(["bun", "server.ts", "--", "x"], ["x"])).toEqual(["--", "x"]);
  expect(expandSeparator(["bun", "server.ts", "--help"], ["--help"])).toEqual(["--help"]);
  expect(expandSeparator(["bun", "run", "server.ts", "--", "--help"], ["--help"])).toEqual(["--", "--help"]);
  // A tail that does not match (a wrapper consumed words) never guesses.
  expect(expandSeparator(["bun", "server.ts", "--", "other"], ["--help"])).toEqual(["--help"]);
  expect(expandSeparator(["bun", "server.ts"], ["--help"])).toEqual(["--help"]);
  // A separator the script itself received (not stripped) is kept once.
  expect(expandSeparator(["bun", "server.ts", "x", "--", "y"], ["x", "--", "y"])).toEqual(["x", "--", "y"]);
});

test("server separator forms exit 2 instead of serving, and never reach help or the backup mode", async () => {
  // End to end through Bun: the runtime strips the separator, so only the
  // kernel-cmdline recovery keeps the declared unknown-argument contract.
  for (const argv of [["--"], ["--", "--help"], ["--", "--version"], ["--", "--backup-history", "/tmp/x.db"]]) {
    const r = await run([bun, serverTs, ...argv]);
    expect(r.code, argv.join(" ")).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toContain("unknown argument: --");
  }
  const bareHelp = await run([bun, serverTs, "--help"]);
  expect(bareHelp.code).toBe(0);
  expect(bareHelp.out).toContain("Usage: bun src/server.ts");
});

test("sbom separator forms exit 2 and write nothing", async () => {
  const sbom = join(root, "scripts", "sbom.ts");
  const dir = mkdtempSync(join(tmpdir(), "manager-sbom-separator-"));
  try {
    const out = join(dir, "out.json");
    for (const argv of [["--", out], ["--", "--help"], ["--"]]) {
      const r = await run([bun, sbom, ...argv]);
      expect(r.code, argv.join(" ")).toBe(2);
      expect(r.out).toBe("");
      expect(r.err).toContain("unknown argument: --");
      expect(existsSync(out), argv.join(" ")).toBe(false);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("server invalid config still exits 2 with the JSON log on stderr (no stdout mixing)", async () => {
  const r = await run([bun, serverTs], { SORTIE_MANAGER_PORT: "notanint" });
  expect(r.code).toBe(2);
  expect(r.out).toBe("");
  const line = JSON.parse(r.err.trim().split("\n").pop() ?? "{}") as { level?: string; msg?: string };
  expect(line.level).toBe("error");
  expect(line.msg).toBe("invalid configuration");
});

test("demo-sortie and fake-sortie: help/version exit 0 on stdout; usage exits 2 with one structured stderr object", async () => {
  const demo = join(root, "scripts", "demo-sortie");
  const fake = join(root, "tests", "fixtures", "fake-sortie");
  for (const script of [demo, fake]) {
    for (const flag of ["--help", "-h"]) {
      const r = await run([script, flag]);
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
      expect(r.out).toContain("Usage:");
      expect(r.out).toContain("--version");
    }
    for (const flag of ["--version", "-V"]) {
      const r = await run([script, flag]);
      expect(r.code).toBe(0);
      expect(r.err).toBe("");
      expect(r.out.trim()).not.toBe("");
    }
    for (const args of [["bogus"], ["-o", "json", "bogus"], [], ["--help", "extra"], ["--version", "extra"], ["-o", "json", "--help", "extra"]]) {
      const r = await run([script, ...args]);
      expect(r.code).toBe(2);
      expect(r.out).toBe("");
      const last = r.err.trim().split("\n").pop() ?? "";
      const obj = JSON.parse(last) as { error?: { kind?: string; message?: string } };
      expect(obj.error?.kind).toBe("usage");
      expect(typeof obj.error?.message).toBe("string");
    }
  }
  // Missing subcommand arguments are usage (exit 2, named in the one
  // structured stderr object), never a remote miss on an empty/false id:
  // scripts must tell "typed it wrong" from "no such session" (exit 1).
  for (const args of [["status"], ["pull"], ["history"], ["history", "20261101-090000", "extra"], ["rm"], ["rm", "--force"], ["ssh"], ["attach"], ["logs"], ["logs", "20261101-090000", "extra"]]) {
    const r = await run([demo, ...args]);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    const obj = JSON.parse(r.err.trim().split("\n").pop() ?? "{}") as { error?: { kind?: string; message?: string } };
    expect(obj.error?.kind).toBe("usage");
    expect(obj.error?.message).toContain(args[0] ?? "");
  }
  const bogus = await run([demo, "bogus"]);
  expect(bogus.code).toBe(2);
  expect((JSON.parse(bogus.err.trim().split("\n").pop() ?? "{}") as { error?: { message?: string } }).error?.message).toContain("unexpected command: bogus");
  // Fake history/status usage is the same structured object, never a silent exit 2.
  for (const args of [["history", "wrong"], ["status"]]) {
    const r = await run([fake, ...args]);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect((JSON.parse(r.err.trim().split("\n").pop() ?? "{}") as { error?: { kind?: string } }).error?.kind).toBe("usage");
  }
  // Demo env/session failures keep the one structured stderr object (not_found exit 1, usage exit 2).
  const badEnv = await run([demo, "-o", "json", "schema"], { DEMO_FLEET_SIZE: "9999" });
  expect(badEnv.code).toBe(2);
  expect(badEnv.out).toBe("");
  expect((JSON.parse(badEnv.err.trim().split("\n").pop() ?? "{}") as { error?: { kind?: string } }).error?.kind).toBe("usage");
  const badId = await run([demo, "-o", "json", "status", "nosuch"]);
  expect(badId.code).toBe(1);
  expect(badId.out).toBe("");
  expect((JSON.parse(badId.err.trim().split("\n").pop() ?? "{}") as { error?: { kind?: string } }).error?.kind).toBe("not_found");
});

test("sbom and browser harness: help/version exit 0 on stdout before reading files; unknown args exit 2 on stderr", async () => {
  const sbom = join(root, "scripts", "sbom.ts");
  for (const flag of ["--help", "-h"]) {
    const r = await run([bun, sbom, flag]);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.out).toContain("Usage:");
    expect(r.out).toContain("--version");
  }
  for (const flag of ["--version", "-V"]) {
    const r = await run([bun, sbom, flag]);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.out.trim()).not.toBe("");
  }
  for (const args of [["--bogus"], ["--help", "extra"], ["a.json", "b.json"]]) {
    const r = await run([bun, sbom, ...args]);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toContain("Usage:");
  }
  // The harness parses argv before importing playwright, so help works with no driver installed.
  // python3 is a gate prerequisite (`check-tools`), not optional: name it here so a
  // bare `bun test` without the make gate fails naming the tool, not a raw spawn throw.
  if (!Bun.which("python3")) throw new Error("test prerequisite missing from PATH: python3 (install python3; see README)");
  const harness = join(root, "tests", "browser", "run.py");
  const py = await run(["python3", harness, "--help"]);
  expect(py.code).toBe(0);
  expect(py.err).toBe("");
  expect(py.out).toContain("Usage:");
  const badPy = await run(["python3", harness, "--bogus"]);
  expect(badPy.code).toBe(2);
  expect(badPy.out).toBe("");
  expect(badPy.err).toContain("unknown argument: --bogus");
  const knownPy = await run(["python3", harness, "--version", "extra"]);
  expect(knownPy.code).toBe(2);
  expect(knownPy.err).toContain("browser-e2e: --version takes no other arguments");
  expect(knownPy.err).not.toContain("unknown argument: --version");
  // A bare no-args run on a Python without playwright (clean clone, no uv
  // resolve) names `make test-browser` on stderr exit 1, not a traceback.
  // Only probe it when bare python3 lacks the driver: with playwright present
  // a bare run proceeds to the real walkthrough, which this suite must not start.
  const driverProbe = await run(["python3", "-c", "import playwright"]);
  if (driverProbe.code !== 0) {
    const barePy = await run(["python3", harness]);
    expect(barePy.code).toBe(1);
    expect(barePy.err).toContain("playwright is not installed for this Python");
    expect(barePy.err).toContain("make test-browser");
    expect(barePy.err).not.toContain("Traceback");
    expect(barePy.out).toBe("");
  }
  // SBOM usage names the actual problem, and an unwritable output is a
  // clean one-line exit 1, never a stack trace naming host paths/source.
  const knownFlag = await run([bun, sbom, "--help", "extra"]);
  expect(knownFlag.err).toContain("sbom: --help takes no other arguments");
  expect(knownFlag.err).not.toContain("unknown argument: --help");
  const secondPos = await run([bun, sbom, "a.json", "b.json"]);
  expect(secondPos.err).toContain("sbom: unexpected argument: b.json");
  // An unknown flag with trailing garbage names the flag, not the second
  // argument (previously `--bogus extra` blamed `extra`); `=`-joined
  // help/version name the flag handed a value, like the server parser.
  const unknownFirst = await run([bun, sbom, "--bogus", "extra"]);
  expect(unknownFirst.code).toBe(2);
  expect(unknownFirst.err).toContain("sbom: unknown argument: --bogus");
  expect(unknownFirst.err).not.toContain("unexpected argument: extra");
  const eqHelp = await run([bun, sbom, "--help=foo"]);
  expect(eqHelp.code).toBe(2);
  expect(eqHelp.err).toContain("sbom: --help takes no value");
  expect(eqHelp.err).not.toContain("unknown argument: --help");
  // An empty output is usage (exit 2, named), not a runtime write failure
  // against an empty path (exit 1), like the server's empty destination.
  const emptyOut = await run([bun, sbom, ""]);
  expect(emptyOut.code).toBe(2);
  expect(emptyOut.out).toBe("");
  expect(emptyOut.err).toContain("sbom: output path must not be empty");
  expect(emptyOut.err).not.toContain("cannot write");
  // Harness `--help=`/`--version=` name the flag handed a value, like the
  // server and sbom parsers, not "unknown argument".
  for (const [flag, name] of [["--help=foo", "--help"], ["--version=", "--version"]] as const) {
    const eq = await run(["python3", harness, flag]);
    expect(eq.code).toBe(2);
    expect(eq.err).toContain(`browser-e2e: ${name} takes no value`);
    expect(eq.err).not.toContain(`unknown argument: ${name}`);
  }
  const unknownEq = await run(["python3", harness, "--bogus=1"]);
  expect(unknownEq.code).toBe(2);
  expect(unknownEq.err).toContain("browser-e2e: unknown argument: --bogus=1");
  // Near-miss flags suggest the intended one on sbom and the harness too
  // (same parser behaviour as the server), and an empty harness argument
  // names itself instead of printing a blank after the colon.
  for (const [argv, line] of [
    [[bun, sbom, "--hlep"], "sbom: unknown argument: --hlep (did you mean --help?)"],
    [[bun, sbom, "-v"], "sbom: unknown argument: -v (did you mean -V?)"],
    [["python3", harness, "--verson"], "browser-e2e: unknown argument: --verson (did you mean --version?)"],
    [["python3", harness, ""], "browser-e2e: unknown argument: (empty)"],
  ] as const) {
    const r = await run([...argv]);
    expect(r.code, argv.join(" ")).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toContain(line);
  }
  const unwritable = await run([bun, sbom, join(root, "no-such-dir", "out.json")]);
  expect(unwritable.code).toBe(1);
  expect(unwritable.out).toBe("");
  expect(unwritable.err).toContain("sbom: cannot write");
  expect(unwritable.err).not.toContain("sbom.ts:");
  expect(unwritable.err).not.toContain("Bun v");
});

test("demo/fake stand-ins: unknown commands suggest the intended spelling; fake ssh missing args and demo rm trailing garbage are usage exit 2", async () => {
  // The server, sbom and browser-harness parsers already name a near-miss
  // (`--hlep` -> `--help`, `-v` -> `-V`); the sortie stand-ins fell through
  // to a bare "unexpected command" with no hint. Their structured error
  // now carries the same parenthetical (still one JSON object, last
  // stderr line), and a distant typo still gets no guess.
  const demo = join(root, "scripts", "demo-sortie");
  const fake = join(root, "tests", "fixtures", "fake-sortie");
  for (const [script, name, cases] of [
    [demo, "demo-sortie", [["shema", "schema"], ["statu", "status"], ["histori", "history"], ["--hlep", "--help"], ["--verson", "--version"], ["--HELP", "--help"], ["-v", "-V"]]],
    [fake, "fake-sortie", [["nomadx", "nomad"], ["--verson", "--version"], ["-v", "-V"]]],
  ] as const) {
    for (const [typo, intended] of cases) {
      const r = await run([script, "-o", "json", typo]);
      expect(r.code, `${name} ${typo}`).toBe(2);
      expect(r.out).toBe("");
      const obj = JSON.parse(r.err.trim().split("\n").pop() ?? "{}") as { error?: { kind?: string; message?: string } };
      expect(obj.error?.kind).toBe("usage");
      expect(obj.error?.message).toContain(`unexpected command: ${typo} (did you mean ${intended}?)`);
    }
    const far = await run([script, "-o", "json", "bogus"]);
    expect(far.code).toBe(2);
    const farObj = JSON.parse(far.err.trim().split("\n").pop() ?? "{}") as { error?: { message?: string } };
    expect(farObj.error?.message).toContain("unexpected command: bogus (try --help)");
    expect(farObj.error?.message).not.toContain("did you mean");
  }
  // The echoed typo is JSON-escaped: a quote or backslash in it cannot
  // break the one structured stderr object scripts parse.
  const quoted = await run([demo, "-o", "json", 'bog"us']);
  expect(quoted.code).toBe(2);
  expect((JSON.parse(quoted.err.trim().split("\n").pop() ?? "{}") as { error?: { message?: string } }).error?.message).toContain('bog"us');
  // Fake `ssh` with no id/script used to fall through to its ssh-style
  // connect failure (exit 255): typed-wrong now reads usage exit 2 with
  // the structured object, while a well-formed call to an unknown id
  // keeps the connect failure (255, plain stderr).
  for (const args of [["ssh"], ["ssh", "onlyid"]]) {
    const r = await run([fake, "-o", "json", ...args]);
    expect(r.code, `fake ${args.join(" ")}`).toBe(2);
    expect(r.out).toBe("");
    expect((JSON.parse(r.err.trim().split("\n").pop() ?? "{}") as { error?: { kind?: string; message?: string } }).error?.message).toContain("ssh requires a session id and a remote command");
  }
  const connect = await run([fake, "-o", "json", "ssh", "nosuchid", "true"]);
  expect(connect.code).toBe(255);
  // Demo `rm` takes `[--force] [--] <id>` exactly (the server's release
  // spelling): trailing garbage is usage exit 2 naming rm, never a remote
  // miss on the last word, and an unknown flag is not silently swallowed.
  for (const args of [["rm"], ["rm", "--force"], ["rm", "20261101-090000", "extra"], ["rm", "--bogus", "20261101-090000"], ["rm", "--", "--force"]]) {
    const r = await run([demo, "-o", "json", ...args]);
    expect(r.code, `demo ${args.join(" ")}`).toBe(2);
    expect(r.out).toBe("");
    const obj = JSON.parse(r.err.trim().split("\n").pop() ?? "{}") as { error?: { kind?: string; message?: string } };
    expect(obj.error?.kind).toBe("usage");
    expect(obj.error?.message).toContain("rm requires exactly one session id");
  }
  for (const args of [["rm", "20261101-090000"], ["rm", "--", "20261101-090000"], ["rm", "--force", "--", "20261101-090000"]]) {
    const r = await run([demo, "-o", "json", ...args]);
    expect(r.code, `demo ${args.join(" ")}`).toBe(0);
    expect(JSON.parse(r.out) as { removed?: string[] }).toEqual({ removed: ["20261101-090000"] });
  }
  const missing = await run([demo, "-o", "json", "rm", "nosuchid"]);
  expect(missing.code).toBe(1);
  expect((JSON.parse(missing.err.trim().split("\n").pop() ?? "{}") as { error?: { kind?: string } }).error?.kind).toBe("not_found");
});

test("demo-sortie answers with the fields and values real sortie prints", async () => {
  // Shapes from sortie's internal/cli (output.go, inspect.go, history.go, doctor.go).
  // The cockpit shows `run`, the pulled ref names and the error kind as received.
  const demo = join(root, "scripts", "demo-sortie");
  // Eight machines is the smallest mixed fleet holding every state read below.
  const env = { DEMO_NOW: "1796996400", DEMO_FLEET_SIZE: "8" };
  const answer = async (...args: string[]): Promise<unknown> => {
    const r = await run([demo, "-o", "json", ...args], env);
    expect(r.code, args.join(" ")).toBe(0);
    return JSON.parse(r.out);
  };
  const id = "20261101-090000";
  const about = { id, backend: "grok", profile: "gauntlet" };
  expect(await answer("status", id)).toEqual({ ...about, name: null, labels: [], repo: "acme/ledger", branch: "main", machine: "running", machine_error: null, run: "running", resumed: false });
  expect(await answer("pull", id)).toEqual({ id, refs: [{ ref: `sortie-${id}/review-1`, subject: "review: fix retry backoff" }, { ref: `sortie-${id}/review-2`, subject: "review: pin rounding" }] });
  expect(await answer("history", id)).toEqual({ items: [{ ...about, time: "2026-12-11T11:40:00Z", action: "started", exit_code: null }] });
  expect(await answer("doctor", "--backend=ssh")).toMatchObject({ backend: "ssh", ok: true });
  expect(((await answer("ls")) as { items: unknown[] }).items[0]).toMatchObject({ ...about, name: null, labels: [] });
  // `run` is the workload's state, not a second copy of the machine's.
  for (const [other, machine, state] of [
    ["20261101-093006", "running", /^exited 0$/],
    ["20261101-091503", "stopped", /^unknown \(.+\)$/],
    ["20261101-092505", "failed", /^unknown \(.+\)$/],
    ["20261101-093507", "unknown", /^unknown \(.+\)$/]
  ] as const) {
    const s = (await answer("status", other)) as { machine: string; machine_error: string | null; run: string };
    expect(s.machine).toBe(machine);
    expect(s.run, machine).toMatch(state);
    expect(s.machine_error === null, `${machine} names its cause only when unknown`).toBe(machine !== "unknown");
  }
});

test("demo-sortie answers the session count, every terminal and the artifacts it lists", async () => {
  // A visitor of `make demo` got the raw usage JSON in Attach, Logs, Shell, Session shell, Kernel log and
  // a commit's diff, 502 for each listed artifact, and 503 for a launch with SORTIE_MANAGER_MAX_MACHINES.
  const demo = join(root, "scripts", "demo-sortie");
  const env = { DEMO_NOW: "1796996400", DEMO_FLEET_SIZE: "10" }; // the smallest fleet with a shell-profile machine
  const [id, shell] = ["20261101-090000", "20261101-094509"];
  const info = await run([demo, "-o", "json", "info"], env);
  expect(JSON.parse(info.out)).toMatchObject({ sessions: 10, version: "0.36.0" });
  expect(JSON.parse((await run([demo, "-o", "json", "status", shell], env)).out)).toMatchObject({ profile: "shell", machine: "running", run: "disabled" });
  const terminal = (kind: string, on = id, mode: string | null = null): Promise<Run> => run([demo, ...defined(termArgv(kind, on, mode))], env);
  for (const [kind, mode, text] of [["attach", null, "reviews finished"], ["logs", null, "reviews finished"], ["dmesg", null, "Linux version"], ["show", "91aa03d", "test: pin rounding of negative ledger entries"], ["components", "check", "running v1.60.0"]] as const) {
    const r = await terminal(kind, id, mode);
    expect(r.code, kind).toBe(0);
    expect(r.out, kind).toContain(text);
  }
  // No real shell opens on the visitor's own machine: one plain line and exit 1, as the desktop answers.
  for (const [kind, on] of [["shell", id], ["session-shell", id], ["attach", shell]] as const) {
    expect(await terminal(kind, on), kind).toEqual({ code: 1, out: "", err: "sortie: the demo fleet has no shell to open\n" });
  }
  expect(await terminal("logs", shell)).toEqual({ code: 1, out: "", err: "sortie: this session runs no profile, so it has no log\n" });
  const artifacts = (query: string) => readArtifacts(id, new URLSearchParams(query), async (script, input) => {
    const proc = Bun.spawn([demo, "ssh", "--", id, script], { stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env }, ...GROUP_SPAWN });
    const { out, code } = await collectOutput(proc, { timeoutMs: 60_000, maxBytes: 1 << 20 });
    return { out, code: code ?? -1 };
  });
  const listed = await artifacts("");
  if (!("entries" in listed)) throw new Error("the demo lists no artifacts");
  expect(listed.entries.map((e) => e.path)).toEqual(["demo-notes.txt", "logs/demo.log"]);
  for (const { path, size } of listed.entries) {
    const file = await artifacts(`mode=download&path=${encodeURIComponent(path)}`);
    expect("bytes" in file && file.bytes.length, path).toBe(size);
    expect(await artifacts(`mode=preview&path=${encodeURIComponent(path)}`)).toMatchObject({ truncated: false });
  }
  expect(await artifacts("mode=preview&path=other.txt")).toMatchObject({ status: 404 });
});

test("demo-sortie's processes keep their start time, so the page lists all five", async () => {
  const dir = mkdtempSync(join(tmpdir(), "demo-stream-"));
  writeFileSync(join(dir, "sleep"), "#!/bin/sh\n", { mode: 0o755 }); // two frames without the wait between them
  const proc = Bun.spawn([join(root, "scripts", "demo-sortie"), "ssh", "--", "20261101-090000", collectorScript(2)], {
    stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}`, DEMO_NOW: "1796996400", DEMO_SEED: "42" }, ...GROUP_SPAWN,
  });
  try {
    let text = "";
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) {
      text += decoder.decode(chunk, { stream: true });
      if (splitFrames(text).frames.length > 2) break; // info, then two samples
    }
    const [, one, two] = splitFrames(text).frames;
    const first = defined(parseSample(defined(one), null, 4));
    expect(toMetrics(defined(parseSample(defined(two), first, 4)), first).top.map((p) => p.comm)).toEqual(["pytest", "cargo", "node", "gauntlet", "microagent"]);
  } finally {
    killGroup(proc);
    await proc.exited;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("demo-sortie and fake-sortie: no-argument commands reject trailing garbage; -o names its format; doctor takes only its flags", async () => {
  // `schema|ls|prune extra` and `ls --help` silently succeeded exit 0, and a
  // bare/`-o text`/`-ojson` fell through to "unexpected command: -o", so a
  // script could not tell typed-wrong (usage exit 2) from a real answer.
  // Doctor accepts only the server's `--backend=<v>`/`--profile=<v>` (its
  // schema enums), never a swallowed positional; fake `status a b` likewise.
  const demo = join(root, "scripts", "demo-sortie");
  const fake = join(root, "tests", "fixtures", "fake-sortie");
  for (const [script, name] of [[demo, "demo-sortie"], [fake, "fake-sortie"]] as const) {
    for (const args of [["schema", "extra"], ["ls", "extra"], ["ls", "--help"], ["prune", "extra"], ["doctor", "extra"], ["doctor", "--bogus"], ["doctor", "--backend="], ["doctor", "--profile="], ["--help=foo"], ["--version=1"], ["-o"], ["-o", "text", "ls"], ["-ojson", "ls"]]) {
      const r = await run([script, ...args]);
      expect(r.code, `${name} ${args.join(" ")}`).toBe(2);
      expect(r.out).toBe("");
      const obj = JSON.parse(r.err.trim().split("\n").pop() ?? "{}") as { error?: { kind?: string; message?: string } };
      expect(obj.error?.kind).toBe("usage");
      expect(obj.error?.message).toContain(name);
    }
    // Doctor's declared flags still run their command (fake doctor: exit 1
    // failed-check report on stdout, the documented doctor outcome).
    const ok = await run([script, "-o", "json", "doctor", "--backend=grok", "--profile=gauntlet"]);
    expect(ok.code, `${name} doctor flags`).toBe(script === demo ? 0 : 1);
    expect(ok.out).toContain(`"ok":${script === demo ? "true" : "false"}`);
    // The `-o json` form still runs every no-argument command.
    for (const cmd of ["schema", "ls", "prune"]) {
      const r = await run([script, "-o", "json", cmd]);
      expect(r.code, `${name} -o json ${cmd}`).toBe(0);
      expect(r.err).toBe("");
    }
  }
  // Fake `nomad` answers only the server's exact `nomad start`; a bare verb,
  // an unknown verb, or a trailing argument is usage, never `{}` exit 0.
  for (const args of [["nomad"], ["nomad", "bogus"], ["nomad", "start", "extra"]]) {
    const r = await run([fake, "-o", "json", ...args]);
    expect(r.code, `fake ${args.join(" ")}`).toBe(2);
    expect(r.out).toBe("");
    expect((JSON.parse(r.err.trim().split("\n").pop() ?? "{}") as { error?: { kind?: string } }).error?.kind).toBe("usage");
  }
  const started = await run([fake, "-o", "json", "nomad", "start"]);
  expect(started.code).toBe(1);
  expect((JSON.parse(started.err.trim().split("\n").pop() ?? "{}") as { error?: { kind?: string } }).error?.kind).toBe("internal");
  const statusExtra = await run([fake, "-o", "json", "status", "20261211-122115", "extra"]);
  expect(statusExtra.code).toBe(2);
  expect((JSON.parse(statusExtra.err.trim().split("\n").pop() ?? "{}") as { error?: { message?: string } }).error?.message).toContain("status requires exactly one session id");
});

test("server, sbom, demo/fake stand-ins and the browser harness survive a closed pipe: declared exit codes, no write-error trace", async () => {
  // `--help | head -c0` (reader already gone): Bun reported EPIPE from
  // process.stdout.write asynchronously as an uncaught stack trace with
  // exit 1, so a successful help/version read as a runtime failure. The
  // CLI writes now go through synchronous writeSync swallowing EPIPE only.
  // Spawn through a python3 helper that closes the pipe read end and execs
  // the target with the write end as stdout (python3 is already a named
  // prerequisite above); stderr stays a pipe this test reads.
  if (!Bun.which("python3")) throw new Error("test prerequisite missing from PATH: python3 (install python3; see README)");
  const helper = "import os,sys\nr,w=os.pipe();os.close(r)\nos.dup2(w,1);os.close(w)\nos.execvp(sys.argv[1],sys.argv[1:])\n";
  const closedStdout = async (argv: string[]): Promise<Run> => {
    const proc = Bun.spawn(["python3", "-c", helper, ...argv], {
      stdin: "ignore", stdout: "pipe", stderr: "pipe", cwd: root,
      env: { ...process.env }, ...GROUP_SPAWN,
    });
    const { out, err, code } = await collectOutput(proc, { timeoutMs: 60_000, maxBytes: 1 << 20 });
    return { code: code ?? -1, out, err };
  };
  for (const [argv, code] of [
    [[bun, serverTs, "--help"], 0],
    [[bun, serverTs, "--version"], 0],
    [[bun, join(root, "scripts", "sbom.ts"), "--help"], 0],
    [[bun, join(root, "scripts", "sbom.ts"), "--version"], 0],
    // The bash stand-ins and the python harness shared the same defect class
    // (bash printf write-error exit 1; python BrokenPipeError exit 120): a
    // successful help/version the reader stopped reading read as failure.
    [[join(root, "scripts", "demo-sortie"), "--help"], 0],
    [[join(root, "scripts", "demo-sortie"), "--version"], 0],
    [[join(root, "tests", "fixtures", "fake-sortie"), "--help"], 0],
    [[join(root, "tests", "fixtures", "fake-sortie"), "--version"], 0],
    [["python3", join(root, "tests", "browser", "run.py"), "--help"], 0],
    [["python3", join(root, "tests", "browser", "run.py"), "--version"], 0],
  ] as const) {
    const r = await closedStdout([...argv]);
    expect(r.code, argv.join(" ")).toBe(code);
    expect(r.err).not.toContain("EPIPE");
    expect(r.err).not.toContain("BrokenPipe");
    expect(r.err).not.toContain("write error");
    expect(r.err).not.toContain("Bun v");
  }
  // The mirror defect on stderr: a usage error whose reader is already
  // gone must still exit 2 (the bash stand-ins died by SIGPIPE, -13, which
  // scripts read as neither the declared usage code nor a runtime one).
  const helperErr = "import os,sys\nr,w=os.pipe();os.close(r)\nos.dup2(w,2);os.close(w)\nos.execvp(sys.argv[1],sys.argv[1:])\n";
  const closedStderr = async (argv: string[]): Promise<Run> => {
    const proc = Bun.spawn(["python3", "-c", helperErr, ...argv], {
      stdin: "ignore", stdout: "pipe", stderr: "pipe", cwd: root,
      env: { ...process.env }, ...GROUP_SPAWN,
    });
    const { out, err, code } = await collectOutput(proc, { timeoutMs: 60_000, maxBytes: 1 << 20 });
    return { code: code ?? -1, out, err };
  };
  for (const [argv, code] of [
    [[bun, serverTs, "--bogus"], 2],
    [[bun, join(root, "scripts", "sbom.ts"), "--bogus"], 2],
    [[join(root, "scripts", "demo-sortie"), "--bogus"], 2],
    [[join(root, "scripts", "demo-sortie"), "schema", "extra"], 2],
    [[join(root, "tests", "fixtures", "fake-sortie"), "--bogus"], 2],
    [[join(root, "tests", "fixtures", "fake-sortie"), "status", "--bogus"], 2],
    [["python3", join(root, "tests", "browser", "run.py"), "--bogus"], 2],
  ] as const) {
    const r = await closedStderr([...argv]);
    expect(r.code, argv.join(" ")).toBe(code);
    expect(r.out).toBe("");
  }
  // The sbom success line is the same write: a closed pipe still exits 0
  // and still writes the inventory file.
  const dir = mkdtempSync(join(tmpdir(), "manager-sbom-epipe-"));
  try {
    const out = join(dir, "out.json");
    const r = await closedStdout([bun, join(root, "scripts", "sbom.ts"), out]);
    expect(r.code).toBe(0);
    expect(r.err).not.toContain("EPIPE");
    expect(existsSync(out)).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("tests/browser/sortie resolves the demo fleet however it is invoked, never from cwd", async () => {
  // The browser fixture execs scripts/demo-sortie for every call it does not answer itself.
  // Its old `${0%/*}` resolution handed back the bare name under PATH lookup (no slash in $0)
  // and a cwd-relative path otherwise, so the fall-through died with "No such file or
  // directory" whenever the fixture was not spawned by absolute path from the repo root —
  // the one spelling tests/browser/server.ts happens to use. Spawn it each other way bun
  // test can: bare name on PATH from a foreign cwd, and by relative path from this root.
  const fixture = join(root, "tests", "browser", "sortie");
  expect(existsSync(fixture)).toBe(true);
  const dir = mkdtempSync(join(tmpdir(), "manager-browser-sortie-"));
  try {
    const byPath = await run([fixture, "-o", "json", "schema"]);
    expect(byPath.code).toBe(0);
    expect((JSON.parse(byPath.out) as { version?: string }).version).toBe("0.36.0");
    const bare = await run(["sortie", "-o", "json", "ls"], { PATH: `${join(root, "tests", "browser")}:${process.env.PATH ?? ""}` });
    expect(bare.code).toBe(0);
    // Exact demo fleet: a bare >0 passed while the fixture exec'd a shrinking
    // or substituted fleet; these six ids are the contract the browser tests read.
    expect((JSON.parse(bare.out) as { items?: { id?: unknown }[] }).items?.map((i) => i.id)).toEqual(["20261101-090000", "20261101-091500", "20261101-093000", "20261101-094500", "20261101-100000", "20261101-101500"]);
    const relative = await run(["./tests/browser/sortie", "-o", "json", "history", "20261101-090000"]);
    expect(relative.code).toBe(0);
    expect((JSON.parse(relative.out) as { items?: unknown[] }).items?.length).toBe(1);
    // A symlink to the fixture from a foreign directory must reach the fleet through the
    // link target, not exec a demo-sortie beside the link (the pre-fix `${0%/*}` did).
    const link = join(dir, "sortie-link");
    symlinkSync(fixture, link);
    const viaLink = await run([link, "-o", "json", "ls"]);
    expect(viaLink.code).toBe(0);
    expect(viaLink.err).toBe("");
    expect((JSON.parse(viaLink.out) as { items?: { id?: unknown }[] }).items?.map((i) => i.id)).toEqual((JSON.parse(bare.out) as { items?: { id?: unknown }[] }).items?.map((i) => i.id));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("demo-sortie and fake-sortie keep -o json success on stdout exit 0", async () => {
  const demo = join(root, "scripts", "demo-sortie");
  const fake = join(root, "tests", "fixtures", "fake-sortie");
  const d = await run([demo, "-o", "json", "schema"]);
  expect(d.code).toBe(0);
  expect(d.err).toBe("");
  expect((JSON.parse(d.out) as { version?: string }).version).toBe("0.36.0");
  const f = await run([fake, "-o", "json", "schema"]);
  expect(f.code).toBe(0);
  expect(f.err).toBe("");
  expect((JSON.parse(f.out) as { version?: string }).version).toBe("9.9.9");
});

test("server --backup-history writes a restorable snapshot without serving or spawning sortie", async () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-backup-cli-"));
  try {
    const dbPath = join(dir, "metrics.db");
    const dest = join(dir, "snapshot.db");
    const cfg = historyConfig(dbPath, undefined, undefined);
    if (!cfg) throw new Error("history config missing");
    const store = new MetricHistory(cfg, () => {});
    store.close();
    // Offline snapshot: a broken SORTIE (absent from PATH here) must not matter — no sortie spawn, no listener.
    const env = { ...process.env, SORTIE_MANAGER_HISTORY: dbPath, SORTIE_MANAGER_SORTIE: join(dir, "no-such-sortie") };
    const r = await run([bun, serverTs, "--backup-history", dest], env);
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
    expect(existsSync(dest)).toBe(true);
    expect(statSync(dest).mode & 0o777).toBe(0o600);
    const restored = new MetricHistory({ ...cfg, file: dest }, () => {});
    try {
      expect(restored.read({ ids: [], range: 3600000, field: "cpu", workload: null, alerts: false }, Date.now())).toMatchObject({ sessions: [] });
    } finally { restored.close(); }
    // Refuse-overwrite is the silent-failure guard a cron job alerts on: exit 1, named on stderr.
    const again = await run([bun, serverTs, "--backup-history", dest], env);
    expect(again.code).toBe(1);
    expect(again.out).toBe("");
    expect(again.err).toContain("history backup failed");
    // Unconfigured history is a config error (exit 2), never a silent empty snapshot.
    const unset = await run([bun, serverTs, "--backup-history", join(dir, "other.db")], { ...process.env, SORTIE_MANAGER_HISTORY: "" });
    expect(unset.code).toBe(2);
    expect(unset.err).toContain("SORTIE_MANAGER_HISTORY is not set");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("server --verify-history proves a snapshot restorable read-only, and refuses unrestorable ones without touching them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-verify-cli-"));
  try {
    const dbPath = join(dir, "metrics.db");
    const dest = join(dir, "snapshot.db");
    const cfg = historyConfig(dbPath, undefined, undefined);
    if (!cfg) throw new Error("history config missing");
    const store = new MetricHistory(cfg, () => {});
    store.backup(dest);
    store.close();
    const before = readFileSync(dest);
    // A broken env must not matter: verify runs before loadConfig and
    // spawns no sortie, so even a bogus SORTIE_MANAGER_HISTORY cannot
    // turn a passing proof into a config exit.
    const ok = await run([bun, serverTs, "--verify-history", dest], {
      ...process.env, SORTIE_MANAGER_HISTORY: join(dir, "nope.db"), SORTIE_MANAGER_SORTIE: join(dir, "no-such-sortie"),
    });
    expect(ok.code).toBe(0);
    expect(ok.out).toBe("");
    expect(ok.err).toContain("history verify ok");
    // Read-only proof: main-file bytes untouched. SQLite may still mint
    // empty WAL sidecars on a readonly open of a WAL-mode file (SQLite
    // needs -shm to read a hot WAL); a zero-byte pair carrying no frames
    // is not a write, and the restore open would checkpoint them anyway.
    expect(readFileSync(dest).equals(before)).toBe(true);
    if (existsSync(`${dest}-wal`)) expect(statSync(`${dest}-wal`).size).toBe(0);
    // Missing source: exit 1 naming it, creating nothing (unlike a real
    // open, which would initialize a fresh empty database there).
    const missing = join(dir, "nope.db");
    const miss = await run([bun, serverTs, "--verify-history", missing]);
    expect(miss.code).toBe(1);
    expect(miss.out).toBe("");
    expect(miss.err).toContain("history verify failed");
    expect(miss.err).toContain(missing);
    expect(existsSync(missing)).toBe(false);
    // Loose mode fails the privacy gate at verify time, not at restore.
    const loose = join(dir, "loose.db");
    const looseStore = new MetricHistory(cfg, () => {});
    looseStore.backup(loose);
    looseStore.close();
    chmodSync(loose, 0o644);
    const looseRun = await run([bun, serverTs, "--verify-history", loose]);
    expect(looseRun.code).toBe(1);
    expect(looseRun.err).toContain("private, user-owned");
    chmodSync(loose, 0o600);
    // A foreign-key orphan passes quick_check but is unrestorable: the
    // proof must refuse it (exit 1) and leave the bytes alone.
    const { Database } = await import("bun:sqlite");
    const raw = new Database(loose);
    raw.exec("PRAGMA foreign_keys = OFF");
    raw.query("INSERT INTO history_workload VALUES ('20261211-122115', 1800000000000, 'orphan', 1, 1)").run();
    raw.close();
    const orphanBytes = readFileSync(loose);
    const orphan = await run([bun, serverTs, "--verify-history", loose]);
    expect(orphan.code).toBe(1);
    expect(orphan.err).toContain("foreign key");
    expect(readFileSync(loose).equals(orphanBytes)).toBe(true);
    // And the open path refuses the same file (a snapshot this build
    // would not open must never verify).
    expect(() => new MetricHistory({ ...cfg, file: loose }, () => {})).toThrow("foreign key");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("server --backup-history refuses a missing source instead of snapshotting a fresh empty database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-backup-missing-"));
  try {
    const missing = join(dir, "nope.sqlite");
    const dest = join(dir, "snap.sqlite");
    const r = await run([bun, serverTs, "--backup-history", dest], { ...process.env, SORTIE_MANAGER_HISTORY: missing });
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toContain("history backup source does not exist");
    expect(r.err).toContain(missing);
    expect(existsSync(dest)).toBe(false);
    expect(existsSync(missing)).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("server --backup-history refuses an empty (zero-byte) source instead of snapshotting a fresh database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "manager-backup-empty-"));
  try {
    const empty = join(dir, "metrics.db");
    writeFileSync(empty, "", { mode: 0o600 });
    const dest = join(dir, "snap.sqlite");
    const r = await run([bun, serverTs, "--backup-history", dest], { ...process.env, SORTIE_MANAGER_HISTORY: empty });
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toContain("history backup source is empty");
    expect(r.err).toContain(empty);
    expect(existsSync(dest)).toBe(false);
    expect(statSync(empty).size).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("sbom reads its inputs as fatal BOM-tolerant UTF-8, not lossy utf8 with the BOM kept", () => {
  // `readFileSync(..., "utf8")` kept a BOM as U+FEFF, so JSON.parse died on an
  // editor-saved package.json, and silently replaced invalid bytes in bun.lock.
  // Every sibling JSON boundary (nomad catalog, server version reads) already
  // names the fatal BOM-tolerant decoder; the SBOM generator now shares it.
  const src = readFileSync(join(root, "scripts", "sbom.ts"), "utf8");
  expect(src).toContain('new TextDecoder("utf-8", { fatal: true })');
  expect(src).not.toContain(
    'readFileSync(join(root, p), "utf8")',
  );
});

test("demo-sortie iso() fails loudly instead of emitting empty timestamps when no date conversion works", async () => {
  // A musl/BusyBox host without GNU date -d, BSD date -r or perl previously
  // produced empty timestamps, silently corrupting the whole fleet payload.
  // Stub `date` to fail both legs and keep perl off PATH; the demo must exit 1
  // naming the missing conversion, never emit an empty created_at.
  const demo = join(root, "scripts", "demo-sortie");
  const dir = mkdtempSync(join(tmpdir(), "demo-iso-"));
  try {
    const stub = join(dir, "date");
    writeFileSync(stub, "#!/bin/sh\necho 'date: unsupported' >&2\nexit 1\n", { mode: 0o755 });
    // A failing `perl` stub shadows any real perl the same way (the `env bash`
    // shebang still needs the real PATH for bash itself).
    writeFileSync(join(dir, "perl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const r = await run([demo, "-o", "json", "ls"], { PATH: `${dir}:${process.env.PATH ?? ""}`, DEMO_NOW: "1796996400" });
    expect(r.code).toBe(1);
    expect(r.out).not.toContain('"created_at":""');
    // Whichever leg dies first (live clock seed, or the iso conversion probe
    // when DEMO_NOW skips the clock), it must name the missing tool.
    expect(r.err).toMatch(/no usable (date conversion|clock)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a closed stderr pipe loses log lines, not the server process", async () => {
  // `bun start 2>&1 | head`, or a log collector that dies: Bun reports EPIPE from
  // process.stderr.write asynchronously, past logLine's catch, so the capture below read
  // its own log line as an uncaught exception and exited 1 with every stream still running.
  const code = `
    import { installGlobalErrorCapture } from "./src/cli.ts";
    import { logLine } from "./src/log.ts";
    installGlobalErrorCapture();
    for (let i = 0; i < 5; i++) { logLine("info", "tick", { i }); await Bun.sleep(20); }
    console.log("still serving");
  `;
  const helper = "import os,sys\nr,w=os.pipe();os.close(r)\nos.dup2(w,2);os.close(w)\nos.execvp(sys.argv[1],sys.argv[1:])\n";
  const r = await run(["python3", "-c", helper, bun, "-e", code]);
  expect(r).toEqual({ code: 0, out: "still serving\n", err: "" });
});

test("installGlobalErrorCapture logs one redacted line per escape and exits 1, on the injected clock", () => {
  // `logUnhandled` is pinned directly in log.test.ts, but the wiring in
  // `installGlobalErrorCapture` (`src/server.ts`) had no test: swapping the
  // two handlers, logging the wrong kind, redacting nothing (a raw error
  // message reaching stderr/the ring), or forgetting `process.exit(1)`
  // (the escape swallowed, the process serving on) all passed silently.
  // Stub `process.exit` to record-and-throw, invoke each installed listener
  // directly, and remove exactly the listeners this install added — the
  // suite's own unhandledRejection guard must survive untouched.
  const at = Date.parse("2026-12-11T13:40:00Z");
  const { lines: seen, restore: restoreStderr } = captureStderr();
  const origExit = process.exit.bind(process);
  const codes: number[] = [];
  const beforeRej = process.listeners("unhandledRejection");
  const beforeUnc = process.listeners("uncaughtException");
  const beforeErr = process.stderr.listeners("error");
  (process as unknown as { exit: (code: number) => never }).exit = ((code: number) => {
    codes.push(code);
    throw new Error(`exit:${code}`);
  }) as never;
  try {
    installGlobalErrorCapture(() => at);
    const rej = process.listeners("unhandledRejection") as ((e: unknown) => void)[];
    const unc = process.listeners("uncaughtException") as ((e: Error) => void)[];
    expect(rej.length).toBe(beforeRej.length + 1);
    expect(unc.length).toBe(beforeUnc.length + 1);
    const onRejection = defined(rej[rej.length - 1]);
    const onException = defined(unc[unc.length - 1]);
    expect(() => onRejection(new Error("boom --token hunter2-secret"))).toThrow("exit:1");
    expect(() => onException(new Error("kaboom"))).toThrow("exit:1");
  } finally {
    (process as unknown as { exit: typeof origExit }).exit = origExit;
    restoreStderr();
    // Remove only this install's listeners; any pre-existing guard stays.
    const addedRej = (process.listeners("unhandledRejection") as ((e: unknown) => void)[]).slice(beforeRej.length);
    const addedUnc = (process.listeners("uncaughtException") as ((e: Error) => void)[]).slice(beforeUnc.length);
    for (const fn of addedRej) process.removeListener("unhandledRejection", fn);
    for (const fn of addedUnc) process.removeListener("uncaughtException", fn);
    for (const fn of process.stderr.listeners("error").slice(beforeErr.length)) process.stderr.removeListener("error", fn as () => void);
  }
  expect(codes).toEqual([1, 1]);
  expect(process.listeners("unhandledRejection")).toEqual(beforeRej);
  expect(process.listeners("uncaughtException")).toEqual(beforeUnc);
  const objs = seen.flatMap((l) => l.trim().split("\n")).filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  expect(objs).toHaveLength(2);
  expect(objs[0]).toMatchObject({ level: "error", msg: "unhandledRejection", ts: "2026-12-11T13:40:00.000Z" });
  expect(String(objs[0]?.error)).toContain("boom");
  expect(seen.join("")).not.toContain("hunter2-secret");
  expect(objs[1]).toMatchObject({ level: "error", msg: "uncaughtException", ts: "2026-12-11T13:40:00.000Z" });
  expect(String(objs[1]?.error)).toContain("kaboom");
});

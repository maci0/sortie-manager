import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { parseSchema } from "../src/sortie.ts";
import { parseCliArgs, readyFields } from "../src/server.ts";
import { collectOutput, GROUP_SPAWN } from "../src/spawn.ts";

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
  const { out, err, code } = await collectOutput(proc, { timeoutMs: 15_000, maxBytes: 1 << 20 });
  return { code: code ?? -1, out, err };
}

const bun = process.execPath;

test("parseCliArgs: help/version are the only flags; anything else is a named usage error", () => {
  expect(parseCliArgs([])).toEqual({ kind: "run" });
  expect(parseCliArgs(["--help"])).toEqual({ kind: "help" });
  expect(parseCliArgs(["-h"])).toEqual({ kind: "help" });
  expect(parseCliArgs(["--version"])).toEqual({ kind: "version" });
  expect(parseCliArgs(["-V"])).toEqual({ kind: "version" });
  expect(parseCliArgs(["serve"])).toEqual({ kind: "usage", arg: "serve" });
  expect(parseCliArgs(["--port=9999"])).toEqual({ kind: "usage", arg: "--port=9999" });
  expect(parseCliArgs(["--", "--help"])).toEqual({ kind: "usage", arg: "--" });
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
    nomadJobs: null, nomadManaged: null, otlpIngest: false,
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
  // No secret value rides the ready line: not the OTLP token, not a session token shape.
  expect(JSON.stringify({ off, on })).not.toContain(secretShape);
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
  // A broken env must not change help: no config load, no sortie spawn.
  const bad = await run([bun, serverTs, "--help"], { SORTIE_MANAGER_PORT: "notanint", SORTIE_MANAGER_PROT: "9999" });
  expect(bad.code).toBe(0);
  expect(bad.err).toBe("");
  expect(bad.out).toContain("Usage: bun src/server.ts");
});

test("server --version prints the package.json version on stdout, exit 0", async () => {
  for (const flag of ["--version", "-V"]) {
    const r = await run([bun, serverTs, flag]);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.out).toBe(`sortie-manager ${pkgVersion}\n`);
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
    for (const args of [["bogus"], ["-o", "json", "bogus"], []]) {
      const r = await run([script, ...args]);
      expect(r.code).toBe(2);
      expect(r.out).toBe("");
      const last = r.err.trim().split("\n").pop() ?? "";
      const obj = JSON.parse(last) as { error?: { kind?: string; message?: string } };
      expect(obj.error?.kind).toBe("usage");
      expect(typeof obj.error?.message).toBe("string");
    }
  }
});

test("demo-sortie and fake-sortie keep -o json success on stdout exit 0", async () => {
  const demo = join(root, "scripts", "demo-sortie");
  const fake = join(root, "tests", "fixtures", "fake-sortie");
  const d = await run([demo, "-o", "json", "schema"]);
  expect(d.code).toBe(0);
  expect(d.err).toBe("");
  expect((JSON.parse(d.out) as { version?: string }).version).toBe("0.16.0");
  const f = await run([fake, "-o", "json", "schema"]);
  expect(f.code).toBe(0);
  expect(f.err).toBe("");
  expect((JSON.parse(f.out) as { version?: string }).version).toBe("9.9.9");
});

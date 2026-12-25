import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");
const modules = ["*.ts", "{src,web,scripts}/**/*.ts"].flatMap((g) => [...new Bun.Glob(g).scanSync(root)]);

/** The modules that export `name`, as their own or passed on from another. Read from the text: a scan of the compiled module has no types. */
function exporters(name: string): string[] {
  const own = new RegExp(String.raw`^export (?:async |abstract )*(?:function\*?|const|let|class|interface|type|enum) ${name}\b`, "m");
  const passedOn = new RegExp(String.raw`^export (?:type )?\{[^}]*\b${name}\b[^}]*\}`, "m");
  return modules.filter((f) => own.test(read(f)) || passedOn.test(read(f))).sort();
}
const imports = (rel: string, from: string) => read(rel).includes(`from "${from}"`);

test("no module passes on all of another", () => {
  // `exporters` could not see the names of an `export *`.
  expect(modules.filter((f) => /^export \*/m.test(read(f)))).toEqual([]);
});

// Whoever needs one of these names imports it from here, and loads no larger module for it.
test.each([
  ["childEnv", ["src/childenv.ts"]], ["sessionEnv", ["src/childenv.ts"]],
  ["MAX_TTL_SECONDS", ["launchlimits.ts"]], ["LaunchLimits", ["launchlimits.ts"]],
  ["LogEntry", ["src/logtypes.ts"]], ["LogField", ["src/logtypes.ts"]],
  ["PID_MAX", ["src/pid.ts"]],
  ["CollectTimers", ["src/timers.ts"]], ["REAL_TIMERS", ["src/timers.ts"]], ["MAX_TIMER_MS", ["src/timers.ts"]],
  ["termArgv", ["src/termargv.ts"]], ["LaunchError", ["src/launcherror.ts"]], ["releaseReader", ["src/spawn.ts"]],
  ["requestId", ["src/requestid.ts"]], ["withRequestId", ["src/requestid.ts"]],
  ["parseCliArgs", ["src/cli.ts"]], ["readyFields", ["src/cli.ts"]], ["installGlobalErrorCapture", ["src/cli.ts"]], ["suggestedFlag", ["src/argv.ts"]],
  ["snapshotRequestContext", ["src/requestctx.ts"]],
  ["natural", ["web/dom.ts"]], ["disclosure", ["web/disclosure.ts"]], ["stopSampling", ["web/profile-views.ts"]], ["meanStep", ["web/mean.ts"]],
  ["canvasScale", ["web/viz/model.ts"]], ["watchScale", ["web/viz/model.ts"]],
  // The page has its own: `web/` does not import `src/`.
  ["errMessage", ["src/error.ts", "web/dom.ts"]], ["everyMs", ["src/timers.ts", "web/timers.ts"]],
])("%s is exported by its owner only", (name, owners) => {
  expect(exporters(name)).toEqual(owners);
});

test("the largest pid is that of Linux", async () => {
  const { PID_MAX } = await import("../src/pid.ts");
  expect(PID_MAX).toBe(4194304);
  expect(imports("src/stats.ts", "./pid.ts")).toBe(true);
});

test("the configuration needs neither the log nor the spawner", () => {
  expect(imports("src/config.ts", "./error.ts")).toBe(true);
  expect(imports("src/config.ts", "./log.ts")).toBe(false);
  expect(imports("src/config.ts", "./timers.ts")).toBe(true);
  expect(imports("src/config.ts", "./spawn.ts")).toBe(false);
});

test("reading a request body needs neither the launch form nor the log", () => {
  expect(imports("src/httpbody.ts", "./launcherror.ts")).toBe(true);
  expect(imports("src/httpbody.ts", "./launch.ts")).toBe(false);
  expect(imports("src/httpbody.ts", "./log.ts")).toBe(false);
});

test("the launch form does not build the command line of a terminal", () => {
  expect(read("src/launch.ts")).not.toContain("componentsScript");
  expect(imports("src/server.ts", "./termargv.ts")).toBe(true);
});

test("only the request context touches AsyncLocalStorage", () => {
  // The server takes a snapshot of a request through `snapshotRequestContext`.
  expect(modules.filter((f) => read(f).includes("async_hooks"))).toEqual(["src/requestctx.ts"]);
});

test("the SBOM script reads its arguments without the command line of the server", () => {
  expect(imports("scripts/sbom.ts", "../src/argv.ts")).toBe(true);
  expect(imports("scripts/sbom.ts", "../src/cli.ts")).toBe(false);
});

test("only the model of the drawings reads the pixel ratio, and the history asks it without a renderer", () => {
  expect(modules.filter((f) => read(f).includes("devicePixelRatio")).sort()).toEqual(["web/viz/model.ts"]);
  for (const f of ["web/viz/gpu.ts", "web/viz/potato.ts"]) expect(read(f), f).toMatch(/import \{[^}]*\bcanvasScale\b[^}]*\} from "\.\/model\.ts"/);
  expect(read("web/history.ts")).toContain("canvasScale()");
  expect(imports("web/history.ts", "./viz/model.ts")).toBe(true);
  expect(imports("web/history.ts", "./viz/potato.ts")).toBe(false);
});

test("the resources do not pull in the dashboard", () => {
  expect(imports("web/resources.ts", "./dashboard.ts")).toBe(false);
});

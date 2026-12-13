import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Architecture pins: leaf ownership is direct, with no facade re-exports
// re-widening a module's public surface through a heavier neighbour.
// `PID_MAX` lives in `src/pid.ts` (not the session-id owner), spawn-env
// strippers in `src/childenv.ts` (not `config.ts`), launch caps in
// root `launchlimits.ts` (not `launch-budget.ts`/`config.ts`), and log-line
// types in `src/logtypes.ts` (not `log.ts`/`log-search.ts`).
test("leaves own their symbols directly; facades do not re-export them", async () => {
  const root = join(import.meta.dir, "..");
  const read = (rel: string) => readFileSync(join(root, rel), "utf8");
  const [config, budget, log, logSearch] = await Promise.all([
    Promise.resolve(read("src/config.ts")),
    Promise.resolve(read("src/launch-budget.ts")),
    Promise.resolve(read("src/log.ts")),
    Promise.resolve(read("src/log-search.ts")),
  ]);
  // `config.ts` legitimately imports leaf `foldedKey`/`MAX_TTL_SECONDS` to
  // build its config; the facade it must not grow is re-exporting the
  // spawner-facing symbols (`childEnv`/`sessionEnv`/`LaunchLimits`).
  expect(config).not.toContain("export { childEnv");
  expect(config).not.toContain("export { MAX_TTL_SECONDS");
  // `launch-budget.ts`/`log.ts` legitimately consume their leaves; the
  // facade is the re-export statement, which must not reappear.
  expect(budget).not.toContain("export { MAX_TTL_SECONDS");
  expect(log).not.toContain("export type { LogEntry");
  expect(logSearch).not.toContain("export type { LogEntry");
  // Direct consumers name the leaf, never the former facade.
  expect(read("src/server.ts")).toContain("from \"./childenv.ts\"");
  expect(read("src/copies.ts")).toContain("from \"./logtypes.ts\"");
  expect(read("src/sortie.ts")).toContain("from \"./logtypes.ts\"");
  const { PID_MAX } = await import("../src/pid.ts");
  expect(PID_MAX).toBe(4194304);
  expect(read("src/session.ts")).not.toContain("PID_MAX");
  expect(read("src/stats.ts")).toContain("from \"./pid.ts\"");
});

// One card builder: `web/dashboard.ts` must not re-grow a plain-section
// twin of `web/disclosure.ts::disclosure`, and the fleet comparator lives
// in leaf `web/dom.ts`, not in the dashboard summary module.
test("web card/comparator ownership stays single-sourced", () => {
  const root = join(import.meta.dir, "..");
  const read = (rel: string) => readFileSync(join(root, rel), "utf8");
  const dashboard = read("web/dashboard.ts");
  expect(dashboard).not.toContain("dashCard");
  expect(dashboard).not.toContain("export const natural");
  expect(read("web/dom.ts")).toContain("export const natural");
  expect(read("web/app.ts")).toContain("from \"./disclosure.ts\"");
  expect(read("web/resources.ts")).not.toContain("from \"./dashboard.ts\"");
});

// Terminal argv is owned by `src/termargv.ts`, not the launch-form builder:
// `launch.ts` must not re-import the components script (or re-export
// `termArgv`), and `web/insights.ts` must not re-grow the `stopSampling`
// facade (its owner is `web/profile-views.ts`, imported directly by `app.ts`).
test("termargv and stopSampling ownership stay direct", () => {
  const root = join(import.meta.dir, "..");
  const read = (rel: string) => readFileSync(join(root, rel), "utf8");
  const launch = read("src/launch.ts");
  expect(launch).not.toContain("componentsScript");
  expect(launch).not.toContain("export function termArgv");
  expect(read("src/termargv.ts")).toContain("export function termArgv");
  expect(read("src/server.ts")).toContain("from \"./termargv.ts\"");
  expect(read("web/insights.ts")).not.toContain("export { stopSampling");
  expect(read("web/app.ts")).toContain("import(\"./profile-views.ts\")");
});

// `releaseReader` is owned by `src/spawn.ts` and `meanStep` by `web/mean.ts`;
// neither is re-exported through a neighbour (`httpbody.ts`/`profile-views.ts`).
// `LaunchError` is owned by the `src/launcherror.ts` leaf, so the HTTP boundary
// (`httpbody.ts`) throws it without importing the launch-form builder.
test("releaseReader/meanStep facades and LaunchError ownership stay direct", () => {
  const root = join(import.meta.dir, "..");
  const read2 = (rel: string) => readFileSync(join(root, rel), "utf8");
  expect(read2("src/httpbody.ts")).not.toContain("export { releaseReader");
  expect(read2("src/httpbody.ts")).not.toContain("from \"./launch.ts\"");
  expect(read2("src/httpbody.ts")).toContain("from \"./launcherror.ts\"");
  expect(read2("src/server.ts")).toContain("releaseReader } from \"./spawn.ts\"");
  expect(read2("src/launch.ts")).not.toContain("export class LaunchError");
  expect(read2("web/profile-views.ts")).not.toContain("export { meanStep");
  expect(read2("tests/dashboard.test.ts")).toContain("from \"../web/mean.ts\"");
  expect(read2("web/bytes.ts")).not.toContain("export function meanStep(");
  expect(read2("web/mean.ts")).toContain("export function meanStep(");
});

// Canvas scale is owned by the renderer-shared model, not a renderer:
// `canvasScale`/`watchScale` live in `web/viz/model.ts`, so the GPU and
// Canvas 2D paths share one capped ratio (no private `pixelRatio` twin in
// `gpu.ts`) and `web/history.ts` repaints on a scale change without
// importing a renderer (`potato.ts`) for a generic watcher.
test("canvas scale is owned by viz/model, not re-grown per renderer", () => {
  const root = join(import.meta.dir, "..");
  const read = (rel: string) => readFileSync(join(root, rel), "utf8");
  const model = read("web/viz/model.ts");
  expect(model).toContain("export function canvasScale(");
  expect(model).toContain("export function watchScale(");
  const potato = read("web/viz/potato.ts");
  expect(potato).not.toContain("export function canvasScale(");
  expect(potato).not.toContain("export function watchScale(");
  expect(potato).toContain('from "./model.ts"');
  const gpu = read("web/viz/gpu.ts");
  expect(gpu).not.toContain("function pixelRatio(");
  expect(gpu).not.toContain("MAX_PIXEL_RATIO");
  expect(gpu).toContain("canvasScale");
  const history = read("web/history.ts");
  expect(history).not.toContain('from "./viz/potato.ts"');
  expect(history).toContain('from "./viz/model.ts"');
  expect(history).toContain("canvasScale()");
});

// Error text, request ids and the CLI entry surface are leaves/owning
// modules, not log/server facades: errMessage lives in src/error.ts so
// config.ts/httpbody.ts never import the log sink for one helper,
// requestId/withRequestId live in src/requestid.ts, and argv parsing
// lives in src/cli.ts so CLI tests import it without booting server.ts.
test("errMessage/requestId/CLI ownership stays in leaves", () => {
  const root = join(import.meta.dir, "..");
  const read = (rel: string) => readFileSync(join(root, rel), "utf8");
  expect(read("src/error.ts")).toContain("export function errMessage(");
  expect(read("src/log.ts")).not.toContain("export function errMessage(");
  expect(read("src/config.ts")).toContain('from "./error.ts"');
  expect(read("src/config.ts")).not.toContain('from "./log.ts"');
  expect(read("src/httpbody.ts")).toContain('from "./error.ts"');
  expect(read("src/httpbody.ts")).not.toContain('from "./log.ts"');
  expect(read("src/requestid.ts")).toContain("export function requestId(");
  expect(read("src/requestid.ts")).toContain("export function withRequestId(");
  expect(read("src/log.ts")).not.toContain("export function requestId(");
  expect(read("src/server.ts")).toContain('from "./requestid.ts"');
  expect(read("src/cli.ts")).toContain("export function parseCliArgs(");
  expect(read("src/argv.ts")).toContain("export function suggestedFlag(");
  expect(read("src/cli.ts")).not.toContain("export function suggestedFlag(");
  expect(read("scripts/sbom.ts")).toContain('from "../src/argv.ts"');
  expect(read("scripts/sbom.ts")).not.toContain('from "../src/cli.ts"');
  expect(read("src/cli.ts")).toContain("export function readyFields(");
  expect(read("src/cli.ts")).toContain("export function installGlobalErrorCapture(");
  expect(read("src/server.ts")).not.toContain("export function parseCliArgs(");
  expect(read("src/server.ts")).not.toContain("export function suggestedFlag(");
  expect(read("src/server.ts")).toContain('from "./cli.ts"');
  // The request store's AsyncLocalStorage stays private to requestctx.ts:
  // server.ts snapshots through the leaf, never the raw primitive.
  expect(read("src/requestctx.ts")).toContain("export function snapshotRequestContext(");
  expect(read("src/server.ts")).not.toContain('from "node:async_hooks"');
  expect(read("src/server.ts")).toContain('from "./requestctx.ts"');
});

// The timer seam is owned by `src/timers.ts`, not the spawn module: non-spawn
// consumers (`config.ts`, `desktopws.ts`, `provisioning.ts`, the test fake)
// name `CollectTimers`/`REAL_TIMERS` there without importing `spawn.ts`
// (and its Bun `Subprocess` type) for a deadline shape.
test("timer seam ownership stays in timers.ts", () => {
  const root = join(import.meta.dir, "..");
  const read = (rel: string) => readFileSync(join(root, rel), "utf8");
  expect(read("src/timers.ts")).toContain("export interface CollectTimers");
  expect(read("src/timers.ts")).toContain("export const REAL_TIMERS");
  expect(read("src/timers.ts")).toContain("export const MAX_TIMER_MS");
  expect(read("src/timers.ts")).toContain("export function everyMs(");
  expect(read("src/spawn.ts")).not.toContain("export interface CollectTimers");
  expect(read("src/spawn.ts")).not.toContain("export const REAL_TIMERS");
  expect(read("src/spawn.ts")).not.toContain("export function everyMs(");
  expect(read("src/config.ts")).toContain('from "./timers.ts"');
  expect(read("src/config.ts")).not.toContain('from "./spawn.ts"');
  expect(read("src/desktopws.ts")).toContain('from "./timers.ts"');
  expect(read("src/provisioning.ts")).toContain('from "./timers.ts"');
  expect(read("tests/fixtures/fake-timers.ts")).toContain('from "../../src/timers.ts"');
});

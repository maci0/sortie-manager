import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { collectOutput } from "../src/spawn.ts";
import { historyConfig, MetricHistory } from "../src/history.ts";
import { defined } from "../defined.ts";

// Any stat failure of the parent read as "parent directory does not exist", also
// a permission or a link-loop failure.
test("a failed stat of the history file's parent names its cause", () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-hist-"));
  try {
    // A missing parent keeps the plain message; a parent below a regular file
    // is named ENOTDIR by the usable-path check.
    let missing = "";
    try { loadConfig({ SORTIE_MANAGER_HISTORY: join(dir, "nope", "metrics.db") }); } catch (e) { missing = e instanceof Error ? e.message : String(e); }
    expect(missing).toContain("SORTIE_MANAGER_HISTORY parent directory does not exist");
    expect(missing).toContain("ENOENT");
    const file = join(dir, "plain");
    Bun.write(file, "x");
    let throughFile = "";
    try { loadConfig({ SORTIE_MANAGER_HISTORY: join(file, "metrics.db") }); } catch (e) { throughFile = e instanceof Error ? e.message : String(e); }
    expect(throughFile).toContain("ENOTDIR");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// sortieJSON and sshProbe never throw. A rejected `exited` broke that, as an
// unhandled rejection too, and lost the output kept so far.
test("collectOutput settles with kept output when proc.exited rejects", async () => {
  const stdout = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("hello")); c.close(); } });
  const stderr = new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
  const exited = Promise.reject(new Error("exited-boom"));
  exited.catch(() => {});
  const fake = { stdout, stderr, exited, exitCode: null, pid: 4194304, kill: () => {} } as never;
  const r = await collectOutput(fake, { timeoutMs: 2_000, maxBytes: 1024 });
  expect(r).toEqual({ out: "hello", err: "", code: -1, timedOut: false });
});

// The backup file is created with O_EXCL, so a torn one left by a failed backup
// would block every retry. A write that fails halfway (EFBIG, ENOSPC) cannot be
// forced portably in-process: the create must succeed first, and a limit also
// breaks the database's own WAL. The test checks what surrounds it.
test("a history backup fails with ENOENT for a missing folder and EEXIST for a file that exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-hist-backup-"));
  const file = join(dir, "metrics.db");
  const cfg = defined(historyConfig(file, undefined, undefined));
  const store = new MetricHistory(cfg, () => {});
  try {
    const dest = join(dir, "backup.db");
    // The code is compared, as in history.test.ts: a bare toThrow() passes with
    // the two causes swapped.
    let gone: unknown;
    try { store.backup(join(dir, "missing", "backup.db")); } catch (e) { gone = e; }
    expect((gone as { code?: string }).code).toBe("ENOENT");
    store.backup(dest);
    let clobber: unknown;
    try { store.backup(dest); } catch (e) { clobber = e; }
    expect((clobber as { code?: string }).code).toBe("EEXIST");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed directory fsync after a history backup is logged", () => {
  expect(readFileSync("src/history.ts", "utf8")).toContain('logLine("warn", "history backup directory fsync failed; file fsync stands"');
});

// The `/` route is the only caller of pageHtml() and always awaits it, so
// fail500 writes the one error line. The background arm only drops the rejected
// promise, so that the next request builds again.
test("a page build failure is logged once, by the route that awaits it", () => {
  const server = readFileSync("src/server.ts", "utf8");
  expect(server).not.toContain('"page build failed, next request retries"');
  expect(server).toContain('fail500("page build failed", e, "page_build")');
});

// Only a null verdict of the merge means an invalid backup. An unreadable file
// read as one, and sent the user to export a good file again.
test("preset import names a file read failure apart from an invalid backup", () => {
  const row = readFileSync("web/launch-presets.ts", "utf8");
  expect(row).toContain("that file could not be read");
  expect(row).toContain("importRefusal(raw,");
});

// A stopWorkload that does nothing reads as a healthy stop, a protocol error
// without the SyntaxError kept only the preview, and an unreadable store read
// as "no presets".
test("failures of the lazy import, the protocol parse and the preset store name their cause", () => {
  expect(readFileSync("web/app.ts", "utf8")).toContain("profile-views import failed, workload sampler stop unavailable");
  expect(readFileSync("src/sortie.ts", "utf8")).toContain("printed no JSON document");
  expect(readFileSync("web/presets.ts", "utf8")).toContain("stored presets unreadable, treating as none");
});

// Valid JSON of the wrong shape (edited by hand, or from an older build) read as no presets,
// and an artifact error body that is not JSON lost the HTTP status.
test("stored presets of the wrong shape and unreadable artifact error bodies name their cause", () => {
  expect(readFileSync("web/presets.ts", "utf8")).toContain("stored presets unreadable (wrong shape:");
  expect(readFileSync("web/presets.ts", "utf8")).toContain("duplicate names after NFC folding");
  const artifacts = readFileSync("web/artifacts.ts", "utf8");
  expect(artifacts).toContain("artifact error body unreadable");
  expect(artifacts).toContain("Artifact request failed (HTTP " + "${" + "res.status})");
  expect(readFileSync("web/app.ts", "utf8")).toContain("WebGL2 probe failed, staying on Canvas 2D");
});
// A bare Error() logs an empty error field, and the operator had to find the
// broken field in the stdout tail. The answer is 502 either way.
test("artifact response failures name the broken field in the log cause", () => {
  const artifacts = readFileSync("src/artifacts.ts", "utf8");
  expect(artifacts).not.toContain("throw Error()");
  expect(artifacts).toContain("artifact list reply has no entries array");
  expect(artifacts).toContain("artifact download reply is truncated");
});

// The chunks of the machine page load together (`loadPage`). A cached rejected import made one failed chunk last for
// the life of the page. The promise is dropped, as in dock() and insightsModule(). The stoppers of the wall's desktops
// name a failed load or stop too, or both observers of endPromise stay unhandled.
test("a failed chunk of the machine page is loaded again on the next pick, and names its cause", () => {
  const app = readFileSync("web/app.ts", "utf8");
  expect(app).toContain("pageLoad = null");
  expect(app).toContain('"sortie-manager: machine page import failed", e');
  // The operator reads it too, with what still works.
  expect(app).toContain("This machine's page did not load. Its actions work;");
  // A second failed pick says so again: a latched flag returned early and left "Opening telemetry…" up.
  expect(app).not.toContain("telemetryFailed");
  // The stoppers of the wall are in its lazy chunk, web/wall.ts.
  const wall = readFileSync("web/wall.ts", "utf8");
  expect(wall).toContain("desktop view failed to load");
  expect(wall).toContain("desktop view stop failed");
});

// `--version` and `--help` answer "unknown" for a manifest that is missing,
// unreadable or without a version; the log line says which.
test("package version failures name the manifest read that broke", () => {
  const server = readFileSync("src/cli.ts", "utf8");
  expect(server).toContain('logLine("error", "cannot read package.json version"');
  expect(server).toContain('logLine("error", "package.json carries no usable version"');
});

// With exit 0, a supervisor reads a shutdown that may have left a collector or
// stream group behind as clean.
test("a failed shutdown cleanup is named and exits nonzero", () => {
  const server = readFileSync("src/server.ts", "utf8");
  expect(server).toContain('logLine("error", "shutdown cleanup failed"');
  expect(server).not.toContain("best effort: exit below still ends the listener");
});

// The splitter position is optional, but a localStorage failure that says
// nothing looks like a preference that resets itself. storeGet and storeSet in
// app.ts name theirs too.
test("a failed load or save of a pane preference warns", () => {
  const panes = readFileSync("web/panes.ts", "utf8");
  expect(panes).not.toContain("Optional preference");
  expect(panes).toContain("cannot load ");
  expect(panes).toContain("cannot save ");
});

// With one AbortSignal per nomad() call, a read that started 8 s after the
// first fetch was aborted at once, as if the endpoint were dead. The Paseo
// forward probe turned an unparseable line into a 502 without a log line. A
// components update or check without a deadline held its dedup claim, fleet
// slot and SSH slot as long as a remote download hung.
test("nomad reads, the paseo tunnel probe and component updates are bounded and name their failure", () => {
  const nomadSrc = readFileSync("src/nomad.ts", "utf8");
  expect(nomadSrc).not.toContain("const signal = AbortSignal.timeout(8000)");
  // The deadline runs on the injected timers: a simulated replay cannot advance
  // AbortSignal.timeout.
  expect(nomadSrc).not.toContain("AbortSignal.timeout(8000)");
  expect(nomadSrc).toContain("const READ_IDLE_MS = 8000;");
  expect(nomadSrc).toContain("deadline = timers.setTimeout(onDeadline, READ_IDLE_MS);");
  expect(nomadSrc).toContain("ctl.abort();");
  const server = readFileSync("src/server.ts", "utf8");
  expect(server).toContain('"paseo tunnel probe unparseable"');
  expect(server).toContain("const COMPONENTS_TIMEOUT_MS = 10 * 60_000");
  expect(server).toContain('"components", undefined, COMPONENTS_TIMEOUT_MS');
  expect(server).toContain("const PULL_TIMEOUT_MS = 20 * 60_000");
  expect(server).toContain('{ logFailure: true, timeoutMs: PULL_TIMEOUT_MS }');
});

// An error in the cleanup must not replace or hide the first one: a close error
// after a failed profile write turned ENOSPC into EBADF, and db.close() in
// history's open could mask the schema or integrity cause. A failed dialog,
// dock or desktop open left no trace, and a partly built GPU view left its
// canvas behind.
test("a failed cleanup is named beside the first error", () => {
  const profiles = readFileSync("src/profiles.ts", "utf8");
  expect(profiles).toContain("profile tmp handle close failed after save failure");
  const history = readFileSync("src/history.ts", "utf8");
  expect(history).not.toContain("catch (error) { db.close(); throw error; }");
  expect(history).toContain("history database close failed after open failure");
  expect(readFileSync("web/dom.ts", "utf8")).toContain("cannot open dialog");
  const app = readFileSync("web/app.ts", "utf8");
  expect(app).toContain("terminal chunk warm failed, will retry on next intent");
  expect(app).toContain("desktop open failed");
  expect(app).toContain("desktop dock import failed");
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).not.toContain("await partial.dispose?.().catch(() => {});");
  expect(gpu).toContain("GPU $" + "{kind} partial dispose failed");
});

// One step that threw in a GPU view's dispose() skipped the rest, and
// mountGraphics, which awaits it, never mounted the successor. Every step runs,
// warns when it fails, and the first failure is thrown at the end. A failed
// reader cancel (Nomad) and verify close (history backup) are named too, and a
// download whose `link.click()` throws still revokes its blob URL.
test("view disposal, backup verification, read cancel and downloads finish their cleanup and name what failed", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("GPU $" + "{kind} dispose step failed");
  expect(gpu).toContain("GPU $" + "{kind} renderer dispose failed");
  expect(gpu).toContain('await disposeGpuView("topology",');
  expect(gpu).toContain('await disposeGpuView("scope",');
  expect(gpu).toContain("if (failure !== undefined) throw failure;");
  const nomadSrc = readFileSync("src/nomad.ts", "utf8");
  expect(nomadSrc).not.toContain("await reader.cancel().catch(() => {});");
  expect(nomadSrc).toContain("nomad read cancel failed");
  expect(readFileSync("src/history.ts", "utf8")).toContain("history backup verify close failed");
  expect(readFileSync("web/artifacts.ts", "utf8")).toContain("link.click();\n        } finally {");
  expect(readFileSync("web/desktop.ts", "utf8")).toContain("try { a.click(); } finally");
  expect(readFileSync("web/presets.ts", "utf8")).toContain("link.click();\n  } finally {");
  const app = readFileSync("web/app.ts", "utf8");
  // The remounts after a lost device and from the render choice name a failed
  // mount. The first mount has no catch on purpose: it would log the same
  // failure a second time.
  expect(app.match(/void mountGraphics\((?:true)?\)\.catch\(/g)?.length).toBe(2);
  expect(app).toContain("const graphics = mountGraphics();");
});

// One stop that threw (a collector kill, a history close) skipped every later
// stream group and the listener close. Now every step runs and is named, and
// the first failure is thrown after the listener has stopped.
test("stopAll runs every cleanup step when one fails", () => {
  const server = readFileSync("src/server.ts", "utf8");
  expect(server).toContain("shutdown cleanup step failed");
  expect(server).toContain("if (failure !== undefined) throw failure;");
  expect(server).toContain("step(() => server.stop(true));");
});

// The close in `finally` replaced the backup's own failure, or failed a backup
// that was already written.
test("a failed close after a history backup is named beside the backup's outcome", () => {
  expect(readFileSync("src/server.ts", "utf8")).toContain("history backup store close failed");
});

// A failure above the catches of the single workers left a disabled "Checking…"
// button and no trace.
test("a failed workload scan enables Refresh again and names its cause", () => {
  const pv = readFileSync("web/profile-views.ts", "utf8");
  expect(pv).toContain("sortie-manager: workload scan failed");
  expect(pv).toContain("Workload check failed");
  expect(pv).toContain("catch (e) { failScan(e); }");
});

// A failed cancel left the lock held and the stream pinned for its life.
// `cancelReader` (src/spawn.ts) frees the lock either way and hands the
// rejection to the caller; tests/spawn.test.ts covers its behavior.
test("every reader teardown goes through cancelReader", () => {
  const spawn = readFileSync("src/spawn.ts", "utf8");
  expect(spawn).not.toContain("void reader.cancel().catch(() => {});");
  expect(spawn).toContain("export function cancelReader");
  const server = readFileSync("src/server.ts", "utf8");
  expect(server).not.toContain("void stdoutReader.cancel().catch(() => {});");
  expect(server).not.toContain("void r.cancel().catch(() => {});");
  expect(readFileSync("src/paseo.ts", "utf8")).not.toContain("void stderrReader.cancel().catch(() => {}).then");
});
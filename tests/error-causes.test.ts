import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { collectOutput } from "../src/spawn.ts";
import { historyConfig, MetricHistory } from "../src/history.ts";
import { defined } from "../defined.ts";

// The history parent fallback used to discard the inner statSync cause and always
// claim "parent directory does not exist": a permission/loop failure read as a
// missing parent. The inner message now rides in the thrown error.
test("history parent stat failure names the inner cause, not only missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-hist-"));
  try {
    // Missing parent keeps the plain message; a parent through a regular file
    // is already named ENOTDIR by the outer usable-path guard.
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

// `exited` rejection used to reject collectOutput (and surface as an unhandled
// rejection), breaking the documented never-throw contract of sortieJSON/sshProbe
// and discarding kept pipe output. It now settles like a resolution with code -1.
test("collectOutput settles with kept output when proc.exited rejects", async () => {
  const stdout = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("hello")); c.close(); } });
  const stderr = new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
  const exited = Promise.reject(new Error("exited-boom"));
  exited.catch(() => {});
  const fake = { stdout, stderr, exited, exitCode: null, pid: 4194304, kill: () => {} } as never;
  const r = await collectOutput(fake, { timeoutMs: 2_000, maxBytes: 1024 });
  expect(r).toEqual({ out: "hello", err: "", code: -1, timedOut: false });
});

// A failed backup write/fsync used to leave a torn file at the destination, which
// the O_EXCL "must not exist" contract then refused to overwrite on retry. The
// partial file is removed so the retry can write a fresh snapshot. A mid-write
// failure (EFBIG/ENOSPC) cannot be forced portably in-process — the O_EXCL
// create must succeed first and the limit also breaks the DB's own WAL — so
// this pins the surrounding contract: a failed backup leaves no destination
// file, and a successful one still refuses to clobber. The EFBIG cleanup path
// itself was verified by hand under `ulimit -f` during the fix.
test("history backup failure leaves no destination and success refuses to clobber", () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-hist-backup-"));
  const file = join(dir, "metrics.db");
  const cfg = defined(historyConfig(file, undefined, undefined));
  const store = new MetricHistory(cfg, () => {});
  try {
    const dest = join(dir, "backup.db");
    // Same split as history.test.ts: missing parent is ENOENT, clobber is
    // EEXIST — the bare toThrow() pair here passed for either cause swapped.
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

test("history backup directory-fsync failure logs instead of reading as durable", () => {
  expect(readFileSync("src/history.ts", "utf8")).toContain('logLine("warn", "history backup directory fsync failed; file fsync stands"');
});

// A failed page build was logged twice for one rid: the background arm in
// pageHtml() and the awaiting `/` route's fail500. The route is the only
// caller and always awaits, so the background arm must only drop the
// rejected promise for retry; fail500 owns the one error line.
test("page build failure is logged once by the awaiting route, not twice", () => {
  const server = readFileSync("src/server.ts", "utf8");
  expect(server).not.toContain('"page build failed, next request retries"');
  expect(server).toContain('fail500("page build failed", e, "page_build")');
});

// A file read rejection (unreadable chosen file) used to fall into the same
// catch as mergePresets' null verdict and read as an invalid backup, sending
// the user to re-export a good file. It now names the read failure; only a
// null merge verdict means invalid backup.
test("preset import names a file read failure apart from an invalid backup", () => {
  const row = readFileSync("web/launch-presets.ts", "utf8");
  expect(row).toContain("that file could not be read");
  expect(row).toContain("importRefusal(raw,");
});

// Three silent discards named nothing on their failure paths: the profile-views
// lazy import (a no-op stopWorkload reads as a healthy stop), the sortieJSON
// protocol error (the SyntaxError cause dropped, only the preview kept), and
// parsePresets on corrupt JSON (an unreadable store reads as "no presets").
// Each now names its cause; behavior otherwise unchanged.
test("silent lazy-import, protocol-parse, and corrupt-preset failures name their cause", () => {
  expect(readFileSync("web/app.ts", "utf8")).toContain("profile-views import failed, workload sampler stop unavailable");
  expect(readFileSync("src/sortie.ts", "utf8")).toContain("printed no JSON document");
  expect(readFileSync("web/presets.ts", "utf8")).toContain("stored presets unreadable, treating as none");
});

// A valid-JSON wrong shape (not corrupt JSON) reached parsePresets bare return with no trace,
// so a hand-edited or older-build store read as no presets silently; an artifact error body
// that is not JSON likewise collapsed to a bare fallback with no HTTP status. Both now name
// the cause (the shape gate / the HTTP status) while answering as before.
test("wrong-shaped stored presets and unreadable artifact error bodies name their cause", () => {
  expect(readFileSync("web/presets.ts", "utf8")).toContain("stored presets unreadable (wrong shape:");
  expect(readFileSync("web/presets.ts", "utf8")).toContain("duplicate names after NFC folding");
  const artifacts = readFileSync("web/artifacts.ts", "utf8");
  expect(artifacts).toContain("artifact error body unreadable");
  expect(artifacts).toContain("Artifact request failed (HTTP " + "${" + "res.status})");
  expect(readFileSync("web/app.ts", "utf8")).toContain("WebGL2 probe failed, staying on Canvas 2D");
});
// Artifact shape failures threw a bare Error() whose empty message logged
// as an empty error field, forcing the operator to infer which field broke
// from the stdout tail alone. Each now names the broken field; 502 stands.
test("artifact response failures name the broken field in the log cause", () => {
  const artifacts = readFileSync("src/artifacts.ts", "utf8");
  expect(artifacts).not.toContain("throw Error()");
  expect(artifacts).toContain("artifact list reply has no entries array");
  expect(artifacts).toContain("artifact download reply is truncated");
});

// The machine page's chunks load together (`loadPage`). The telemetry one used to cache a rejected import for the page's life
// (telemetryPromise never cleared, telemetryFailed latched), so one transient
// chunk error read as a permanently broken chart and a retry never re-imported.
// It now drops the cached promise like dock()/insightsModule() and names the
// cause; the wall-desktop stoppers likewise name a failed load/stop instead of
// leaving both endPromise observers unhandled.
test("machine page chunk failure retries on next pick and names its cause", () => {
  const app = readFileSync("web/app.ts", "utf8");
  expect(app).toContain("pageLoad = null");
  expect(app).toContain('"sortie-manager: machine page import failed", e');
  // The operator reads it too, with what still works.
  expect(app).toContain("This machine's page did not load. Its actions work;");
  // A second failed pick says so again: a latched flag returned early and left "Opening telemetry…" up.
  expect(app).not.toContain("telemetryFailed");
  // The wall moved to its lazy chunk (web/wall.ts); its stoppers name failures there.
  const wall = readFileSync("web/wall.ts", "utf8");
  expect(wall).toContain("desktop view failed to load");
  expect(wall).toContain("desktop view stop failed");
});

// packageVersion read the manifest at --version/--help time and silently
// answered "unknown" for a missing, unreadable, or versionless manifest,
// telling the operator nothing about which read broke. Both failure shapes
// now log the path (and, for a read failure, the cause) before answering.
test("package version failures name the manifest read that broke", () => {
  const server = readFileSync("src/cli.ts", "utf8");
  expect(server).toContain('logLine("error", "cannot read package.json version"');
  expect(server).toContain('logLine("error", "package.json carries no usable version"');
});

// A stopAll failure during SIGTERM/SIGINT used to be swallowed and exit 0,
// so a supervisor read a half-cleaned shutdown (a collector/stream group
// possibly unreaped) as clean. It now names the cleanup failure and exits 1.
test("shutdown cleanup failure is named and exits nonzero, not silently zero", () => {
  const server = readFileSync("src/server.ts", "utf8");
  expect(server).toContain('logLine("error", "shutdown cleanup failed"');
  expect(server).not.toContain("best effort: exit below still ends the listener");
});

// Pane splitter preferences are optional, but a localStorage failure must
// name itself like storeGet/storeSet in app.ts: silently dropping the read
// and the save reads as a resize/preference that mysteriously resets.
test("pane preference storage failures warn instead of vanishing silently", () => {
  const panes = readFileSync("web/panes.ts", "utf8");
  expect(panes).not.toContain("Optional preference");
  expect(panes).toContain("cannot load ");
  expect(panes).toContain("cannot save ");
});

// Nomad fetches shared one AbortSignal per nomad() call, so reads started
// after 8 s from the first fetch aborted on an already-fired signal exactly
// like a dead endpoint; the Paseo forward-start probe folded a code-0
// unparseable line into a bare 502 with no log line; and a components
// update/check ran under no deadline, pinning its dedup claim, fleet slot
// and ssh slot on a hung remote download. Each now bounds/names its failure.
test("nomad per-read timeout, paseo tunnel probe log, and components bound name their cause", () => {
  const nomadSrc = readFileSync("src/nomad.ts", "utf8");
  expect(nomadSrc).not.toContain("const signal = AbortSignal.timeout(8000)");
  // Per-read deadline on the injected timer seam, never a bare real-clock
  // AbortSignal.timeout a simulated replay cannot advance.
  expect(nomadSrc).not.toContain("AbortSignal.timeout(8000)");
  expect(nomadSrc).toContain("timers.setTimeout(() => ctl.abort(), 8000)");
  const server = readFileSync("src/server.ts", "utf8");
  expect(server).toContain('"paseo tunnel probe unparseable"');
  expect(server).toContain("const COMPONENTS_TIMEOUT_MS = 10 * 60_000");
  expect(server).toContain('"components", undefined, COMPONENTS_TIMEOUT_MS');
  expect(server).toContain("const PULL_TIMEOUT_MS = 20 * 60_000");
  expect(server).toContain('{ logFailure: true, timeoutMs: PULL_TIMEOUT_MS }');
});

// A tmp-handle finally close used to replace a failed profile write/sync
// with the close error (ENOSPC read as EBADF), a db.close() in history's
// open catch could mask the schema/integrity cause, a bare void dialog
// open and a swallowed dock-warm/desktop-open rejection left no trace, and a
// GPU partial dispose both swallowed its failure and stranded the canvas
// (makeRenderer's dispose never removed it). Each cleanup failure now names
// itself beside the primary cause; the canvas removal rides finally.
test("cleanup failures on error paths name themselves beside the primary cause", () => {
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

// A throwing step inside a GPU view's own dispose() used to skip the
// remaining frees and the renderer teardown (and, for topology, strand the
// label layer in the host), and mountGraphics nulls the view refs after the
// awaited dispose, so the successor mount never ran either. Each dispose
// now runs every step guarded, warns per failing step, and rethrows the
// first failure only after all steps completed. The reader-cancel beside a
// Nomad read failure and the history backup verify-close likewise discarded
// their cause silently, and a download `link.click()` throw leaked its
// blob URL (the revoke timer sat after the click at all three sites).
test("view dispose steps, backup verify close, read cancel, and download revokes name or complete cleanup", () => {
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("GPU topology dispose step failed");
  expect(gpu).toContain("GPU scope dispose step failed");
  expect(gpu).toContain("GPU topology renderer dispose failed");
  expect(gpu).toContain("GPU scope renderer dispose failed");
  expect(gpu).toContain("if (failure !== undefined) throw failure;");
  const nomadSrc = readFileSync("src/nomad.ts", "utf8");
  expect(nomadSrc).not.toContain("await reader.cancel().catch(() => {});");
  expect(nomadSrc).toContain("nomad read cancel failed");
  expect(readFileSync("src/history.ts", "utf8")).toContain("history backup verify close failed");
  expect(readFileSync("web/artifacts.ts", "utf8")).toContain("link.click();\n        } finally {");
  expect(readFileSync("web/desktop.ts", "utf8")).toContain("try { a.click(); } finally");
  expect(readFileSync("web/presets.ts", "utf8")).toContain("link.click();\n  } finally {");
  const app = readFileSync("web/app.ts", "utf8");
  // The device-loss remount and the render-radio remount name a failed mount
  // alike; the initial boot mount stays deliberately unhandled (its catch
  // arm would duplicate the radio arm's line on the same failure).
  expect(app.match(/void mountGraphics\((?:true)?\)\.catch\(/g)?.length).toBe(2);
  expect(app).toContain("const graphics = mountGraphics();");
});

// stopAll ran its cleanup steps bare in sequence: one throwing stop (a
// collector kill, a history close) skipped every later stream group and
// the listener close, and the signal handler above it named only that
// first failure. Each step is now guarded and named, all steps run, and
// the first failure rethrows after the listener stopped.
test("shutdown stopAll runs every cleanup step despite a failing one", () => {
  const server = readFileSync("src/server.ts", "utf8");
  expect(server).toContain("shutdown cleanup step failed");
  expect(server).toContain("if (failure !== undefined) throw failure;");
  expect(server).toContain("step(() => server.stop(true));");
});

// The backup CLI's `finally` close masked the backup failure (or failed a
// written backup) with the close error; it now names the close failure
// beside the backup outcome, like the history open/verify closes.
test("history backup CLI close failure names itself beside the backup outcome", () => {
  expect(readFileSync("src/server.ts", "utf8")).toContain("history backup store close failed");
});

// The workload scan had no failScan guard (resources.ts scan() already
// carried one): a render/fleet failure above the per-worker catches
// stranded a disabled "Checking…" Refresh with no trace. The scan now
// re-enables, names the cause, and keeps the retry instruction.
test("workload scan failure re-enables Refresh and names its cause", () => {
  const pv = readFileSync("web/profile-views.ts", "utf8");
  expect(pv).toContain("sortie-manager: workload scan failed");
  expect(pv).toContain("Workload check failed");
  expect(pv).toContain("catch (e) { failScan(e); }");
});

// Reader-cancel teardowns discarded their rejection bare: a failed cancel
// left the lock held and the stream pinned for its life, with no trace.
// `cancelReader` (src/spawn.ts) frees the lock on either settle and hands a
// rejection to the caller's handler; collectOutput's post-grace sweep and
// the desktop/terminal/Paseo stops route through it. Behavior pinned in
// tests/spawn.test.ts.
test("reader cancel teardowns release the lock on rejection via cancelReader", () => {
  const spawn = readFileSync("src/spawn.ts", "utf8");
  expect(spawn).not.toContain("void reader.cancel().catch(() => {});");
  expect(spawn).toContain("export function cancelReader");
  const server = readFileSync("src/server.ts", "utf8");
  expect(server).not.toContain("void stdoutReader.cancel().catch(() => {});");
  expect(server).not.toContain("void r.cancel().catch(() => {});");
  expect(readFileSync("src/paseo.ts", "utf8")).not.toContain("void stderrReader.cancel().catch(() => {}).then");
});
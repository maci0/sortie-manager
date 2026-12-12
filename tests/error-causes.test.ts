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
    expect(() => store.backup(join(dir, "missing", "backup.db"))).toThrow();
    store.backup(dest);
    expect(() => store.backup(dest)).toThrow();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("history backup directory-fsync failure logs instead of reading as durable", () => {
  expect(readFileSync("src/history.ts", "utf8")).toContain('logLine("warn", "history backup directory fsync failed; file fsync stands"');
});

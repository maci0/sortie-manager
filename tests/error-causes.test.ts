import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";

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

import { expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server.ts";

test("artifact browsing is authenticated, scoped to one session and bounded", async () => {
  const id = "20261212-120000";
  const home = mkdtempSync(join(tmpdir(), "sortie-artifacts-"));
  const root = join(home, ".sortie", id, "artifacts");
  const sortie = join(home, "sortie");
  const name = "nested/$(touch SHOULD-NOT-EXIST).txt";
  const secret = join(home, ".sortie", id, "env");
  mkdirSync(join(root, "nested"), { recursive: true });
  writeFileSync(secret, "private");
  writeFileSync(join(root, name), `TOKEN=hidden\n${"x".repeat(32768)}`);
  writeFileSync(join(root, "blob"), new Uint8Array([0, 255, 2]));
  writeFileSync(join(root, "large"), "");
  truncateSync(join(root, "large"), 4 * 1024 * 1024 + 1);
  symlinkSync(secret, join(root, "symlink"));
  symlinkSync(join(home, ".sortie", id), join(root, "escape"));
  linkSync(secret, join(root, "hardlink"));
  writeFileSync(sortie, `#!/usr/bin/env bun
const [op, id, sep, script] = process.argv.slice(2);
if (op !== "ssh" || id !== ${JSON.stringify(id)} || sep !== "--" || !script) process.exit(2);
const child = Bun.spawn(["sh", "-c", script], {
  env: { ...process.env, HOME: ${JSON.stringify(home)} }, stdin: "inherit", stdout: "inherit", stderr: "inherit",
});
process.exit(await child.exited);
`, { mode: 0o700 });
  const server = startServer({ port: 0, sortie, intervalS: 2, profilesDir: home },
    { version: "test", launch: "run", profiles: ["shell"], backends: ["ssh"] }, "test-token");
  const base = `http://127.0.0.1:${server.port}/api/sessions/${id}/artifacts`;
  function get(mode: string, path?: string) {
    return fetch(`${base}?${new URLSearchParams({ mode, ...(path ? { path } : {}) })}`,
      { headers: { cookie: "sortie_manager=test-token" } });
  }
  try {
    expect((await fetch(base)).status).toBe(401);
    const list = await get("list");
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ entries: [
      { path: "blob", size: 3 }, { path: "large", size: 4194305 }, { path: name },
    ], truncated: false });
    expect(await (await get("preview", name)).json()).toEqual({ text: "TOKEN=[redacted]\n", truncated: true });
    for (const bad of ["../env", "/etc/passwd", "nested/../blob"]) expect((await get("download", bad)).status).toBe(400);
    for (const missing of ["symlink", "escape/env", "hardlink"]) expect((await get("download", missing)).status).toBe(404);
    expect((await get("preview", "blob")).status).toBe(415);
    expect((await get("download", "large")).status).toBe(413);
    const raw = await get("download", "blob");
    expect(raw.headers.get("content-disposition")).toBe("attachment");
    expect(raw.headers.get("cache-control")).toBe("no-store");
    expect(raw.headers.get("content-type")).toBe("application/octet-stream");
    expect(new Uint8Array(await raw.arrayBuffer())).toEqual(new Uint8Array([0, 255, 2]));
  } finally {
    server.stopAll();
    rmSync(home, { recursive: true, force: true });
  }
});

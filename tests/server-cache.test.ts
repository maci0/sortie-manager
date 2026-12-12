import { afterAll, expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import { parseSchema, sortieJSON } from "../src/sortie.ts";
import type { Config as ServerConfig } from "../src/config.ts";

const fake = join(import.meta.dir, "fixtures", "fake-sortie");
chmodSync(fake, 0o755);
const schemaDoc = await sortieJSON({ port: 0, sortie: fake, intervalS: 2, profilesDir: "/tmp/x" } as ServerConfig, ["schema"]);
if (!schemaDoc.ok) throw new Error(schemaDoc.message);
const schema = parseSchema(schemaDoc.data);
const token = "test-token";

// cfg.sortie is read on every spawn, so flipping it stands in for sortie going
// missing and then being repaired, all within one server's cache TTLs.
const cfg: ServerConfig = { port: 0, sortie: "/nonexistent/sortie-manager-test", intervalS: 2, profilesDir: join(import.meta.dir, "..", ".scratch", "test-cache-profiles") };
const probe = startServer(cfg, schema, token);
const port = probe.port;
if (port === undefined) throw new Error("test server has no port");
await probe.stop(true);
cfg.port = port;
const server = startServer(cfg, schema, token);
afterAll(() => server.stop(true));

const base = `http://127.0.0.1:${port}`;
const authed = { cookie: `sortie_manager=${token}` };

test("a failed sortie spawn is not cached for the TTL: /metrics and /api/gauntlet recover at once", async () => {
  const metrics = () => fetch(`${base}/metrics`, { headers: { host: new URL(base).host, ...authed } });
  const gauntlet = () => fetch(`${base}/api/gauntlet?ids=20261211-122115`, { headers: authed });

  // Broken binary: probes fail. /metrics has no fleet to show (503); /api/gauntlet
  // answers 502 kind spawn when every probe failed to spawn (the binary itself
  // missing is a server failure, not per-machine data; see the gauntlet handler
  // in server.ts. sshProbe never rejects, so the run completes) — the failure
  // must not be cached either way.
  expect((await metrics()).status).toBe(503);
  const broken = await gauntlet();
  expect(broken.status).toBe(502);
  const brokenBody = (await broken.json()) as { error?: { kind: string; message: string } };
  expect(brokenBody.error?.kind).toBe("spawn");
  // The configured binary path stays in the operator log; the page sees the bare form.
  expect(brokenBody.error?.message).toBe("cannot run sortie");

  // Binary repaired within the same TTL window: both must answer without waiting out
  // the 15 s ls cache or the 45 s journal cache held by a poisoned rejected promise.
  cfg.sortie = fake;
  const m = await metrics();
  expect(m.status).toBe(200);
  expect(await m.text()).toContain('sortie_manager_scrape_up{machine="20261211-122115",repo="o/r"} 1');
  const g = await gauntlet();
  expect(g.status).toBe(200);
  expect(((await g.json()) as { machines: Record<string, { tokens?: number }> }).machines["20261211-122115"]?.tokens).toBe(1200);
});

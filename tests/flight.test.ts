import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import { parseSchema, sortieJSON } from "../src/sortie.ts";

const fake = join(import.meta.dir, "fixtures", "fake-sortie");
chmodSync(fake, 0o755);
const cfg = { port: 0, sortie: fake, intervalS: 2, profilesDir: join(import.meta.dir, "..", ".scratch", "test-profiles-flight") };
const schemaDoc = await sortieJSON(cfg, ["schema"]);
if (!schemaDoc.ok) throw new Error(schemaDoc.message);
const token = "flight-test-token";
const probe = startServer(cfg, parseSchema(schemaDoc.data), token);
const port = probe.port;
if (port === undefined) throw new Error("test server has no port");
await probe.stop(true);
const server = startServer({ ...cfg, port }, parseSchema(schemaDoc.data), token);
afterAll(() => server.stop(true));

const base = `http://127.0.0.1:${port}`;
const authed = { cookie: `sortie_manager=${token}` };
const built = existsSync(join(import.meta.dir, "..", "flight", "dist", "index.html"));

test("/flight refuses unauthenticated and cross-site requests", async () => {
  const unauthDoc = await fetch(`${base}/flight`);
  expect(unauthDoc.status).toBe(401);
  const unauthJs = await fetch(`${base}/flight/boot.js`);
  expect(unauthJs.status).toBe(401);

  const crossSite = await fetch(`${base}/flight`, {
    headers: { ...authed, "sec-fetch-site": "cross-site" },
  });
  expect(crossSite.status).toBe(403);

  const foreignOrigin = await fetch(`${base}/flight/flight_bg.wasm`, {
    headers: { ...authed, origin: "https://evil.example" },
  });
  expect(foreignOrigin.status).toBe(403);
});

test("/flight rejects non-allowlisted paths and traversal", async () => {
  for (const path of ["/flight/unknown.js", "/flight/Cargo.toml", "/flight/%2e%2e/Cargo.toml"]) {
    const res = await fetch(`${base}${path}`, { headers: authed });
    expect(res.status).toBe(404);
  }
});

test("/flight scopes wasm-unsafe-eval CSP to /flight only, never /", async () => {
  const classic = await fetch(`${base}/`, { headers: authed });
  expect(classic.status).toBe(200);
  const classicCsp = classic.headers.get("content-security-policy") ?? "";
  expect(classicCsp).not.toContain("wasm-unsafe-eval");
  expect(classicCsp).not.toContain("unsafe-inline");

  const flight = await fetch(`${base}/flight`, { headers: authed });
  if (built) {
    expect(flight.status).toBe(200);
    expect(flight.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const flightCsp = flight.headers.get("content-security-policy") ?? "";
    expect(flightCsp).toContain("'wasm-unsafe-eval'");
    expect(flightCsp).toContain("frame-ancestors 'none'");

    const head = await fetch(`${base}/flight`, { method: "HEAD", headers: authed });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");

    const wasm = await fetch(`${base}/flight/flight_bg.wasm`, { method: "HEAD", headers: authed });
    expect(wasm.status).toBe(200);
    expect(wasm.headers.get("content-type")).toBe("application/wasm");
  } else {
    expect(flight.status).toBe(404);
  }
}, 20_000);

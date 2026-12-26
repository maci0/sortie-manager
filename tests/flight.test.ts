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
const server = startServer(cfg, parseSchema(schemaDoc.data), token);
afterAll(() => server.stopAll());

const port = server.port;
if (port === undefined) throw new Error("test server has no port");
const base = `http://127.0.0.1:${port}`;
const authed = { cookie: `sortie_manager=${token}` };
const built = existsSync(join(import.meta.dir, "..", "flight", "dist", "index.html"));

test("/flight refuses unauthenticated, bad-host, cross-site, same-site, and mutating requests", async () => {
  const unauthDoc = await fetch(`${base}/flight`, { headers: { "sec-fetch-mode": "navigate" } });
  expect(unauthDoc.status).toBe(401);
  expect(unauthDoc.headers.get("content-type")).toContain("text/html");

  const unauthJs = await fetch(`${base}/flight/boot.js`);
  expect(unauthJs.status).toBe(401);
  expect(unauthJs.headers.get("content-type")).toContain("application/json");

  const badHost = await fetch(`${base}/flight`, { headers: { ...authed, host: "evil.example" } });
  expect(badHost.status).toBe(421);

  for (const site of ["cross-site", "same-site"]) {
    const res = await fetch(`${base}/flight`, { headers: { ...authed, "sec-fetch-site": site } });
    expect(res.status).toBe(403);
  }

  const foreignOrigin = await fetch(`${base}/flight/flight_bg.wasm`, {
    headers: { ...authed, origin: "https://evil.example" },
  });
  expect(foreignOrigin.status).toBe(403);

  const postNoOrigin = await fetch(`${base}/flight`, { method: "POST", headers: authed });
  expect(postNoOrigin.status).toBe(403);

  const postAuthed = await fetch(`${base}/flight`, { method: "POST", headers: { ...authed, origin: base } });
  expect(postAuthed.status).toBe(404);
});

test("/flight rejects non-allowlisted paths and traversal", async () => {
  for (const path of ["/flight/unknown.js", "/flight/index.html", "/flight/Cargo.toml", "/flight/%2e%2e/Cargo.toml", "/flight//boot.js"]) {
    const res = await fetch(`${base}${path}`, { headers: authed });
    expect(res.status).toBe(404);
  }
});

test("/flight scopes wasm-unsafe-eval CSP to /flight and /flight/ documents only", async () => {
  const classic = await fetch(`${base}/`, { headers: authed });
  expect(classic.status).toBe(200);
  const classicCsp = classic.headers.get("content-security-policy") ?? "";
  expect(classicCsp).not.toContain("wasm-unsafe-eval");
  expect(classicCsp).not.toContain("unsafe-inline");

  const flight = await fetch(`${base}/flight`, { headers: authed });
  if (!built) {
    console.error("SKIP /flight built-asset checks: flight/dist/index.html not built");
    expect(flight.status).toBe(404);
    return;
  }

  for (const docPath of ["/flight", "/flight/"]) {
    const doc = await fetch(`${base}${docPath}`, { headers: authed });
    expect(doc.status).toBe(200);
    expect(doc.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const csp = doc.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).toContain("style-src-elem 'self'");
    expect(csp).toContain("style-src-attr 'unsafe-inline'");
    expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).toContain(`ws://127.0.0.1:${port}`);
    expect(csp).toContain("frame-ancestors 'none'");
    const etag = doc.headers.get("etag");
    expect(etag).toBeTruthy();
    if (etag) {
      const notMod = await fetch(`${base}${docPath}`, { headers: { ...authed, "if-none-match": etag } });
      expect(notMod.status).toBe(304);
    }
  }

  const head = await fetch(`${base}/flight`, { method: "HEAD", headers: authed });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");

  for (const [path, type] of [
    ["/flight/flight.css", "text/css; charset=utf-8"],
    ["/flight/boot.js", "text/javascript; charset=utf-8"],
    ["/flight/flight.js", "text/javascript; charset=utf-8"],
    ["/flight/flight_bg.wasm", "application/wasm"],
  ] as const) {
    const res = await fetch(`${base}${path}`, { method: "HEAD", headers: authed });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(type);
    expect((await res.arrayBuffer()).byteLength).toBe(0);
    const subCsp = res.headers.get("content-security-policy") ?? "";
    expect(subCsp).not.toContain("wasm-unsafe-eval");
    expect(subCsp).not.toContain("unsafe-inline");
  }
}, 20_000);

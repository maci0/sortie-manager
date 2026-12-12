import { join } from "node:path";
import { startServer } from "../../src/server.ts";
import { parseSchema, sortieJSON } from "../../src/sortie.ts";

const home = process.env.HOME;
const token = process.env.BROWSER_TEST_TOKEN;
if (!home || !token) throw Error("Run this fixture through tests/browser/run.py");
delete process.env.BROWSER_TEST_TOKEN;

const otlpToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const cfg = { otlpToken, port: 0, sortie: join(import.meta.dir, "sortie"), intervalS: 2, profilesDir: join(home, "profiles") };
const schema = await sortieJSON(cfg, ["schema"]);
if (!schema.ok) throw Error(schema.message);

const server = startServer(cfg, parseSchema(schema.data), token);
const review = { name: "invoke_agent microagent", traceId: "a".repeat(32), spanId: "b".repeat(16) };
const child = { ...review, parentSpanId: review.spanId, spanId: "c".repeat(16) };
const response = await fetch("http://127.0.0.1:" + server.port + "/api/otlp/v1/traces", {
  method: "POST", headers: { authorization: "Bearer " + otlpToken, "content-type": "application/json" },
  body: JSON.stringify({ resourceSpans: [{
    resource: { attributes: [{ key: "sortie.session.id", value: { stringValue: "20261101-090000" } }] },
    scopeSpans: [
      { scope: { name: "gauntlet" }, spans: [review] },
      { scope: { name: "microagent" }, spans: [child, child, { ...child, spanId: "d".repeat(16), traceId: "e".repeat(32) }] },
    ],
  }] }),
});
if (!response.ok) throw Error("Trace fixture rejected");
const stop = () => { server.stopAll(); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
console.log(server.port);

import { join } from "node:path";
import { startServer } from "../../src/server.ts";
import { parseSchema, sortieJSON } from "../../src/sortie.ts";

const home = process.env.HOME;
const token = process.env.BROWSER_TEST_TOKEN;
if (!home || !token) throw Error("Run this fixture through tests/browser/run.py");
delete process.env.BROWSER_TEST_TOKEN;

const cfg = { port: 0, sortie: join(import.meta.dir, "sortie"), intervalS: 2, profilesDir: join(home, "profiles") };
const schema = await sortieJSON(cfg, ["schema"]);
if (!schema.ok) throw Error(schema.message);

const server = startServer(cfg, parseSchema(schema.data), token);
const stop = () => { server.stopAll(); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
console.log(server.port);

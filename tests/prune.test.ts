/**
 * `POST /api/prune` against both prune contracts: sortie 0.31.0 prunes at once and refuses `--yes`,
 * 0.32.0 and later only preview without it. A preview must never read as a finished prune.
 */
import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startServer } from "../src/server.ts";
import { parseSchema, prunedOrError, sortieJSON, type Schema } from "../src/sortie.ts";

const fake = join(import.meta.dir, "fixtures", "fake-sortie");
const demo = join(import.meta.dir, "..", "scripts", "demo-sortie");
const OLD = "export FAKE_SORTIE_RELEASE=0.31\n";
const NEW = "unset FAKE_SORTIE_RELEASE\n";

/** A stand-in on its own path, so a test can replace it under a running server like an upgrade does. */
function binary(release: string, script = fake): { path: string; replace: (next: string) => void } {
  const path = join(mkdtempSync(join(resolve(tmpdir()), "sortie-prune-")), "sortie");
  const replace = (next: string) => {
    writeFileSync(path, `#!/usr/bin/env bash\n${next}exec "${script}" "$@"\n`);
    chmodSync(path, 0o755);
  };
  replace(release);
  return { path, replace };
}

async function withServer(sortie: string, run: (prune: (key?: string) => Promise<{ status: number; body: unknown }>, schema: Schema) => Promise<void>): Promise<void> {
  const cfg = { port: 0, sortie, intervalS: 2, profilesDir: join(import.meta.dir, "..", ".scratch", "test-prune-profiles") };
  const doc = await sortieJSON(cfg, ["schema"]);
  if (!doc.ok) throw new Error(doc.message);
  const schema = parseSchema(doc.data);
  const server = startServer(cfg, schema, "test-token");
  const base = `http://127.0.0.1:${server.port}`;
  try {
    await run(async (key) => {
      const res = await fetch(`${base}/api/prune`, { method: "POST", headers: { cookie: "sortie_manager=test-token", origin: base, ...(key ? { "idempotency-key": key } : {}) } });
      return { status: res.status, body: await res.json() };
    }, schema);
  } finally {
    await server.stop(true);
  }
}

test("prune passes --yes when the schema lists it, so sortie 0.32.0 prunes instead of previewing", async () => {
  await withServer(binary(NEW).path, async (prune, schema) => {
    expect(await prune()).toEqual({ status: 200, body: { removed: ["20261211-000001"] } });
    expect(schema.pruneYes).toBe(true);
  });
});

test("prune passes no --yes when the schema lacks it, so sortie 0.31.0 still prunes, and the demo fleet follows its schema", async () => {
  await withServer(binary(OLD).path, async (prune, schema) => {
    expect(schema.pruneYes).toBeUndefined();
    expect(await prune()).toEqual({ status: 200, body: { removed: ["20261211-000001"] } });
  });
  await withServer(demo, async (prune) => {
    expect(await prune()).toEqual({ status: 200, body: { removed: [] } });
  });
});

test("a sortie replaced under a running server never reports a prune that did not happen", async () => {
  const upgraded = binary(OLD);
  await withServer(upgraded.path, async (prune) => {
    upgraded.replace(NEW);
    const preview = await prune("held-key");
    expect(preview.status).toBe(502);
    expect(preview.body).toEqual({ error: { kind: "protocol", message: expect.stringMatching(/only previewed.*removed nothing.*restart sortie-manager/) as unknown as string } });
    // The refusal frees its key: the same submit runs again once sortie answers.
    upgraded.replace(OLD);
    expect((await prune("held-key")).status).toBe(200);
  });
  const downgraded = binary(NEW);
  await withServer(downgraded.path, async (prune) => {
    downgraded.replace(OLD);
    expect(await prune()).toEqual({ status: 400, body: { error: { kind: "usage", message: "fake-sortie: unknown flag --yes (see sortie prune --help)" } } });
  });
});

test("a prune answer without a removed list is an error with a reason, whatever it holds instead", () => {
  const done = { ok: true, data: { removed: [] } } as const;
  expect(prunedOrError(done)).toBe(done);
  const failed = { ok: false, kind: "remote", message: "session 1: no answer", exitCode: 1 } as const;
  expect(prunedOrError(failed)).toBe(failed);
  // One session that could not be checked: sortie prints what it removed and exits 1.
  const partly = { ...failed, stdout: '{"removed":["20261211-000001"]}\n' };
  expect(prunedOrError(partly)).toEqual({ ok: true, data: { removed: ["20261211-000001"], failed: "session 1: no answer" } });
  for (const stdout of ['{"removed":[]}', "{", "null", '{"dry_run":true}']) expect(prunedOrError({ ...failed, stdout })).toMatchObject({ ok: false, message: "session 1: no answer" });
  for (const data of [null, "pruned", 7, [], {}, { removed: null }, { removed: 1 }, { dry_run: false, targets: [] }]) {
    expect(prunedOrError({ ok: true, data }), JSON.stringify(data)).toEqual({ ok: false, kind: "protocol", message: "sortie prune answered without the list of removed sessions, so what it removed is unknown", exitCode: 0 });
  }
});

test("parseSchema reads --yes from the prune command only", () => {
  const doc = (prune: unknown) => ({
    version: "1",
    commands: [null, prune, { name: "rm", args: [{ name: "--yes" }] }, { name: "run", args: [{ name: "--backend", enum: ["grok"] }] }, { name: "doctor", args: [{ name: "--profile", enum: ["shell"] }] }],
  });
  expect(parseSchema(doc({ name: "prune", args: [null, { name: "--dry-run" }, { name: "--yes" }] })).pruneYes).toBe(true);
  for (const prune of [undefined, { name: "prune" }, { name: "prune", args: "--yes" }, { name: "prune", args: [{ name: "--dry-run" }] }]) {
    expect(parseSchema(doc(prune)), JSON.stringify(prune)).not.toHaveProperty("pruneYes");
  }
});

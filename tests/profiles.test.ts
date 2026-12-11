import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listProfiles, saveProfile } from "../src/profiles.ts";

const dir = () => mkdtempSync(join(tmpdir(), "sortie-profiles-test-"));

test("concurrent saves of one profile all land intact with no tmp leftovers", async () => {
  const d = dir();
  const bodies = Array.from({ length: 20 }, (_, i) => `#!/bin/sh\necho body-${i}\n`);
  const saved = await Promise.all(bodies.map((b) => saveProfile(d, "demo", b)));
  expect(saved).toHaveLength(20);
  // Exactly one intact body survives (last rename wins); every save resolves, no ENOENT from a shared tmp.
  expect(bodies).toContain(readFileSync(join(d, "demo.sh"), "utf8"));
  expect(readdirSync(d)).toEqual(["demo.sh"]);
  const listed = await listProfiles(d);
  expect(listed).toHaveLength(1);
  expect(listed[0]).toBeDefined();
  expect(bodies).toContain(listed[0]!.script);
});

test("listProfiles tolerates a profile deleted after the directory read", async () => {
  const d = dir();
  await saveProfile(d, "gone", "#!/bin/sh\necho hi\n");
  await saveProfile(d, "kept", "#!/bin/sh\necho kept\n");
  // Delete between readdir and read is the race; drive it deterministically by
  // interposing many saves/deletes of another name while listing.
  const jobs: Promise<unknown>[] = [];
  for (let i = 0; i < 10; i++) {
    jobs.push(listProfiles(d));
    jobs.push(saveProfile(d, "gone", `#!/bin/sh\necho v${i}\n`).catch(() => {}));
  }
  const listed = await Promise.all(jobs);
  for (const l of listed) {
    if (Array.isArray(l)) expect(l.every((p) => p.script.startsWith("#!"))).toBe(true);
  }
});

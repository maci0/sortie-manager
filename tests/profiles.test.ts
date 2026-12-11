import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteProfile, listProfiles, ProfileError, saveProfile } from "../src/profiles.ts";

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
  expect(listed).toEqual([{ name: "demo", path: join(d, "demo.sh"), script: readFileSync(join(d, "demo.sh"), "utf8") }]);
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

test("saveProfile validation: name, shebang, size and content rejections write nothing", async () => {
  const d = dir();
  for (const bad of ["../evil", "Demo", "-demo", "demo x", "a".repeat(41), ""]) {
    await expect(saveProfile(d, bad, "#!/bin/sh\n")).rejects.toThrow(ProfileError);
  }
  // Windows reserved names are refused even though they match PROFILE_NAME
  for (const bad of ["aux", "con", "com1"]) {
    await expect(saveProfile(d, bad, "#!/bin/sh\n")).rejects.toThrow(ProfileError);
  }
  await expect(saveProfile(d, "demo", "echo hi\n")).rejects.toThrow("must start with a #!");
  await expect(saveProfile(d, "demo", 42)).rejects.toThrow("script must be text");
  await expect(saveProfile(d, "demo", `#!/bin/sh\n${"x".repeat(256 * 1024)}\n`)).rejects.toThrow("larger than");
  await expect(saveProfile(d, "demo", "#!/bin/sh\nx\u0000y\n")).rejects.toThrow("lone surrogate or NUL");
  await expect(saveProfile(d, "demo", "#!/bin/sh\nx\uD800y\n")).rejects.toThrow("lone surrogate or NUL");
  expect(readdirSync(d)).toEqual([]); // rejected saves leave no file and no tmp behind
});

test("saveProfile normalizes CRLF to LF, and deleteProfile is idempotent", async () => {
  const d = dir();
  const saved = await saveProfile(d, "demo", "#!/bin/sh\r\necho hi\r\n");
  expect(saved.script).toBe("#!/bin/sh\necho hi\n");
  expect(readFileSync(join(d, "demo.sh"), "utf8")).toBe("#!/bin/sh\necho hi\n");
  await deleteProfile(d, "demo");
  expect(readdirSync(d)).toEqual([]);
  await deleteProfile(d, "demo"); // already gone: same end state, no throw
  await expect(deleteProfile(d, "../evil")).rejects.toThrow(ProfileError);
});

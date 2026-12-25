import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { getuid } from "node:process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInRequest } from "../src/requestctx.ts";
import { loadConfig } from "../src/config.ts";
import { startServer } from "../src/server.ts";
import { deleteProfile, listProfiles, ProfileError, saveProfile, type CustomProfile } from "../src/profiles.ts";
import { errnoCode } from "../src/errno.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";

// Resolved, because a relative TMPDIR would put the folder beside the checkout.
const dir = () => mkdtempSync(join(resolve(tmpdir()), "sortie-profiles-test-"));

test("the names in the trash sort by deletion order, also when the clock steps", async () => {
  const d = dir();
  // Bare base-36 stamps differ in length ("0" and "loyw3v28"). Padded, their name
  // order is the time order, on which the prune and the documented restore (rename
  // the newest) depend.
  let clock = 1700000000000;
  const now = () => clock;
  await saveProfile(d, "demo", "#!/bin/sh\necho v1\n");
  await deleteProfile(d, "demo", now);
  clock = 0;
  await saveProfile(d, "demo", "#!/bin/sh\necho v0\n");
  await deleteProfile(d, "demo", now);
  clock = Number.NaN;
  await saveProfile(d, "demo", "#!/bin/sh\necho vnan\n");
  await deleteProfile(d, "demo", now);
  const trashed = readdirSync(join(d, ".trash")).sort();
  // The deletes at epoch 0 and at NaN come after the one of 2023 and are stamped one past the
  // largest seen, so the prune cannot take the newest copy first.
  const names = trashed.map((f) => f.replace(/\.sh$/, ""));
  expect(names[0]).toBe("demo.000loyw3v28");
  expect(readFileSync(join(d, ".trash", defined(trashed[0])), "utf8")).toBe("#!/bin/sh\necho v1\n");
  expect(readFileSync(join(d, ".trash", defined(trashed[1])), "utf8")).toBe("#!/bin/sh\necho v0\n");
  expect(readFileSync(join(d, ".trash", defined(trashed[2])), "utf8")).toBe("#!/bin/sh\necho vnan\n");
  expect(defined(names[1]) > defined(names[0]) && defined(names[2]) > defined(names[1])).toBe(true);
});

test("saveProfile neither rewrites an identical script nor adds a trash copy", async () => {
  // A PUT that is sent again because its response was lost must leave the same
  // state as one.
  const d = dir();
  const now = () => 1700000000000;
  await saveProfile(d, "demo", "#!/bin/sh\necho v1\n", undefined, now);
  const again = await saveProfile(d, "demo", "#!/bin/sh\necho v1\n", undefined, now);
  expect(again.script).toBe("#!/bin/sh\necho v1\n");
  expect(readdirSync(d)).not.toContain(".trash");
  await saveProfile(d, "demo", "#!/bin/sh\necho v2\n", undefined, now);
  await saveProfile(d, "demo", "#!/bin/sh\necho v2\n", undefined, now);
  expect(readdirSync(join(d, ".trash"))).toEqual(["demo.000loyw3v28.sh"]);
  expect(readFileSync(join(d, ".trash", "demo.000loyw3v28.sh"), "utf8")).toBe("#!/bin/sh\necho v1\n");
});

test("the trash copy of saveProfile is private even when the live script was not", async () => {
  // copyFile keeps the mode of the source, so the copy of a 0644 script, with
  // any secret in it, stayed readable for everyone in .trash/. The copy is
  // 0700; the live file has the mode of a normal save.
  const d = dir();
  await saveProfile(d, "demo", "#!/bin/sh\necho v1\n");
  chmodSync(join(d, "demo.sh"), 0o644);
  await saveProfile(d, "demo", "#!/bin/sh\necho v2\n");
  const trashed = readdirSync(join(d, ".trash"));
  expect(trashed).toHaveLength(1);
  expect(statSync(join(d, ".trash", defined(trashed[0]))).mode & 0o777).toBe(0o700);
  expect(statSync(join(d, "demo.sh")).mode & 0o777).toBe(0o700);
});

test("saves at one clock instant keep every replaced version in .trash", async () => {
  const d = dir();
  const now = () => 1700000000000;
  await saveProfile(d, "demo", "#!/bin/sh\necho v1\n", undefined, now);
  await saveProfile(d, "demo", "#!/bin/sh\necho v2\n", undefined, now);
  await saveProfile(d, "demo", "#!/bin/sh\necho v3\n", undefined, now);
  const trashed = readdirSync(join(d, ".trash")).sort();
  expect(trashed).toEqual(["demo.000loyw3v28.sh", "demo.000loyw3v28_000001.sh"]);
  expect(readFileSync(join(d, ".trash", "demo.000loyw3v28.sh"), "utf8")).toContain("echo v1");
  expect(readFileSync(join(d, ".trash", "demo.000loyw3v28_000001.sh"), "utf8")).toContain("echo v2");
});

test("the profile routes stamp trash copies with the server's clock", async () => {
  async function runOnce(): Promise<string> {
    const d = dir();
    let t = 1700000000000;
    let n = 0;
    const cfg = { ...loadConfig({}), port: 0, profilesDir: d, now: () => t, requestId: () => `rid-${++n}`, tmpName: () => `tmp-${++n}` };
    const server = startServer(cfg, { version: "test", profiles: ["shell"], backends: ["ssh"] }, "test-token");
    const origin = `http://127.0.0.1:${server.port}`;
    const headers = { origin, cookie: "sortie_manager=test-token" };
    try {
      expect((await fetch(`${origin}/api/profiles/demo`, { method: "PUT", headers, body: JSON.stringify({ script: "#!/bin/sh\necho v1\n" }) })).status).toBe(200);
      t += 1000;
      expect((await fetch(`${origin}/api/profiles/demo`, { method: "PUT", headers, body: JSON.stringify({ script: "#!/bin/sh\necho v2\n" }) })).status).toBe(200);
      t += 1000;
      expect((await fetch(`${origin}/api/profiles/demo`, { method: "DELETE", headers })).status).toBe(200);
      return readdirSync(join(d, ".trash")).sort().join(",");
    } finally { server.stopAll(); }
  }
  const first = await runOnce();
  expect(first).toBe("demo.000loyw3vu0.sh,demo.000loyw3wls.sh");
  expect(await runOnce()).toBe(first);
});

test("errnoCode gives only a string code of an object", () => {
  const coded = Object.assign(new Error("missing"), { code: "ENOENT" });
  expect(errnoCode(coded)).toBe("ENOENT");
  expect(errnoCode(Object.assign(new Error("x"), { code: 42 }))).toBeUndefined();
  expect(errnoCode(new Error("plain"))).toBeUndefined();
  expect(errnoCode(null)).toBeUndefined();
  expect(errnoCode(undefined)).toBeUndefined();
  expect(errnoCode("ENOENT")).toBeUndefined();
  expect(errnoCode({})).toBeUndefined();
});

test("concurrent saves of one profile all succeed and leave no tmp file", async () => {
  const d = dir();
  const bodies = Array.from({ length: 20 }, (_, i) => `#!/bin/sh\necho body-${i}\n`);
  const saved = await Promise.all(bodies.map((b) => saveProfile(d, "demo", b)));
  expect(saved).toHaveLength(20);
  // One whole body stands (the last rename wins), and no save fails with ENOENT for a shared tmp file.
  expect(bodies).toContain(readFileSync(join(d, "demo.sh"), "utf8"));
  // Every replaced version is in .trash (the newest 32 are kept), and only the live file is listed.
  expect(readdirSync(d).sort()).toEqual([".trash", "demo.sh"]);
  const listed = await listProfiles(d);
  expect(listed).toEqual([{ name: "demo", path: join(d, "demo.sh"), script: readFileSync(join(d, "demo.sh"), "utf8") }]);
  expect(bodies).toContain(defined(listed[0]).script);
});

test("listProfiles returns every profile in name order past the read-pool width", async () => {
  // At most 16 files are read at a time, so that a huge directory cannot open a descriptor
  // for every entry. The list must still be whole and in name order.
  const d = dir();
  const names = Array.from({ length: 40 }, (_, i) => `p${String(i).padStart(2, "0")}`);
  for (const name of names) await saveProfile(d, name, `#!/bin/sh\necho ${name}\n`);
  writeFileSync(join(d, "broken.sh"), "not a script\n");
  const listed = await listProfiles(d);
  expect(listed.map((p) => p.name)).toEqual([...names].sort());
  expect(listed.map((p) => p.script)).toEqual(names.map((n) => `#!/bin/sh\necho ${n}\n`));
});

test("listProfiles skips a profile deleted after the directory read, without a log line", async () => {
  const d = dir();
  await saveProfile(d, "kept", "#!/bin/sh\necho kept\n");
  // A dangling link behaves like a file deleted meanwhile: readdir names it, stat says ENOENT.
  symlinkSync("deleted.sh", join(d, "gone.sh"));
  const cap = captureStderr();
  try {
    expect((await listProfiles(d)).map((p) => p.name)).toEqual(["kept"]);
  } finally {
    cap.restore();
  }
  expect(cap.lines).toEqual([]);
});

test("saving a linked profile writes the file behind the link", async () => {
  const [d, dotfiles] = [dir(), dir()];
  const file = join(dotfiles, "train.sh");
  writeFileSync(file, "#!/bin/sh\necho old\n");
  symlinkSync(file, join(d, "train.sh"));
  await saveProfile(d, "train", "#!/bin/sh\necho new\n");
  expect(lstatSync(join(d, "train.sh")).isSymbolicLink()).toBe(true);
  expect(readFileSync(file, "utf8")).toBe("#!/bin/sh\necho new\n");
  expect(readdirSync(dotfiles)).toEqual(["train.sh"]);
  const kept = readdirSync(join(d, ".trash"));
  expect(kept.map((f) => readFileSync(join(d, ".trash", f), "utf8"))).toEqual(["#!/bin/sh\necho old\n"]);
});

test("listProfiles reads whole scripts while a profile is being overwritten", async () => {
  const d = dir();
  await saveProfile(d, "busy", "#!/bin/sh\necho hi\n");
  await saveProfile(d, "kept", "#!/bin/sh\necho kept\n");
  const jobs: Promise<unknown>[] = [];
  for (let i = 0; i < 10; i++) {
    jobs.push(listProfiles(d));
    jobs.push(saveProfile(d, "busy", `#!/bin/sh\necho v${i}\n`));
  }
  const lists = (await Promise.all(jobs)).filter((l): l is CustomProfile[] => Array.isArray(l));
  expect(lists).toHaveLength(10);
  // The rename is atomic, so the name is never missing and no read is torn.
  for (const l of lists) {
    expect(l.map((p) => p.name)).toEqual(["busy", "kept"]);
    expect(defined(l[0]).script).toMatch(/^#!\/bin\/sh\necho (hi|v\d)\n$/);
  }
});

test("saveProfile keeps the replaced version in .trash, and renaming it back restores it", async () => {
  const d = dir();
  let clock = 1700000000000;
  const now = () => clock;
  await saveProfile(d, "demo", "#!/bin/sh\necho v1\n", undefined, now);
  clock += 1000;
  await saveProfile(d, "demo", "#!/bin/sh\necho v2\n", undefined, now);
  // v1 is in the trash; v2 is live and listed as one profile.
  expect(readFileSync(join(d, "demo.sh"), "utf8")).toBe("#!/bin/sh\necho v2\n");
  expect((await listProfiles(d)).map((p) => p.script)).toEqual(["#!/bin/sh\necho v2\n"]);
  const trashed = readdirSync(join(d, ".trash")).sort();
  expect(trashed).toHaveLength(1);
  expect(readFileSync(join(d, ".trash", defined(trashed[0])), "utf8")).toBe("#!/bin/sh\necho v1\n");
  // As docs/recovery.md says: rename the newest copy over the live file.
  const { renameSync } = await import("node:fs");
  renameSync(join(d, ".trash", defined(trashed[0])), join(d, "demo.sh"));
  expect((await listProfiles(d)).map((p) => p.script)).toEqual(["#!/bin/sh\necho v1\n"]);
  // Saving the same bytes adds no copy.
  const before = readdirSync(join(d, ".trash"));
  await saveProfile(d, "demo", "#!/bin/sh\necho v1\n", undefined, now);
  expect(readdirSync(join(d, ".trash"))).toEqual(before);
});

test("saveProfile with identical bytes leaves the file untouched", async () => {
  // A second save after a lost response must keep inode and mtime.
  const d = dir();
  const script = "#!/bin/sh\necho hi\n";
  await saveProfile(d, "demo", script);
  const { statSync } = await import("node:fs");
  const first = statSync(join(d, "demo.sh"));
  await saveProfile(d, "demo", script);
  const again = statSync(join(d, "demo.sh"));
  expect(again.ino).toBe(first.ino);
  expect(again.mtimeMs).toBe(first.mtimeMs);
  expect(readFileSync(join(d, "demo.sh"), "utf8")).toBe(script);
});

test("saveProfile refuses when the old version cannot be kept, and leaves it live", async () => {
  const d = dir();
  // A regular file named .trash makes the copy fail. Saving anyway would
  // destroy the only version that could be restored, and report success.
  writeFileSync(join(d, ".trash"), "squat", { mode: 0o600 });
  await saveProfile(d, "demo", "#!/bin/sh\necho v1\n");
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    await expect(saveProfile(d, "demo", "#!/bin/sh\necho v2\n")).rejects.toBeInstanceOf(ProfileError);
  } finally { restoreStderr(); }
  expect(seen.join("")).toContain("profile overwrite preservation failed, save refused");
  expect(readFileSync(join(d, "demo.sh"), "utf8")).toBe("#!/bin/sh\necho v1\n");
  expect((await listProfiles(d)).map((p) => p.script)).toEqual(["#!/bin/sh\necho v1\n"]);
});

test("a preservation copy cut short by a full disk does not stay in .trash as the newest version", async () => {
  const d = dir();
  const v1 = `#!/bin/sh\n# ${"x".repeat(64 * 1024)}\n`;
  await saveProfile(d, "demo", v1);
  // A file size limit stands in for the full disk: in both cases the file exists before the write
  // fails.
  const save = `import { saveProfile } from ${JSON.stringify(join(import.meta.dir, "..", "src", "profiles.ts"))};
    await saveProfile(process.env.PROFILES_AT ?? "", "demo", "#!/bin/sh\\necho v2\\n").then(() => console.log("saved"), (e: Error) => console.log(e.name, e.message));`;
  const child = Bun.spawnSync(["sh", "-c", 'trap "" XFSZ; ulimit -f 16; exec "$@"', "sh", process.execPath, "--no-env-file", "-e", save], { env: { ...process.env, PROFILES_AT: d }, timeout: 60_000 });
  const said = child.stdout.toString();
  // Where a copy is a clone, no byte is written and the limit cannot make it fail.
  if (!said.includes("saved")) expect(said).toContain("profile overwrite preservation failed, save refused: demo");
  expect(readdirSync(join(d, ".trash")).map((f) => readFileSync(join(d, ".trash", f), "utf8"))).toEqual(said.includes("saved") ? [v1] : []);
});

test("saveProfile refuses to replace a version it cannot read", async () => {
  if (getuid?.() === 0) {
    console.error("SKIP saveProfile unreadable-prior: running as root (uid 0), mode 0o000 stays readable so the premise cannot be constructed");
    return;
  }
  const d = dir();
  await saveProfile(d, "demo", "#!/bin/sh\necho v1\n");
  const { chmodSync: cf } = await import("node:fs");
  cf(join(d, "demo.sh"), 0o000);
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    await expect(saveProfile(d, "demo", "#!/bin/sh\necho v2\n")).rejects.toBeInstanceOf(ProfileError);
  } finally {
    restoreStderr();
    cf(join(d, "demo.sh"), 0o600);
  }
  // Read as ENOENT, EACCES would look like a first save and destroy v1 without
  // a word. v1 stays live (its mode is restored above).
  expect(seen.join("")).toContain("profile overwrite preservation failed, save refused");
  expect(readFileSync(join(d, "demo.sh"), "utf8")).toBe("#!/bin/sh\necho v1\n");
  expect(readdirSync(d)).not.toContain(".trash");
});

test("deleteProfile refuses when the move to the trash fails, and leaves the profile live", async () => {
  const d = dir();
  await saveProfile(d, "demo", "#!/bin/sh\necho v1\n");
  // A regular file named .trash makes the move fail. Unlinking instead would
  // lose the copy that docs/recovery.md promises.
  writeFileSync(join(d, ".trash"), "squat", { mode: 0o600 });
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    await expect(deleteProfile(d, "demo", () => 1700000000000)).rejects.toBeInstanceOf(ProfileError);
  } finally { restoreStderr(); }
  expect(seen.join("")).toContain("profile trash move failed, delete refused");
  expect(readFileSync(join(d, "demo.sh"), "utf8")).toBe("#!/bin/sh\necho v1\n");
  expect((await listProfiles(d)).map((p) => p.script)).toEqual(["#!/bin/sh\necho v1\n"]);
});

test("saveProfile validation: name, shebang, size and content rejections write nothing", async () => {
  const d = dir();
  for (const bad of ["../evil", "Demo", "-demo", "demo x", "a".repeat(41), ""]) {
    await expect(saveProfile(d, bad, "#!/bin/sh\n")).rejects.toThrow(ProfileError);
  }
  // Windows reserves these names; they match PROFILE_NAME and are refused all the same.
  for (const bad of ["aux", "con", "com1"]) {
    await expect(saveProfile(d, bad, "#!/bin/sh\n")).rejects.toThrow("except those that Windows reserves");
  }
  await expect(saveProfile(d, "demo", "echo hi\n")).rejects.toThrow("must start with a #!");
  await expect(saveProfile(d, "demo", 42)).rejects.toThrow("script must be text");
  await expect(saveProfile(d, "demo", `#!/bin/sh\n${"x".repeat(256 * 1024)}\n`)).rejects.toThrow("larger than");
  await expect(saveProfile(d, "demo", "#!/bin/sh\nx\u0000y\n")).rejects.toThrow("lone surrogate or NUL");
  await expect(saveProfile(d, "demo", "#!/bin/sh\nx\uD800y\n")).rejects.toThrow("lone surrogate or NUL");
  expect(readdirSync(d)).toEqual([]); // no file, and no tmp file either
});

test("saveProfile normalizes CRLF to LF, and deleteProfile is idempotent", async () => {
  const d = dir();
  const saved = await saveProfile(d, "demo", "#!/bin/sh\r\necho hi\r\n");
  expect(saved.script).toBe("#!/bin/sh\necho hi\n");
  expect(readFileSync(join(d, "demo.sh"), "utf8")).toBe("#!/bin/sh\necho hi\n");
  await deleteProfile(d, "demo", () => 1700000000000);
  // The script stays in `.trash` for a restore by hand and is not listed as a profile.
  expect(readdirSync(d)).toEqual([".trash"]);
  const trashed = readdirSync(join(d, ".trash"));
  expect(trashed).toHaveLength(1);
  expect(trashed[0]).toStartWith("demo.");
  expect(readFileSync(join(d, ".trash", defined(trashed[0])), "utf8")).toBe("#!/bin/sh\necho hi\n");
  expect(await listProfiles(d)).toEqual([]);
  await deleteProfile(d, "demo"); // already gone: no error
  await expect(deleteProfile(d, "../evil")).rejects.toThrow(ProfileError);
});

test("deleteProfile trash keeps only the newest copies and a rename restores the profile", async () => {
  const d = dir();
  let clock = 1700000000000;
  const now = () => clock;
  for (let i = 0; i < 40; i++) {
    await saveProfile(d, "demo", `#!/bin/sh\necho v${i}\n`);
    clock += 1000;
    await deleteProfile(d, "demo", now);
  }
  const trashed = readdirSync(join(d, ".trash")).sort();
  // Of 40 deletes exactly the 32 newest are kept (v8 to v39).
  expect(trashed.length).toBe(32);
  expect(new Set(trashed).size).toBe(32);
  // The restore of docs/recovery.md: rename the newest copy back.
  const newest = defined(trashed[trashed.length - 1]);
  const { renameSync } = await import("node:fs");
  renameSync(join(d, ".trash", newest), join(d, "demo.sh"));
  expect((await listProfiles(d)).map((p) => p.script)).toEqual(["#!/bin/sh\necho v39\n"]);
});

test("deletes at one clock instant keep every copy in the trash", async () => {
  const d = dir();
  const now = () => 1700000000000;
  await saveProfile(d, "demo", "#!/bin/sh\necho v0\n");
  await deleteProfile(d, "demo", now);
  await saveProfile(d, "demo", "#!/bin/sh\necho v1\n");
  await deleteProfile(d, "demo", now);
  const trashed = readdirSync(join(d, ".trash"))
    .map((f) => readFileSync(join(d, ".trash", f), "utf8")).sort();
  expect(trashed).toEqual(["#!/bin/sh\necho v0\n", "#!/bin/sh\necho v1\n"]);
});

test("the trash prune keeps the newest copies when stamps differ in length", async () => {
  const d = dir();
  // 36^7-1 has seven base-36 digits ("zzzzzzz"), and later stamps have eight. Without
  // padding the older ones sort last, and the prune would take the newest.
  const before = 36 ** 7 - 1000;
  const after = 36 ** 7 + 1000;
  for (let i = 0; i < 40; i++) {
    await saveProfile(d, "demo", `#!/bin/sh\necho v${i}\n`);
    await deleteProfile(d, "demo", () => (i < 20 ? before + i : after + i));
  }
  const trashed = readdirSync(join(d, ".trash"));
  expect(trashed).toHaveLength(32);
  const scripts = trashed.map((f) => readFileSync(join(d, ".trash", f), "utf8")).sort();
  expect(scripts).toEqual(Array.from({ length: 32 }, (_, i) => `#!/bin/sh\necho v${i + 8}\n`).sort());
});

test("past the cap, deletes at one clock instant keep the newest copies, and the newest one restores the last delete", async () => {
  const d = dir();
  const now = () => 1700000000000;
  for (let i = 0; i < 40; i++) {
    await saveProfile(d, "demo", `#!/bin/sh\necho v${i}\n`);
    await deleteProfile(d, "demo", now);
  }
  const trashed = readdirSync(join(d, ".trash")).sort();
  expect(trashed).toHaveLength(32);
  const scripts = trashed.map((f) => readFileSync(join(d, ".trash", f), "utf8")).sort();
  expect(scripts).toEqual(Array.from({ length: 32 }, (_, i) => `#!/bin/sh\necho v${i + 8}\n`).sort());
  // The restore of docs/recovery.md: the last name in order is the newest.
  const { renameSync } = await import("node:fs");
  renameSync(join(d, ".trash", defined(trashed[trashed.length - 1])), join(d, "demo.sh"));
  expect((await listProfiles(d)).map((p) => p.script)).toEqual(["#!/bin/sh\necho v39\n"]);
});

test("deleteProfile refuses a directory in the place of the profile", async () => {
  const d = dir();
  mkdirSync(join(d, "demo.sh"), { recursive: true });
  await expect(deleteProfile(d, "demo")).rejects.toThrow(ProfileError);
  expect(readdirSync(d)).toEqual(["demo.sh"]);
});

test("listProfiles skips a script that is not valid UTF-8 and serves no replacement characters", async () => {
  const d = dir();
  await saveProfile(d, "good", "#!/bin/sh\necho ok\n");
  // A latin-1 é (0xe9) and a 0xff.
  const { writeFileSync: wf } = await import("node:fs");
  wf(join(d, "bad.sh"), new Uint8Array([0x23, 0x21, 0x2f, 0x62, 0x69, 0x6e, 0x2f, 0x73, 0x68, 0x0a, 0xe9, 0xff, 0x0a]));
  const listed = await listProfiles(d);
  expect(listed.map((p) => p.name)).toEqual(["good"]);
});

test("listProfiles names the file with invalid UTF-8 that it skips in the log", async () => {
  const d = dir();
  await saveProfile(d, "good", "#!/bin/sh\necho ok\n");
  const { writeFileSync: wf } = await import("node:fs");
  wf(join(d, "bad.sh"), new Uint8Array([0x23, 0x21, 0x2f, 0x62, 0x69, 0x6e, 0x2f, 0x73, 0x68, 0x0a, 0xe9, 0xff, 0x0a]));
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const listed = await listProfiles(d);
    expect(listed.map((p) => p.name)).toEqual(["good"]);
  } finally {
    restoreStderr();
  }
  const objs = seen.flatMap((l) => l.trim().split("\n")).map((l) => {
    try { return JSON.parse(l) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; }
  });
  const skip = objs.find((o) => o.msg === "custom profile skipped: not valid UTF-8");
  expect(skip?.file).toBe("bad.sh");
});

test("saveProfile measures a script in the LF form that it stores", async () => {
  const d = dir();
  // Each line loses a byte: 11 + 2600*101 bytes come in, over the cap, and 10 + 2600*100 are
  // stored.
  const body = `#!/bin/sh\r\n${(`${"x".repeat(99)}\r\n`).repeat(2600)}`;
  expect(Buffer.byteLength(body)).toBeGreaterThan(256 * 1024);
  expect(Buffer.byteLength(body.replaceAll("\r\n", "\n"))).toBeLessThanOrEqual(256 * 1024);
  const saved = await saveProfile(d, "crlfcap", body);
  expect(saved.script).not.toContain("\r");
  expect(await listProfiles(d)).toEqual([{ name: "crlfcap", path: saved.path, script: saved.script }]);
  // Over the cap in the stored form, it is refused with CRLF or without.
  await expect(saveProfile(d, "toolarge", `#!/bin/sh\n${"x".repeat(256 * 1024)}\n`)).rejects.toThrow("larger than");
});

test("listProfiles skips one unreadable file (EACCES) and lists the rest", async () => {
  // Root can read a file of mode 0o000, so there is nothing to test as root.
  if (getuid?.() === 0) {
    console.error("SKIP listProfiles EACCES: running as root (uid 0), mode 0o000 stays readable so the premise cannot be constructed");
    return;
  }
  const d = dir();
  await saveProfile(d, "good", "#!/bin/sh\necho ok\n");
  const { writeFileSync: wf, chmodSync: cf } = await import("node:fs");
  wf(join(d, "locked.sh"), "#!/bin/sh\necho locked\n");
  cf(join(d, "locked.sh"), 0o000);
  try {
    const listed = await listProfiles(d);
    expect(listed.map((p) => p.name)).toEqual(["good"]);
  } finally {
    cf(join(d, "locked.sh"), 0o644);
  }
});

test("a profile file with a BOM is skipped, as saveProfile would refuse it", async () => {
  const d = dir();
  await saveProfile(d, "good", "#!/bin/sh\necho ok\n");
  const { writeFileSync: wf } = await import("node:fs");
  // The kernel wants "#!" at byte 0.
  wf(join(d, "bom.sh"), new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("#!/bin/sh\necho hi\n")]));
  const listed = await listProfiles(d);
  expect(listed.map((p) => p.name)).toEqual(["good"]);
  await expect(saveProfile(d, "bom2", "\uFEFF#!/bin/sh\necho hi\n")).rejects.toThrow("must start with a #!");
});

test("the log line for an unreadable profile has the injected clock's time", async () => {
  const d = dir();
  await saveProfile(d, "good", "#!/bin/sh\necho ok\n");
  const { writeFileSync: wf, chmodSync: cf } = await import("node:fs");
  wf(join(d, "locked.sh"), "#!/bin/sh\necho locked\n");
  cf(join(d, "locked.sh"), 0o000);
  const { lines: seen, restore: restoreStderr } = captureStderr();
  const run = async () => {
    seen.length = 0;
    await listProfiles(d, () => Date.parse("2026-12-11T13:40:00Z"));
    return seen.map((l) => JSON.parse(l.trim().split("\n").pop() ?? "{}") as Record<string, unknown>).filter((o) => o.msg === "custom profile skipped: unreadable");
  };
  try {
    const a = await run();
    const b = await run();
    expect(a).toHaveLength(1);
    expect(a[0]?.ts).toBe("2026-12-11T13:40:00.000Z");
    expect(a).toEqual(b);
    // The name of the tmp file is injected too; production uses the pid and a UUID.
    let n = 0;
    const mint = () => `replay-${++n}`;
    await saveProfile(d, "minted", "#!/bin/sh\necho minted\n", mint);
    expect(readFileSync(join(d, "minted.sh"), "utf8")).toBe("#!/bin/sh\necho minted\n");
    expect(readdirSync(d).filter((f) => f.includes(".tmp-"))).toEqual([]);
  } finally {
    cf(join(d, "locked.sh"), 0o644);
    restoreStderr();
  }
});

test("listProfiles logs the reason for every file it skips", async () => {
  const d = dir();
  await saveProfile(d, "good", "#!/bin/sh\necho ok\n");
  const { writeFileSync: wf, mkdirSync: mk } = await import("node:fs");
  mk(join(d, "squat"+"."+"sh"), { recursive: true });
  wf(join(d, "big"+"."+"sh"), `#!/bin/sh\n${"x".repeat(256 * 1024)}\n`);
  wf(join(d, "plain"+"."+"sh"), "echo hi\n");
  wf(join(d, "gpu_setup.sh"), "#!/bin/sh\n");
  wf(join(d, "README.md"), "my scripts\n");
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    const listed = await listProfiles(d);
    expect(listed.map((p) => p.name)).toEqual(["good"]);
  } finally { restoreStderr(); }
  const objs = seen.flatMap((l) => l.trim().split("\n")).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } });
  const byFile = (f: string) => objs.find((o) => typeof o.msg === "string" && String(o.msg).startsWith("custom profile skipped:") && o.file === f);
  expect(byFile("squat.sh")?.msg).toBe("custom profile skipped: not a regular file");
  expect(byFile("big.sh")?.msg).toBe("custom profile skipped: oversize");
  expect(Number(byFile("big.sh")?.size)).toBeGreaterThan(256 * 1024);
  expect(byFile("plain.sh")?.msg).toBe("custom profile skipped: no shebang");
  expect(byFile("gpu_setup.sh")?.msg).toBe("custom profile skipped: names are 1-40 lowercase letters, digits and hyphens, except those that Windows reserves (con, prn, aux, nul, com1 to com9, lpt1 to lpt9)");
  expect(byFile("README.md")).toBeUndefined();
  for (const o of [byFile("squat.sh"), byFile("big.sh"), byFile("plain.sh"), byFile("gpu_setup.sh")]) expect(o?.level).toBe("warn");
});
test("custom profile skip lines carry the request rid when listed inside a request", async () => {
  const d = dir();
  await saveProfile(d, "kept-rid", "#!/bin/sh\necho hi\n");
  // A file that is not UTF-8 beside a good one.
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(d, "broken.sh"), Buffer.from([0xff, 0xfe, 0x61]));
  const { lines: seen, restore: restoreStderr } = captureStderr();
  try {
    await runInRequest("rid-profile-1", null, async () => { await listProfiles(d); });
  } finally { restoreStderr(); }
  const objs = seen.map((l) => { try { return JSON.parse(l.trim()) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } }).filter((o) => o.msg === "custom profile skipped: not valid UTF-8");
  expect(objs).toHaveLength(1);
  expect(objs[0]?.rid).toBe("rid-profile-1");
  expect(objs[0]?.level).toBe("warn");
});

test("saveProfile compares bytes, so a latin-1 version is kept in the trash", async () => {
  // A latin-1 é (0xE9) decodes to U+FFFD, so compared as text the old file would equal
  // a new one with a real U+FFFD, and its bytes would be lost without a copy.
  const d = dir();
  try {
    writeFileSync(join(d, "demo.sh"), Buffer.from("#!/bin/sh\necho caf", "utf8"));
    const latin1 = Buffer.concat([Buffer.from("#!/bin/sh\necho caf"), Buffer.from([0xe9, 0x0a])]);
    writeFileSync(join(d, "demo.sh"), latin1);
    await saveProfile(d, "demo", "#!/bin/sh\necho caf�\n");
    const trashed = readdirSync(join(d, ".trash"));
    expect(trashed).toHaveLength(1);
    expect(readFileSync(join(d, ".trash", defined(trashed[0])))).toEqual(latin1);
  } finally {
    const { rmSync } = await import("node:fs");
    rmSync(d, { recursive: true, force: true });
  }
});

test("the prune keeps the newest trash copy when the clock steps back", async () => {
  const d = dir();
  let clock = 1700000000000;
  const now = () => clock;
  for (let i = 0; i < 35; i++) { await saveProfile(d, "demo", `#!/bin/sh\necho v${i}\n`, undefined, now); clock += 1000; }
  clock -= 3600000; // one hour back before the next save
  await saveProfile(d, "demo", "#!/bin/sh\necho v35\n", undefined, now);
  const trash = readdirSync(join(d, ".trash")).sort();
  expect(trash).toHaveLength(32);
  expect(readFileSync(join(d, ".trash", defined(trash.at(-1))), "utf8")).toBe("#!/bin/sh\necho v34\n");
});

test("the prune keeps the newest trash copy when an earlier run's stamps are ahead of the clock", async () => {
  const d = dir();
  const trash = join(d, ".trash");
  mkdirSync(trash);
  // A full trash from an earlier process, whose stamps this one has not seen.
  const earlier = 1_800_000_000_000;
  for (let i = 0; i < 32; i++) writeFileSync(join(trash, `demo.${(earlier + i).toString(36).padStart(11, "0")}.sh`), `#!/bin/sh\necho old${i}\n`);
  const now = () => 1_700_000_000_000;
  await saveProfile(d, "demo", "#!/bin/sh\necho v1\n", undefined, now);
  await saveProfile(d, "demo", "#!/bin/sh\necho v2\n", undefined, now);
  await deleteProfile(d, "demo", now);
  const names = readdirSync(trash).sort();
  expect(names).toHaveLength(32);
  expect(names.slice(-2).map((f) => readFileSync(join(trash, f), "utf8"))).toEqual(["#!/bin/sh\necho v1\n", "#!/bin/sh\necho v2\n"]);
});

test("a file in the trash whose name is no stamp neither moves later stamps nor gets overwritten", async () => {
  const d = dir();
  const trash = join(d, ".trash");
  mkdirSync(trash);
  // As a base-36 number "zzzzzzzzzzz" is past any clock and past the safe integers.
  writeFileSync(join(trash, "demo.zzzzzzzzzzz.sh"), "#!/bin/sh\necho mine\n");
  await saveProfile(d, "demo", "#!/bin/sh\necho v1\n");
  await deleteProfile(d, "demo", () => 1_700_000_000_000);
  expect(readdirSync(trash).sort()).toEqual(["demo.000loyw3v28.sh", "demo.zzzzzzzzzzz.sh"]);
  expect(readFileSync(join(trash, "demo.zzzzzzzzzzz.sh"), "utf8")).toBe("#!/bin/sh\necho mine\n");
});

test("saveProfile refuses a FIFO or directory on the profile path instead of waiting on it", async () => {
  const d = dir();
  // Reading a FIFO that nobody writes never returns, and would block every later save and delete of that
  // name.
  expect(Bun.spawnSync(["mkfifo", join(d, "pipe.sh")]).exitCode).toBe(0);
  mkdirSync(join(d, "folder.sh"));
  for (const name of ["pipe", "folder"]) {
    await expect(saveProfile(d, name, "#!/bin/sh\necho hi\n")).rejects.toThrow(`profile path is not a regular file: ${name}`);
  }
  expect(readdirSync(d).sort()).toEqual(["folder.sh", "pipe.sh"]);
});

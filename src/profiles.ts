/** Custom profiles: one script each in the profiles directory, launched as the `PROFILE` path of `sortie run` (`launchArgv`). */
import { defined } from "../defined.ts";
import { codepoint } from "../codepoint.ts";
import { chmod, copyFile, mkdir, open, readdir, realpath, rm, stat, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { errFields, logLine } from "./log.ts";
import { ridField } from "./requestctx.ts";
import { errnoCode } from "./errno.ts";
import { bounded } from "./concurrency.ts";
import { hasLoneSurrogate } from "./text.ts";

/** Profile name shape: 1 to 40 lowercase letters, digits and hyphens, starting with a letter or digit. */
export const PROFILE_NAME: RegExp = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Names of Windows devices, reserved in every directory with any extension. */
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_SCRIPT_BYTES = 256 * 1024;
/** Profile files `listProfiles` reads at once: one descriptor per entry of a large directory would run out of them (EMFILE). */
const LIST_PARALLEL = 16;
const EXT = ".sh";
/** Where a deleted or overwritten profile goes, inside `dir`, so it can be recovered by hand; see `docs/recovery.md`. */
const TRASH_DIR = ".trash";
const TRASH_KEEP = 32;

export class ProfileError extends Error {}

export type CustomProfile = { name: string; path: string; script: string };

const NAME_RULE = "names are 1-40 lowercase letters, digits and hyphens, except those that Windows reserves (con, prn, aux, nul, com1 to com9, lpt1 to lpt9)";
const validName = (name: string): boolean => PROFILE_NAME.test(name) && !RESERVED_NAME.test(name);

function pathOf(dir: string, name: string): string {
  if (!validName(name)) throw new ProfileError(`profile ${NAME_RULE}`);
  return join(dir, name + EXT);
}

// Saves and deletes of one profile run one after the other, those of different profiles in
// parallel. Interleaved, a save that renames after a delete has returned would bring back the
// profile the delete reported gone. The entry of a path goes when nothing waits on it.
const profileChains = new Map<string, Promise<unknown>>();
function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = profileChains.get(key) ?? Promise.resolve();
  // The failure of the operation before was reported to its own caller; it is logged here and
  // does not stop this one.
  const run = prev.catch((e: unknown) => {
    logLine("warn", "profile operation predecessor failed", { ...ridField(), ...errFields(e) });
  }).then(fn);
  const tail = run.catch(() => {});
  profileChains.set(key, tail);
  void tail.then(() => {
    if (profileChains.get(key) === tail) profileChains.delete(key);
  });
  return run;
}

/** Every custom profile in `dir`, in name order: regular `*.sh` files, or links to one, that a save could have written. The others are skipped with a log line. A missing `dir` holds no profiles. `now` stamps the log lines. */
export async function listProfiles(dir: string, now: () => number = () => Date.now()): Promise<CustomProfile[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if (errnoCode(e) === "ENOENT") return [];
    throw e;
  }
  const files = names.sort(codepoint).filter((f) => f.endsWith(EXT));
  const found = await bounded(files.length, LIST_PARALLEL, async (i) => {
      const f = defined(files[i]);
      if (!validName(f.slice(0, -EXT.length))) {
        logLine("warn", `custom profile skipped: ${NAME_RULE}`, { ...ridField(), file: f }, undefined, now);
        return null;
      }
      try {
        // Checked before the read, which would block forever on a FIFO. `stat` follows a link
        // to its script.
        const st = await stat(join(dir, f));
        if (!st.isFile()) {
          logLine("warn", "custom profile skipped: not a regular file", { ...ridField(), file: f }, undefined, now);
          return null;
        }
        // `saveProfile` refuses a larger script, so do not read one either.
        if (st.size > MAX_SCRIPT_BYTES) {
          logLine("warn", "custom profile skipped: oversize", { ...ridField(), file: f, size: st.size }, undefined, now);
          return null;
        }
        // Fatal UTF-8: U+FFFD in place of invalid bytes would show another script than the one
        // sortie runs. The BOM is kept, so a script behind one fails the shebang check below,
        // as the kernel wants "#!" at byte 0.
        const bytes = await Bun.file(join(dir, f)).bytes();
        let script: string;
        try {
          script = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        } catch (e) {
          logLine("warn", "custom profile skipped: not valid UTF-8", { ...ridField(), file: f, ...errFields(e) }, undefined, now);
          return null;
        }
        if (!script.startsWith("#!")) {
          logLine("warn", "custom profile skipped: no shebang", { ...ridField(), file: f }, undefined, now);
          return null;
        }
        return { name: f.slice(0, -EXT.length), path: join(dir, f), script };
      } catch (e) {
        // One unreadable file must not fail the whole list. ENOENT is a delete since `readdir`
        // and needs no line.
        if (errnoCode(e) === "ENOENT") return null;
        logLine("warn", "custom profile skipped: unreadable", { ...ridField(), file: f, ...errFields(e) }, undefined, now);
        return null;
      }
    });
  return found.filter((p): p is CustomProfile => p !== null);
}

/** Fsyncs a directory, so a rename inside it survives a power loss. Some filesystems (network mounts) refuse that: the rename stands without the guarantee, and the log says so. */
async function fsyncDir(dir: string, now?: () => number): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(dir, "r");
  } catch (e) {
    logLine("warn", "profile directory fsync skipped: cannot open directory", { ...ridField(), dir, ...errFields(e) }, undefined, now);
    return;
  }
  try {
    await handle.sync();
  } catch (e) {
    logLine("warn", "profile directory fsync unsupported", { ...ridField(), dir, ...errFields(e) }, undefined, now);
  } finally {
    await handle.close().catch((e: unknown) => {
      logLine("warn", "profile directory handle close failed", { ...ridField(), dir, ...errFields(e) }, undefined, now);
    });
  }
}

/** Epoch-ms stamp and same-stamp sequence number in the trash file name `f` of profile `name` (`_000001` form, legacy `-2` form, 0 when bare). An unparseable stamp is -1. */
function trashKey(f: string, name: string): [stamp: number, seq: number] {
  const tail = f.slice(name.length + 1, -EXT.length);
  const m = /[-_](\d+)$/.exec(tail);
  const stamp = Number.parseInt(m ? tail.slice(0, -m[0].length) : tail, 36);
  return [Number.isFinite(stamp) ? stamp : -1, m ? Number(m[1]) : 0];
}

/** Path for the next trash copy of `name`: `<name>.<stamp>.sh`, the stamp zero-padded so that name order is time order. Copies with the same stamp get `_000001`, `_000002` and so on, one past the largest there: a free lower number would sort oldest and be pruned first. When the clock is behind the newest stamp in the trash (stepped back, also across a restart, or not finite) the new stamp is one past that, so the copy being made, the only restore point, never sorts oldest. */
async function trashDest(trash: string, name: string, now: () => number): Promise<string> {
  let newest = -1;
  let seq = -1;
  for (const f of await readdir(trash)) {
    if (!f.startsWith(`${name}.`) || !f.endsWith(EXT)) continue;
    const [stamp, n] = trashKey(f, name);
    // A name past safe integers is some other file, not a stamp: `+ 1` could not get past it.
    if (stamp < newest || !Number.isSafeInteger(stamp + 1)) continue;
    seq = stamp === newest ? Math.max(seq, n) : n;
    newest = stamp;
  }
  const at = now();
  let stamp = Number.isFinite(at) && at >= 0 ? Math.trunc(at) : 0;
  if (stamp < newest) stamp = newest + 1;
  const suffix = stamp === newest ? `_${String(seq + 1).padStart(6, "0")}` : "";
  return join(trash, `${name}.${stamp.toString(36).padStart(11, "0")}${suffix}${EXT}`);
}

/** Whether a profile exists at `path`: a regular file, or a symlink to one. Anything else there (a directory, a FIFO whose read never returns) is refused, as `listProfiles` skips it. */
async function profileExists(path: string, name: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) throw new ProfileError(`profile path is not a regular file: ${name}`);
    return true;
  } catch (e) {
    if (errnoCode(e) === "ENOENT") return false;
    throw e;
  }
}

/** Writes `script` as profile `name` in `dir` and returns it as stored. A different script already there is first copied to `<dir>/.trash/` (newest `TRASH_KEEP` kept per name), so an overwrite can be undone by renaming the copy back. If that copy fails the save is refused (`ProfileError`, live file untouched), as it would destroy the only restore point; see `docs/recovery.md`. `now` stamps the copy, and `mintTmp` lets a test name the temp file. */
export async function saveProfile(dir: string, name: string, script: unknown, mintTmp?: () => string, now: () => number = () => Date.now()): Promise<CustomProfile> {
  const path = pathOf(dir, name);
  return serialize(path, () => saveProfileLocked(dir, name, script, mintTmp, now));
}

async function saveProfileLocked(dir: string, name: string, script: unknown, mintTmp: (() => string) | undefined, now: () => number): Promise<CustomProfile> {
  const path = pathOf(dir, name);
  if (typeof script !== "string") throw new ProfileError("script must be text");
  // A BOM fails here too: the "#!" must be at byte 0.
  if (!script.startsWith("#!")) throw new ProfileError("script must start with a #! line (sortie runs it directly)");
  // Either would be stored as other bytes than were checked.
  if (hasLoneSurrogate(script) || script.includes("\u0000")) throw new ProfileError("script contains a lone surrogate or NUL character");
  // LF only: a CRLF shebang line fails to exec on the Linux machines profiles run on.
  const lf = script.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  // The stored form counts, as in `listProfiles`: every CRLF pair is one byte shorter there.
  if (Buffer.byteLength(lf) > MAX_SCRIPT_BYTES) throw new ProfileError(`script is larger than ${MAX_SCRIPT_BYTES} bytes`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // The same script again (a retry after a lost response, a double click) changes nothing: no
  // new inode, no trash copy. Compared as bytes, since text decoded with U+FFFD could make two
  // different scripts equal. A prior that cannot be read is `null`, which the block below
  // refuses to overwrite.
  const lfBytes = new TextEncoder().encode(lf);
  const priorBytes = await profileExists(path, name).then((there) => (there ? Bun.file(path).bytes() : undefined)).catch((e: unknown) => {
    if (e instanceof ProfileError) throw e;
    return errnoCode(e) === "ENOENT" ? undefined : null;
  });
  if (priorBytes !== undefined && priorBytes !== null && Buffer.compare(priorBytes, lfBytes) === 0) return { name, path, script: lf };
  try {
    // `serialize` holds this path until the call returns, so the file is still the one read
    // above.
    if (priorBytes === null) throw new Error("prior profile unreadable");
    const prior = priorBytes;
    if (prior !== undefined) {
      const trash = join(dir, TRASH_DIR);
      await mkdir(trash, { recursive: true, mode: 0o700 });
      const dest = await trashDest(trash, name, now);
      try {
        await copyFile(path, dest);
        // `copyFile` keeps the mode of the source. A script made by hand as 0644 would leave
        // its copy readable by everyone, with any secret in it, for as long as the trash keeps
        // it. The manager writes 0700.
        await chmod(dest, 0o700);
      } catch (e) {
        // A full disk leaves the copy empty or cut. Kept, it would be the newest version a
        // restore picks, and each retry would push a whole one out of the trash.
        await rm(dest, { force: true }).catch((cleanupErr: unknown) => {
          logLine("warn", "profile preservation copy cleanup failed", { ...ridField(), file: `${name}${EXT}`, ...errFields(cleanupErr), cause: errFields(e).error }, undefined, now);
        });
        throw e;
      }
      // Synced before the rename below, or a power loss could keep the new script and lose the
      // copy. A filesystem that refuses the sync gets a log line; the copy stands.
      const handle = await open(dest, "r+").catch((e: unknown) => {
        logLine("warn", "profile preservation copy fsync skipped: cannot open copy", { ...ridField(), file: `${name}${EXT}`, ...errFields(e) }, undefined, now);
        return null;
      });
      if (handle) {
        try { await handle.sync(); } catch (e) {
          logLine("warn", "profile preservation copy fsync unsupported", { ...ridField(), file: `${name}${EXT}`, ...errFields(e) }, undefined, now);
        } finally {
          await handle.close().catch((e: unknown) => {
            logLine("warn", "profile preservation copy handle close failed", { ...ridField(), file: `${name}${EXT}`, ...errFields(e) }, undefined, now);
          });
        }
      }
      await fsyncDir(trash, now);
      await pruneTrash(trash, name, now).catch((e: unknown) => {
        logLine("warn", "profile trash prune failed", { ...ridField(), file: name, ...errFields(e) }, undefined, now);
      });
    }
  } catch (e) {
    logLine("warn", "profile overwrite preservation failed, save refused", { ...ridField(), file: `${name}${EXT}`, ...errFields(e) }, undefined, now);
    throw new ProfileError(`profile overwrite preservation failed, save refused: ${name}`);
  }
  // A linked profile (from a dotfiles checkout, say) keeps its link: the file behind it gets the script. A dangling link is replaced.
  const target = await realpath(path).catch((e: unknown) => { if (errnoCode(e) === "ENOENT") return path; throw e; });
  // Written beside the target, synced and renamed, so that a crash never leaves half a script for
  // the next launch. The name differs per call: two saves must not rename each other's file.
  const tmp = `${target}.tmp-${mintTmp ? mintTmp() : `${process.pid}-${Bun.randomUUIDv7()}`}`;
  try {
    const handle = await open(tmp, "w", 0o700);
    // Not in a `finally`: a failed close there would replace the error of a failed write
    // (ENOSPC), which is the one to report. After a good write a failed close still fails the
    // save, as bytes may be lost.
    let primary: unknown;
    try {
      await handle.writeFile(lf);
      await handle.sync();
    } catch (e) {
      primary = e;
    }
    await handle.close().catch((closeErr: unknown) => {
      if (primary !== undefined) {
        logLine("warn", "profile tmp handle close failed after save failure", { ...ridField(), file: name, ...errFields(closeErr), cause: errFields(primary).error }, undefined, now);
      } else {
        primary = closeErr;
      }
    });
    if (primary !== undefined) throw primary;
    await rename(tmp, target);
    await fsyncDir(dirname(target), now);
  } catch (e) {
    await rm(tmp, { force: true }).catch((cleanupErr: unknown) => {
      // Left behind, the temp file stays in the directory: name it.
      logLine("warn", "profile tmp cleanup failed after save failure", { ...ridField(), file: name, ...errFields(cleanupErr), cause: errFields(e).error }, undefined, now);
    });
    throw e;
  }
  return { name, path, script: lf };
}

/** Deletes profile `name` from `dir`; a missing one is no error. The file moves to `<dir>/.trash/<name>.<timestamp>.sh` (newest `TRASH_KEEP` kept per name), so a delete can be undone by renaming it back; the trash never lists as a profile. If the move fails the delete is refused (`ProfileError`, live file untouched): unlinking would destroy the only restore point. */
export async function deleteProfile(dir: string, name: string, now: () => number = () => Date.now()): Promise<void> {
  const path = pathOf(dir, name);
  return serialize(path, () => deleteProfileLocked(dir, name, now));
}

async function deleteProfileLocked(dir: string, name: string, now: () => number): Promise<void> {
  const path = pathOf(dir, name);
  if (!(await profileExists(path, name))) return;
  const trash = join(dir, TRASH_DIR);
  try {
    await mkdir(trash, { recursive: true, mode: 0o700 });
    await rename(path, await trashDest(trash, name, now));
  } catch (e) {
    logLine("warn", "profile trash move failed, delete refused", { ...ridField(), file: `${name}${EXT}`, ...errFields(e) }, undefined, now);
    throw new ProfileError(`profile trash move failed, delete refused: ${name}`);
  }
  await fsyncDir(dir, now);
  await fsyncDir(trash, now);
  await pruneTrash(trash, name, now).catch((e: unknown) => {
    // The file has moved already, so the delete stands; the trash holds more copies than it
    // should.
    logLine("warn", "profile trash prune failed", { ...ridField(), file: name, ...errFields(e) }, undefined, now);
  });
}

/** Keeps the newest `TRASH_KEEP` trashed copies of one profile. Fsyncs the trash afterwards, or a power loss could bring back a pruned copy. */
async function pruneTrash(trash: string, name: string, now?: () => number): Promise<void> {
  // By stamp, then sequence number, not by name: base36 sorts as text only at equal length,
  // and a stamp without padding would sort wrong. A stamp that cannot be read sorts oldest.
  const stamped = (await readdir(trash))
    .filter((f) => f.startsWith(`${name}.`) && f.endsWith(EXT))
    .map((f) => ({ f, key: trashKey(f, name) }))
    .sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1]);
  const pruned = stamped.slice(0, Math.max(0, stamped.length - TRASH_KEEP));
  for (const { f } of pruned) {
    await rm(join(trash, f), { force: true });
  }
  if (pruned.length) await fsyncDir(trash, now);
}

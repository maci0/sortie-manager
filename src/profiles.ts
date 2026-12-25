/** One script per custom profile in the profiles directory. Launched as the `PROFILE` path on `sortie run`; see `launchArgv`. */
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
/** Windows reserves these device names (with any extension) as files on every directory. */
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_SCRIPT_BYTES = 256 * 1024;
/** Profile files stat+read at once by `listProfiles`: an unbounded `Promise.all` over a hostile directory opened a descriptor per entry (EMFILE), so the reads now run through `bounded` like the Nomad fan-out. */
const LIST_PARALLEL = 16;
const EXT = ".sh";
/** Deleted profiles move here (inside `dir`) instead of vanishing, for manual recovery; see `docs/recovery.md`. */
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

// Per-path tail promise: saves/deletes of one profile serialize (one chain per
// path, dropped when idle), while different names still run in parallel. A
// save's write+rename and a delete's stat+rm must not interleave: an in-flight
// save renaming after a delete's ENOENT return resurrects the profile the
// delete just reported gone.
const profileChains = new Map<string, Promise<unknown>>();
function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = profileChains.get(key) ?? Promise.resolve();
  // The tail below swallows the prior run's failure so the chain keeps moving;
  // name that failure here (it was already reported to its own caller) instead
  // of silently discarding it: a prior save/delete failure pivots here.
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

/** Every custom profile in `dir` (regular `*.sh` files whose names pass `PROFILE_NAME`), in name order. A missing dir reads as no profiles, not an error; a file deleted mid-list is skipped. `now` stamps the skip log lines so a replay fixes them. */
export async function listProfiles(dir: string, now: () => number = () => Date.now()): Promise<CustomProfile[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if (errnoCode(e) === "ENOENT") return [];
    throw e;
  }
  // Reads share a bounded pool: one slow file no longer holds up the rest, and sorted names
  // keep the result order. A file deleted after readdir (a concurrent DELETE) is skipped,
  // not an error for the whole list.
  const files = names.sort(codepoint).filter((f) => f.endsWith(EXT));
  const found = await bounded(files.length, LIST_PARALLEL, async (i) => {
      const f = defined(files[i]);
      if (!validName(f.slice(0, -EXT.length))) {
        logLine("warn", `custom profile skipped: ${NAME_RULE}`, { ...ridField(), file: f }, undefined, now);
        return null;
      }
      try {
        // Only a regular file is a profile: a directory, FIFO or device named *.sh must be
        // skipped, never read (a FIFO read blocks forever; a directory read throws). `stat`
        // follows symlinks, so a symlink to a regular script still lists.
        const st = await stat(join(dir, f));
        if (!st.isFile()) {
          logLine("warn", "custom profile skipped: not a regular file", { ...ridField(), file: f }, undefined, now);
          return null;
        }
        // Cap before reading: `saveProfile` refuses scripts over MAX_SCRIPT_BYTES, so a larger
        // file on disk was never saved through here — skip it instead of buffering it whole
        // (and decoding past the cap) on every list.
        if (st.size > MAX_SCRIPT_BYTES) {
          logLine("warn", "custom profile skipped: oversize", { ...ridField(), file: f, size: st.size }, undefined, now);
          return null;
        }
        // Explicit UTF-8 with fatal decoding below: a script written as latin-1 or with torn
        // bytes must be skipped as unreadable, not served with silent U+FFFD replacements that
        // change the script sortie would run. A BOM-led script is unreadable for the same reason
        // (the kernel shebang lookup wants "#!" at byte 0): skip it here instead of listing a
        // script no save could produce and no exec could run.
        const bytes = await Bun.file(join(dir, f)).bytes();
        let script: string;
        try {
          script = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        } catch (e) {
          // Skipped like the unreadable forms below, but logged: a profile hand-written in
          // latin-1 would otherwise vanish from the list with no trace anywhere.
          logLine("warn", "custom profile skipped: not valid UTF-8", { ...ridField(), file: f, ...errFields(e) }, undefined, now);
          return null;
        }
        if (!script.startsWith("#!")) {
          logLine("warn", "custom profile skipped: no shebang", { ...ridField(), file: f }, undefined, now);
          return null;
        }
        return { name: f.slice(0, -EXT.length), path: join(dir, f), script };
      } catch (e) {
        // One unreadable file (EACCES, EIO, a race past stat) must not fail the whole
        // list via Promise.all: skip it like the other unreadable forms (invalid UTF-8,
        // oversize, non-regular) instead of rejecting every profile. ENOENT is the
        // expected delete race (silent); other failures are logged with the file named
        // so a silently-missing profile is diagnosable. log.ts imports nothing from
        // here, so no cycle; the ALS rid rides along when listed inside a request.
        if (errnoCode(e) === "ENOENT") return null;
        logLine("warn", "custom profile skipped: unreadable", { ...ridField(), file: f, ...errFields(e) }, undefined, now);
        return null;
      }
    });
  return found.filter((p): p is CustomProfile => p !== null);
}

/** Fsync a directory so a rename inside it survives power loss. Filesystems that refuse a directory fsync (some network mounts) keep the rename but lose only that guarantee. A failed open, sync, or close is logged with the dir. The rename stands, durability does not, and the operator must know. */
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

/** Next trash destination for `name`: `<name>.<stamp>.sh`, the stamp zero-padded so name order is chronological, and a zero-padded `_000001`, `_000002`, … suffix one past the largest present when copies share a stamp (never the lowest free slot, which would sort oldest and be pruned first). A clock behind the newest stamp in the trash (stepped back, also across a server restart, or not finite) stamps one past it instead, so deletion order decides which copies `pruneTrash` keeps: the copy being made is the only restore point and must not sort oldest. */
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

/** Writes `script` as profile `name` in `dir` and returns it as stored. Serialized per profile path against a concurrent delete; `mintTmp` is the test seam for the tmp-file name. When a different script already lives at the path, the prior version is first copied to `<dir>/.trash/` (newest `TRASH_KEEP` kept per name) so an overwrite stays recoverable by renaming it back, like a delete; a failed preservation copy refuses the save (`ProfileError`, live file untouched) rather than destroying the only restore point and reporting success; see `docs/recovery.md`. `now` stamps that copy. */
export async function saveProfile(dir: string, name: string, script: unknown, mintTmp?: () => string, now: () => number = () => Date.now()): Promise<CustomProfile> {
  const path = pathOf(dir, name);
  return serialize(path, () => saveProfileLocked(dir, name, script, mintTmp, now));
}

async function saveProfileLocked(dir: string, name: string, script: unknown, mintTmp: (() => string) | undefined, now: () => number): Promise<CustomProfile> {
  const path = pathOf(dir, name);
  if (typeof script !== "string") throw new ProfileError("script must be text");
  // A leading U+FEFF (a BOM in the source text) fails this check: it is not "#!" at byte 0.
  if (!script.startsWith("#!")) throw new ProfileError("script must start with a #! line (sortie runs it directly)");
  // A lone surrogate or NUL would be rewritten or truncated on write: reject instead of storing different bytes than validated.
  if (hasLoneSurrogate(script) || script.includes("\u0000")) throw new ProfileError("script contains a lone surrogate or NUL character");
  // LF only: a CRLF shebang line fails to exec on the Linux machines profiles run on.
  const lf = script.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  // Size the stored LF form (what listProfiles caps on disk): sizing the CRLF input would
  // reject a script whose stored bytes fit, because every CRLF pair shrinks by one byte.
  if (Buffer.byteLength(lf) > MAX_SCRIPT_BYTES) throw new ProfileError(`script is larger than ${MAX_SCRIPT_BYTES} bytes`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Idempotent re-save: a byte-identical retry (a lost PUT response, a double
  // click that slips the disabled button) returns the stored profile without
  // rewriting it. The overwrite below would otherwise churn the file (new
  // inode/mtime) on every replay for no state change, and under a frozen
  // clock a later identical save of the preserved prior would mint the same
  // trash name the first change created. Only the equality matters here; a
  // read failure other than ENOENT falls through to the preservation block
  // below, which names it and refuses the save like a first overwrite.
  const lfBytes = new TextEncoder().encode(lf);
  const priorBytes = await profileExists(path, name).then((there) => (there ? Bun.file(path).bytes() : undefined)).catch((e: unknown) => {
    if (e instanceof ProfileError) throw e;
    return errnoCode(e) === "ENOENT" ? undefined : null;
  });
  if (priorBytes !== undefined && priorBytes !== null && Buffer.compare(priorBytes, lfBytes) === 0) return { name, path, script: lf };
  // Write then rename + fsync(file, dir), so a crash never leaves a half-written or
  // zero-length script for the next launch, and the rename itself survives power loss.
  // Unique per call, not per process: concurrent saves of one name must not share a tmp path (and rename away) one tmp file.
  // `mintTmp` is the injectable uniqueness seam: a test or simulation passes a
  // deterministic source so a replay leaves no pid/UUID in the tmp path an error
  // can name; production mints from `crypto.randomUUID` (never a credential, the
  // name is transient) so concurrent processes still cannot collide.
  // Preserve the version an overwrite would silently destroy: a bug or a
  // fat-fingered script replace is logical corruption, and the trash copy is
  // the only pre-overwrite snapshot (see docs/recovery.md). Copy (not move) so
  // the live file stays in place until the renamed replacement lands, and
  // skip when the stored bytes already equal the new script (a no-op save
  // must not churn the trash). A preservation failure refuses the save
  // below, like a failed delete trash move: destroying the only restore
  // point while reporting success would be silent data loss.
  try {
    // Preserve from the bytes read above: `serialize` holds this path against a
    // concurrent save/delete until this call returns, so the file cannot change
    // between that read and here. Only a missing prior is the benign "nothing
    // to preserve" case; any other read failure above folded to `null` and
    // must name itself before the overwrite below destroys the only copy —
    // folding it into `undefined` would read exactly like that first save,
    // silently. (Byte-compare, not a lossy text read: decoding with U+FFFD
    // replacements could equate distinct bytes and skip the copy.)
    if (priorBytes === null) throw new Error("prior profile unreadable");
    const prior = priorBytes;
    if (prior !== undefined) {
      const trash = join(dir, TRASH_DIR);
      await mkdir(trash, { recursive: true, mode: 0o700 });
      const dest = await trashDest(trash, name, now);
      try {
        await copyFile(path, dest);
        // `copyFile` preserves the source mode: a hand-chmodded 0644 live script (the
        // manager only ever writes 0700) would otherwise make its only pre-overwrite
        // restore point world-readable for the trash's whole 32-copy life, leaking any
        // secret the script embeds beyond the private profiles dir. Pin the copy to the
        // 0700 the live write uses before anything else can read it as preserved; a
        // chmod failure refuses the save like a failed copy (live file untouched).
        await chmod(dest, 0o700);
      } catch (e) {
        // A full disk leaves the copy empty or cut. Kept, it would be the newest version a
        // restore picks, and each retry would push a whole one out of the trash.
        await rm(dest, { force: true }).catch((cleanupErr: unknown) => {
          logLine("warn", "profile preservation copy cleanup failed", { ...ridField(), file: `${name}${EXT}`, ...errFields(cleanupErr), cause: errFields(e).error }, undefined, now);
        });
        throw e;
      }
      // The preservation copy is this save's only pre-overwrite restore point (docs/recovery.md):
      // fsync its bytes before the rename below lands, like the live write's handle.sync(),
      // or a power loss after a reported save can lose the copy while keeping the replacement.
      // Best-effort like fsyncDir: a filesystem that refuses the sync logs it and the copy
      // stands, so a refusal here must not fail a copy the bytes already reached.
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
    // The preservation copy is the only pre-overwrite restore point
    // (docs/recovery.md): a failed copy must refuse the overwrite, never
    // destroy the prior version and report success — the same refusal
    // `deleteProfileLocked` gives a failed trash move, so no save or
    // delete path hard-destroys a profile past its restore point. The
    // live file stays in place and listed; the caller fixes the trash
    // dir and retries.
    logLine("warn", "profile overwrite preservation failed, save refused", { ...ridField(), file: `${name}${EXT}`, ...errFields(e) }, undefined, now);
    throw new ProfileError(`profile overwrite preservation failed, save refused: ${name}`);
  }
  // A linked profile (from a dotfiles checkout, say) keeps its link: the file behind it gets the script. A dangling link is replaced.
  const target = await realpath(path).catch((e: unknown) => { if (errnoCode(e) === "ENOENT") return path; throw e; });
  const tmp = `${target}.tmp-${mintTmp ? mintTmp() : `${process.pid}-${Bun.randomUUIDv7()}`}`;
  try {
    const handle = await open(tmp, "w", 0o700);
    // Close in its own catch, not `finally`: a close failure after a failed
    // write/sync would replace the primary cause in the `finally` (the caller
    // then sees EBADF-on-close, never the ENOSPC write that broke the save),
    // and a close failure after a good write/sync must still fail the save
    // (unflushed bytes may be lost) rather than rename a torn tmp into place.
    // A primary failure stands; its close failure is named beside it.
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
      // The save failure stands; a failed tmp cleanup would leave an orphan
      // `*.tmp-*` file the next list must skip, so name it instead of hiding it.
      logLine("warn", "profile tmp cleanup failed after save failure", { ...ridField(), file: name, ...errFields(cleanupErr), cause: errFields(e).error }, undefined, now);
    });
    throw e;
  }
  return { name, path, script: lf };
}

/** Deletes profile `name` from `dir` if it exists; a missing profile is not an error. Serialized per profile path against a concurrent save. The file moves to `<dir>/.trash/<name>.<timestamp>.sh` (newest `TRASH_KEEP` kept per name) instead of being unlinked, so an accidental or malicious delete is recoverable by renaming it back; the trash never lists as a profile. If the trash move fails the delete is refused (`ProfileError`, live file untouched) rather than hard-unlinking past the only restore point. */
export async function deleteProfile(dir: string, name: string, now: () => number = () => Date.now()): Promise<void> {
  const path = pathOf(dir, name);
  return serialize(path, () => deleteProfileLocked(dir, name, now));
}

async function deleteProfileLocked(dir: string, name: string, now: () => number): Promise<void> {
  const path = pathOf(dir, name);
  if (!(await profileExists(path, name))) return;
  // Soft-delete to the trash, never an unlink: a mistaken DELETE (or a fat-fingered
  // one) stays recoverable until the operator removes `.trash`. The destination is
  // unique per call; a failed move refuses the delete (below), never hard-removes.
  const trash = join(dir, TRASH_DIR);
  try {
    await mkdir(trash, { recursive: true, mode: 0o700 });
    await rename(path, await trashDest(trash, name, now));
  } catch (e) {
    // The trash move failed (trash dir unwritable, cross-device rename, ...):
    // refuse the delete instead of hard-unlinking. The soft-delete to trash is
    // the only restore point for a mistaken DELETE (docs/recovery.md); a hard
    // fallback would report success while destroying the script irrecoverably
    // — exactly the logical-corruption/mistaken-delete disaster the trash exists
    // for. Leaving the live file in place keeps it listed and launchable, and
    // the caller sees a failure it can retry after fixing the trash dir.
    logLine("warn", "profile trash move failed, delete refused", { ...ridField(), file: `${name}${EXT}`, ...errFields(e) }, undefined, now);
    throw new ProfileError(`profile trash move failed, delete refused: ${name}`);
  }
  await fsyncDir(dir, now);
  await fsyncDir(trash, now);
  await pruneTrash(trash, name, now).catch((e: unknown) => {
    // Best-effort by design (the file already moved), but a prune failure
    // leaves the trash over its keep cap: name it instead of swallowing.
    logLine("warn", "profile trash prune failed", { ...ridField(), file: name, ...errFields(e) }, undefined, now);
  });
}

/** Keep only the newest `TRASH_KEEP` trashed copies of one profile; best-effort (a prune failure must not fail the delete that already moved the file). Removes pruned names from the directory, so it fsyncs the trash dir afterwards like the delete/save moves do: without it a power loss could resurrect a pruned copy (over the keep cap) or lose the newest copy's name. */
async function pruneTrash(trash: string, name: string, now?: () => number): Promise<void> {
  // Order by the numeric stamp, not the filename: base36 stamps sort lexicographically
  // only at equal length, so a seven-digit stamp would read newer than an eight-digit one
  // and the prune would discard the newest copies. The same-instant sequence breaks ties
  // in deletion order; unparseable stamps sort oldest.
  // Decorate-then-sort: `trashKey` slices and regexes its argument, so parsing
  // both operands inside the comparator re-parses every name O(log n) times.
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

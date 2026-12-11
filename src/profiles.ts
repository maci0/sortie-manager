/** Custom profile scripts: one file per profile in the profiles dir, launched with `sortie up --profile-file`. */
import { mkdir, readdir, readFile, rm, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";

export const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_SCRIPT_BYTES = 256 * 1024;
const EXT = ".sh";

export class ProfileError extends Error {}

export type CustomProfile = { name: string; path: string; script: string };

function pathOf(dir: string, name: string): string {
  if (!PROFILE_NAME.test(name)) throw new ProfileError("profile names are 1-40 lowercase letters, digits and hyphens");
  return join(dir, name + EXT);
}

export async function listProfiles(dir: string): Promise<CustomProfile[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const out: CustomProfile[] = [];
  for (const f of names.sort()) {
    const name = f.slice(0, -EXT.length);
    if (!f.endsWith(EXT) || !PROFILE_NAME.test(name)) continue;
    const path = join(dir, f);
    out.push({ name, path, script: await readFile(path, "utf8") });
  }
  return out;
}

export async function saveProfile(dir: string, name: string, script: unknown): Promise<CustomProfile> {
  const path = pathOf(dir, name);
  if (typeof script !== "string") throw new ProfileError("script must be text");
  if (Buffer.byteLength(script) > MAX_SCRIPT_BYTES) throw new ProfileError(`script is larger than ${MAX_SCRIPT_BYTES} bytes`);
  if (!script.startsWith("#!")) throw new ProfileError("script must start with a #! line (sortie runs it directly)");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Write then rename, so a crash never leaves a half-written script for the next launch.
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, script, { mode: 0o700 });
  await rename(tmp, path);
  return { name, path, script };
}

export async function deleteProfile(dir: string, name: string): Promise<void> {
  await rm(pathOf(dir, name));
}

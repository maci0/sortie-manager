/** The `errno` code of a thrown filesystem error (`ENOENT`), else undefined. A leaf, so any filesystem caller can share it. */
export function errnoCode(e: unknown): string | undefined {
  return typeof e === "object" && e !== null && "code" in e && typeof (e as { code: unknown }).code === "string" ? (e as { code: string }).code : undefined;
}

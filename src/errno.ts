/** Node `errno` code of a thrown fs error, else undefined; replaces bare `as NodeJS.ErrnoException` casts. Leaf, so any filesystem caller (`profiles.ts`, `config.ts`, `launch.ts`, `server.ts`, `history.ts`) shares one narrowing without reaching into another feature module. */
export function errnoCode(e: unknown): string | undefined {
  return typeof e === "object" && e !== null && "code" in e && typeof (e as { code: unknown }).code === "string" ? (e as { code: string }).code : undefined;
}

import type { Config } from "./config.ts";

/** Upper bound on one sortie call; `rm` and `up` wait on a cloud API, everything else returns in seconds. */
const CALL_TIMEOUT_MS = 10 * 60_000;
const STDERR_TAIL_BYTES = 4096;

export type SortieOk = { ok: true; data: unknown };
export type SortieErr = { ok: false; kind: string; message: string; exitCode: number };
export type SortieResult = SortieOk | SortieErr;

/** sortie session IDs: YYYYMMDD-HHMMSS, or legacy MMDD-HHMMSS (session.ValidID). */
export const SESSION_ID = /^(\d{8}|\d{4})-\d{6}$/;

/** Parses the error line `-o json` writes on stderr: {"error":{"kind","message"}}. */
export function parseSortieError(stderr: string, exitCode: number): SortieErr {
  const lines = stderr.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim() ?? "";
    if (!line.startsWith("{")) continue;
    try {
      const e = (JSON.parse(line) as { error?: { kind?: unknown; message?: unknown } }).error;
      if (e && typeof e.message === "string") {
        return { ok: false, kind: typeof e.kind === "string" ? e.kind : "error", message: e.message, exitCode };
      }
    } catch {
      // not the JSON error line: an earlier progress line that starts with "{"
    }
  }
  const tail = stderr.slice(-STDERR_TAIL_BYTES).trim();
  return { ok: false, kind: "error", message: tail || `sortie exited ${exitCode}`, exitCode };
}

/** Runs `sortie -o json ARGS` and returns its JSON document or its reported error. */
export async function sortieJSON(cfg: Config, args: string[], cwd?: string): Promise<SortieResult> {
  const proc = Bun.spawn([cfg.sortie, "-o", "json", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: CALL_TIMEOUT_MS,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) return parseSortieError(stderr, exitCode);
  try {
    return { ok: true, data: JSON.parse(stdout) as unknown };
  } catch {
    return { ok: false, kind: "protocol", message: "sortie printed no JSON document", exitCode };
  }
}

export type Schema = { version: string; profiles: string[]; backends: string[] };

type SchemaArg = { name?: unknown; enum?: unknown };
type SchemaDoc = { version?: unknown; commands?: { name?: unknown; args?: SchemaArg[] }[] };

function enumOf(args: SchemaArg[], name: string): string[] {
  const values = args.find((a) => a.name === name)?.enum;
  if (!Array.isArray(values) || !values.every((v) => typeof v === "string")) {
    throw new Error(`sortie schema: up has no ${name} enum`);
  }
  return values;
}

/** Reads the profile and backend lists from `sortie schema`, so a new sortie profile shows up here unchanged. */
export function parseSchema(doc: unknown): Schema {
  const d = doc as SchemaDoc;
  const up = d.commands?.find((c) => c.name === "up");
  if (typeof d.version !== "string" || !up?.args) throw new Error("sortie schema: no version or up command");
  return { version: d.version, profiles: enumOf(up.args, "--profile"), backends: enumOf(up.args, "--backend") };
}

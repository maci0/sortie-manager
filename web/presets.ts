import { defined } from "../defined.ts";
/**
 * Named presets store the full launch form as localStorage JSON. Treat other tabs, older
 * builds and hand edits as untrusted. Invalid JSON or shape yields no presets here; the
 * entry (`storedPresets` in `app.ts`) treats a non-empty stored value that parses empty
 * as unreadable and refuses writes over it.
 */

export const PRESET_TEXT_FIELDS = ["dir", "backend", "host", "provider", "profile", "envFile", "image", "message", "args"] as const;
const MAX_PRESET_NAME = 64;
const MAX_PRESETS = 200;

export type PresetForm = Record<(typeof PRESET_TEXT_FIELDS)[number], string> & { keep: boolean; count?: number; attach?: boolean; ttlSeconds?: number };

/** Workload lifetime cap, mirroring `MAX_TTL_SECONDS` in `src/launchlimits.ts` (web/ never imports src/). */
const MAX_PRESET_TTL_SECONDS = 2_592_000;

function validTtl(ttl: unknown): ttl is number {
  return typeof ttl === "number" && Number.isInteger(ttl) && ttl >= 1 && ttl <= MAX_PRESET_TTL_SECONDS;
}
export type Preset = { name: string; form: PresetForm };

function isPreset(v: unknown): v is Preset {
  if (typeof v !== "object" || v === null) return false;
  const p = v as { name?: unknown; form?: unknown };
  if (typeof p.name !== "string" || !validName(p.name)) return false;
  if (typeof p.form !== "object" || p.form === null) return false;
  const f = p.form as Record<string, unknown>;
  return typeof f.keep === "boolean" && PRESET_TEXT_FIELDS.every((k) => typeof f[k] === "string") &&
    (f.count === undefined || validCount(f.count)) && (f.attach === undefined || typeof f.attach === "boolean") &&
    (f.ttlSeconds === undefined || validTtl(f.ttlSeconds));
}

/** Invisible format characters and lone surrogates cannot be part of a preset identity: they
 * render as nothing, so two visibly identical names would stay distinct stored values.
 * ZWJ/ZWNJ stay allowed for scripts that need them inside a word. */
function hasInvisibleOrLone(name: string): boolean {
  for (const ch of name) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0xd800 && cp <= 0xdfff) return true;
    if (
      (cp >= 0x200b && cp <= 0x200f && cp !== 0x200c && cp !== 0x200d) ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2060 && cp <= 0x206f) ||
      cp === 0xfeff ||
      cp === 0x00ad ||
      cp === 0x061c ||
      cp === 0x180e ||
      (cp >= 0xfff9 && cp <= 0xfffb) ||
      (cp >= 0xfe00 && cp <= 0xfe0f) ||
      (cp >= 0xe0100 && cp <= 0xe01ef) ||
      (cp >= 0xe0000 && cp <= 0xe0fff)
    )
      return true;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true;
  }
  return false;
}

export function validName(name: string): boolean {
  // Length counts code points, not UTF-16 units: an astral character is one character.
  const n = [...name.normalize("NFC")].length;
  // ZWJ/ZWNJ are allowed inside a word for scripts that need them, but at either edge they
  // join nothing, render as nothing, and make visibly identical names distinct stored values:
  // `"\u200Dabc"` and `"abc"` would coexist. Trimming cannot catch them (not whitespace).
  if (name.startsWith("\u200C") || name.startsWith("\u200D") || name.endsWith("\u200C") || name.endsWith("\u200D")) return false;
  return name.trim() === name && n > 0 && n <= MAX_PRESET_NAME && !hasInvisibleOrLone(name);
}

/** The stored form of a name: NFC, so lookups by any spelling of the same word agree. */
export const presetName = (name: string): string => name.normalize("NFC");

/** The stored list, or [] for a missing, corrupt or wrong-shaped value. */
export function parsePresets(raw: string | null): Preset[] {
  if (raw === null) return [];
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return []; // corrupt JSON reads as no presets
  }
  if (!Array.isArray(v) || v.length > MAX_PRESETS || !v.every(isPreset)) return [];
  // Stored names fold to NFC: two spellings of one name (NFC + NFD) are one preset, not two.
  const names = v.map((p) => presetName(p.name));
  if (new Set(names).size !== v.length) return [];
  // copy only the known fields, so extra stored keys never reach the form
  return v.map((p, i) => ({ name: names[i] ?? p.name, form: pickForm(p.form) }));
}

function validCount(count: unknown): count is number {
  return typeof count === "number" && Number.isInteger(count) && count >= 1 && count <= 20;
}

function pickForm(f: PresetForm): PresetForm {
  if (f.count !== undefined && !validCount(f.count)) throw new Error("Machine count must be from 1 to 20");
  if (f.ttlSeconds !== undefined && !validTtl(f.ttlSeconds)) throw new Error(`Workload lifetime must be from 1 to ${MAX_PRESET_TTL_SECONDS} seconds`);
  return { ...(Object.fromEntries(PRESET_TEXT_FIELDS.map((k) => [k, f[k]])) as Record<(typeof PRESET_TEXT_FIELDS)[number], string>), keep: f.keep, ...(f.count === undefined ? {} : { count: f.count }), ...(f.attach === undefined ? {} : { attach: f.attach }), ...(f.ttlSeconds === undefined ? {} : { ttlSeconds: f.ttlSeconds }) };
}

/** Insert or replace `name` with `form` and return the list sorted by name. Names store as NFC. */
export function savePreset(all: Preset[], name: string, form: PresetForm): Preset[] {
  if (!validName(name)) throw new Error(`a preset name is 1 to ${MAX_PRESET_NAME} characters, no leading or trailing spaces`);
  const stored = presetName(name);
  const rest = all.filter((p) => presetName(p.name) !== stored);
  if (rest.length >= MAX_PRESETS) throw new Error(`at most ${MAX_PRESETS} presets`);
  return [...rest, { name: stored, form: pickForm(form) }].sort((a, b) => a.name.localeCompare(b.name));
}

export function deletePreset(all: Preset[], name: string): Preset[] {
  return all.filter((p) => presetName(p.name) !== presetName(name));
}

/** The stored JSON for `all`, for an off-browser copy (export). Presets live only in
 * this browser's `localStorage` (`docs/recovery.md`); this is the backup unit —
 * the exact `parsePresets` input, so an exported file re-imports verbatim. */
export function serializePresets(all: Preset[]): string {
  return JSON.stringify(all);
}

/** Merge an imported preset list into `all` by name (import wins on a name clash),
 * sorted by name. The import is validated with the same `parsePresets` gate as
 * stored data: any corrupt or wrong-shaped entry refuses the whole import
 * (returns `null`) rather than silently dropping presets — a backup that looks
 * restored while losing entries is worse than a loud refusal. An empty JSON
 * array is a valid (empty) backup and merges as a no-op. */
export function mergePresets(all: Preset[], raw: string | null): Preset[] | null {
  if (raw === null) return null;
  const incoming = parsePresets(raw);
  if (incoming.length === 0 && raw.trim() !== "[]") return null;
  const byName = new Map(all.map((p) => [presetName(p.name), p]));
  for (const p of incoming) byName.set(presetName(p.name), p);
  if (byName.size > MAX_PRESETS) return null;
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function setupLaunchBudget(form: HTMLFormElement, meta: {
  workloadTTL?: boolean;
  launchLimits?: { maxMachines?: number; maxTtlSeconds?: number };
}, sync: () => void): void {
  const count = defined(form.querySelector<HTMLInputElement>("#launch-count"));
  count.max = String(Math.min(20, meta.launchLimits?.maxMachines ?? 20));
  defined(form.querySelector("#launch-count-hint")).textContent = `Machines: 1 to ${count.max} per submission.`;
  if (!meta.workloadTTL) return;
  if (!form.elements.namedItem("ttlSeconds")) {
    defined(count.closest(".row")).insertAdjacentHTML("afterend", `<label>Workload lifetime in seconds
      <input type="number" name="ttlSeconds" id="launch-ttl" min="1" step="1">
      <span class="hint">Detached workloads only. Requests safe removal on completion or expiry. Shell and Keep are incompatible.</span>
    </label>`);
    defined(form.querySelector("#launch-ttl")).addEventListener("input", sync);
  }
  const ttl = form.elements.namedItem("ttlSeconds") as HTMLInputElement;
  const limit = meta.launchLimits?.maxTtlSeconds;
  ttl.max = String(limit ?? 2_592_000);
  ttl.placeholder = limit === undefined ? "" : String(limit);
}

/**
 * Named presets store the full launch form as localStorage JSON. Treat other tabs, older
 * builds and hand edits as untrusted. Invalid JSON or shape yields no presets.
 */

export const PRESET_TEXT_FIELDS = ["dir", "backend", "host", "provider", "profile", "envFile", "image", "message", "args"] as const;
export const MAX_PRESET_NAME = 64;
const MAX_PRESETS = 200;

export type PresetForm = Record<(typeof PRESET_TEXT_FIELDS)[number], string> & { keep: boolean };
export type Preset = { name: string; form: PresetForm };

function isPreset(v: unknown): v is Preset {
  if (typeof v !== "object" || v === null) return false;
  const p = v as { name?: unknown; form?: unknown };
  if (typeof p.name !== "string" || !validName(p.name)) return false;
  if (typeof p.form !== "object" || p.form === null) return false;
  const f = p.form as Record<string, unknown>;
  return typeof f.keep === "boolean" && PRESET_TEXT_FIELDS.every((k) => typeof f[k] === "string");
}

export function validName(name: string): boolean {
  return name.trim() === name && name.length > 0 && name.length <= MAX_PRESET_NAME;
}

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
  if (new Set(v.map((p) => p.name)).size !== v.length) return [];
  // copy only the known fields, so extra stored keys never reach the form
  return v.map((p) => ({ name: p.name, form: pickForm(p.form) }));
}

function pickForm(f: PresetForm): PresetForm {
  return { ...(Object.fromEntries(PRESET_TEXT_FIELDS.map((k) => [k, f[k]])) as Record<(typeof PRESET_TEXT_FIELDS)[number], string>), keep: f.keep };
}

/** Insert or replace `name` with `form` and return the list sorted by name. */
export function savePreset(all: Preset[], name: string, form: PresetForm): Preset[] {
  if (!validName(name)) throw new Error(`a preset name is 1 to ${MAX_PRESET_NAME} characters, no leading or trailing spaces`);
  const rest = all.filter((p) => p.name !== name);
  if (rest.length >= MAX_PRESETS) throw new Error(`at most ${MAX_PRESETS} presets`);
  return [...rest, { name, form: pickForm(form) }].sort((a, b) => a.name.localeCompare(b.name));
}

export function deletePreset(all: Preset[], name: string): Preset[] {
  return all.filter((p) => p.name !== name);
}

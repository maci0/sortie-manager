/**
 * Named presets store the full launch form as localStorage JSON. Treat other tabs, older
 * builds and hand edits as untrusted. Invalid JSON or shape yields no presets.
 */

export const PRESET_TEXT_FIELDS = ["dir", "backend", "host", "provider", "profile", "envFile", "image", "message", "args"] as const;
const MAX_PRESET_NAME = 64;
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

function pickForm(f: PresetForm): PresetForm {
  return { ...(Object.fromEntries(PRESET_TEXT_FIELDS.map((k) => [k, f[k]])) as Record<(typeof PRESET_TEXT_FIELDS)[number], string>), keep: f.keep };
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

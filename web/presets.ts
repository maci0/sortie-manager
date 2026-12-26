import { codepoint } from "../codepoint.ts";
import { defined } from "../defined.ts";
import { graphemeSegmenter } from "../grapheme.ts";
import { hasInvisible } from "../invisible.ts";
import { MAX_TTL_SECONDS, NO_ARGS_PROFILES } from "../launchlimits.ts";
import type { BrowserTimers } from "./timers.ts";
export { NO_ARGS_PROFILES };
/**
 * Named presets: launch forms, stored as JSON in localStorage. Other tabs, older builds and edits
 * by hand write there too, so nothing in it is trusted. Text of the wrong form gives no presets
 * here; `storedPresets` in `launch-presets.ts` tells that from an empty list and refuses to
 * overwrite it.
 */

export const PRESET_TEXT_FIELDS = ["dir", "backend", "host", "provider", "profile", "envFile", "image", "message", "args"] as const;
export const PRESET_OPTIONAL_TEXT_FIELDS = ["name", "labels", "rendezvous", "holdMode"] as const;
const MAX_PRESET_NAME = 64;
const MAX_PRESETS = 200;

export type PresetForm = Record<(typeof PRESET_TEXT_FIELDS)[number], string> & {
  keep: boolean;
  count?: number;
  attach?: boolean;
  ttlSeconds?: number;
  name?: string;
  labels?: string;
  rendezvous?: string;
  holdMode?: string;
};

function validTtl(ttl: unknown): ttl is number {
  return typeof ttl === "number" && Number.isInteger(ttl) && ttl >= 1 && ttl <= MAX_TTL_SECONDS;
}
export type Preset = { name: string; form: PresetForm };

function isPreset(v: unknown): v is Preset {
  if (typeof v !== "object" || v === null) return false;
  const p = v as { name?: unknown; form?: unknown };
  if (typeof p.name !== "string" || !validName(p.name)) return false;
  if (typeof p.form !== "object" || p.form === null) return false;
  const f = p.form as Record<string, unknown>;
  return typeof f.keep === "boolean" && PRESET_TEXT_FIELDS.every((k) => typeof f[k] === "string") &&
    PRESET_OPTIONAL_TEXT_FIELDS.every((k) => f[k] === undefined || typeof f[k] === "string") &&
    (f.holdMode === undefined || f.holdMode === "" || f.holdMode === "no-hold" || f.holdMode === "hold") &&
    (f.count === undefined || validCount(f.count)) && (f.attach === undefined || typeof f.attach === "boolean") &&
    (f.ttlSeconds === undefined || validTtl(f.ttlSeconds));
}

/** The number of characters in `s` as a reader counts them: a flag, a joined emoji or a letter with
 * combining marks is one. Without a segmenter (an older browser) it counts code points, which
 * is stricter. */
function graphemeCount(s: string): number {
  if (!graphemeSegmenter) return [...s].length;
  let n = 0;
  for (const _segment of graphemeSegmenter.segment(s)) n++;
  return n;
}

export function validName(name: string): boolean {
  // Counted in the NFC spelling, in which the name is stored.
  const n = graphemeCount(name.normalize("NFC"));
  // ZWJ and ZWNJ are needed inside a word in some scripts. At an edge they join nothing and show
  // nothing, so two names could look the same; `trim()` does not remove them.
  if (name.startsWith("\u200C") || name.startsWith("\u200D") || name.endsWith("\u200C") || name.endsWith("\u200D")) return false;
  return name.trim() === name && n > 0 && n <= MAX_PRESET_NAME && !hasInvisible(name);
}

/** The stored form of a name: NFC, so lookups by any spelling of the same word agree. */
export const presetName = (name: string): string => name.normalize("NFC");

/** Stored entries with NFC names and known form fields only, or [] for a missing,
 * corrupt or wrong-shaped value. Names may repeat: the trash keeps several copies of one. */
function parseEntries(raw: string | null, max: number): Preset[] {
  if (raw === null) return [];
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch (e) {
    // Said in the console, as the list alone looks as if nothing had been saved.
    console.warn("sortie-manager: stored presets unreadable, treating as none", e);
    return [];
  }
  if (!Array.isArray(v) || v.length > max || !v.every(isPreset)) {
    // Valid JSON of another shape, such as an edited store or one from an older build.
    console.warn(`sortie-manager: stored presets unreadable (wrong shape: ${Array.isArray(v) ? `${v.length} entries` : typeof v}), treating as none`);
    return [];
  }
  // copy only the known fields, so extra stored keys never reach the form
  return v.map((p) => ({ name: presetName(p.name), form: pickForm(p.form) }));
}

/** The stored list, or [] for a missing, corrupt or wrong-shaped value. */
export function parsePresets(raw: string | null): Preset[] {
  const list = parseEntries(raw, MAX_PRESETS);
  // Two spellings of one name (NFC and NFD) are one preset, so a list with both is damaged.
  if (new Set(list.map((p) => p.name)).size !== list.length) {
    console.warn("sortie-manager: stored presets unreadable (duplicate names after NFC folding), treating as none");
    return [];
  }
  return list;
}

function validCount(count: unknown): count is number {
  return typeof count === "number" && Number.isInteger(count) && count >= 1 && count <= 20;
}

function pickForm(f: PresetForm): PresetForm {
  if (f.count !== undefined && !validCount(f.count)) throw new Error("Machine count must be from 1 to 20");
  if (f.ttlSeconds !== undefined && !validTtl(f.ttlSeconds)) throw new Error(`Workload lifetime must be from 1 to ${MAX_TTL_SECONDS} seconds`);
  return {
    ...(Object.fromEntries(PRESET_TEXT_FIELDS.map((k) => [k, f[k]])) as Record<(typeof PRESET_TEXT_FIELDS)[number], string>),
    keep: f.keep,
    ...(f.count === undefined ? {} : { count: f.count }),
    ...(f.attach === undefined ? {} : { attach: f.attach }),
    ...(f.ttlSeconds === undefined ? {} : { ttlSeconds: f.ttlSeconds }),
    ...(f.name === undefined ? {} : { name: f.name }),
    ...(f.labels === undefined ? {} : { labels: f.labels }),
    ...(f.rendezvous === undefined ? {} : { rendezvous: f.rendezvous }),
    ...(f.holdMode === undefined ? {} : { holdMode: f.holdMode }),
  };
}

/** Insert or replace `name` with `form` and return the list sorted by name. Names store as NFC. */
export function savePreset(all: Preset[], name: string, form: PresetForm): Preset[] {
  if (!validName(name)) throw new Error(hasInvisible(name) ? "the name holds an invisible character" : `a preset name is 1 to ${MAX_PRESET_NAME} characters, no leading or trailing spaces`);
  const stored = presetName(name);
  const rest = all.filter((p) => presetName(p.name) !== stored);
  if (rest.length >= MAX_PRESETS) throw new Error(`at most ${MAX_PRESETS} presets`);
  // By code point, like the server's lists: `localeCompare` depends on the browser's language.
  return [...rest, { name: stored, form: pickForm(form) }].sort((a, b) => codepoint(a.name, b.name));
}

export function deletePreset(all: Preset[], name: string): Preset[] {
  return all.filter((p) => presetName(p.name) !== presetName(name));
}

/** The stored JSON for `all`, which is also the backup file: `parsePresets` reads it back as it is
 * (docs/recovery.md). */
export function serializePresets(all: Preset[]): string {
  return JSON.stringify(all);
}

/** Downloads `all` as the backup file. */
export function downloadPresets(all: Preset[], timers: BrowserTimers): void {
  const url = URL.createObjectURL(new Blob([serializePresets(all)], { type: "application/json" }));
  // In `finally`, so that a click() that throws does not keep the URL.
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = "sortie-manager-presets.json";
    link.click();
  } finally {
    timers.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/** Copies of one name that the trash keeps, so that a deleted or replaced preset can be restored without a
 * backup, like the profiles' `.trash/` (`src/profiles.ts`). The trash has its own localStorage
 * key; `parsePresets` never reads it. */
export const PRESET_TRASH_KEEP = 8;
/** Entries a trash may hold, dropping the oldest: a full copy set for every live preset. */
const MAX_TRASH = MAX_PRESETS * PRESET_TRASH_KEEP;

/** `trash`, oldest first, with `preset` added and only the newest `PRESET_TRASH_KEEP` copies of its
 * name kept. The name may still be in the live list: the copy is then an older form of it. */
export function trashPreset(trash: Preset[], preset: Preset): Preset[] {
  const kept = trash.filter((p) => presetName(p.name) === presetName(preset.name)).slice(-(PRESET_TRASH_KEEP - 1));
  return [...trash.filter((p) => presetName(p.name) !== presetName(preset.name)), ...kept, preset].slice(-MAX_TRASH);
}

/** `trash` with every preset of `live` whose form `next` no longer has: a save or an import replaces it, a
 * delete drops it, and no other copy exists. `trash` itself when there is none. */
export function trashLost(trash: Preset[], live: Preset[], next: Preset[]): Preset[] {
  const forms = new Map(next.map((p) => [presetName(p.name), JSON.stringify(p.form)]));
  return live.filter((p) => forms.get(presetName(p.name)) !== JSON.stringify(p.form)).reduce(trashPreset, trash);
}

/** The stored trash, checked like the live list, but with several copies of one name. Damaged text reads
 * as empty; `trashCorrupt` tells. */
export function parseTrash(raw: string | null): Preset[] {
  return parseEntries(raw, MAX_TRASH);
}

/** Whether the stored trash is damaged: it parses to nothing and is not an empty array. A missing
 * value is not. `storedPresets` in `launch-presets.ts` has the same rule for the live list. */
export function trashCorrupt(raw: string | null): boolean {
  return raw !== null && parseTrash(raw).length === 0 && !/^\[\s*\]$/.test(raw.trim());
}

/** `all` with the presets of an imported text, which win over a preset of the same name, sorted by
 * name. Null if any entry is damaged, as a backup that loses presets must not look restored, or if
 * there would be more than `MAX_PRESETS`. An empty array is a valid backup. */
export function mergePresets(all: Preset[], raw: string | null): Preset[] | null {
  if (raw === null) return null;
  const incoming = parsePresets(raw);
  // Only an empty JSON array is an empty backup. Empty text, "null" or an object is another file, or
  // half of one.
  if (incoming.length === 0 && !/^\[\s*\]$/.test(raw.trim())) return null;
  const byName = new Map(all.map((p) => [presetName(p.name), p]));
  for (const p of incoming) byName.set(presetName(p.name), p);
  if (byName.size > MAX_PRESETS) return null;
  return [...byName.values()].sort((a, b) => codepoint(a.name, b.name)); // codepoint, like savePreset
}

/** What to tell the user about a file `mergePresets` refused. One that parses held good presets, so only
 * the cap refused it. For any other, name the newest trashed copy of a preset that is no longer listed. */
export function importRefusal(raw: string | null, live: Preset[], trash: Preset[]): string {
  if (parsePresets(raw).length) return `Could not import presets: together with the saved ones they exceed ${MAX_PRESETS}. Nothing was changed. Delete some presets, then Import it again.`;
  const text = "Could not import presets: that file is not a valid presets backup. Export the current presets file again, then Import it.";
  const names = new Set(live.map((p) => p.name));
  const kept = trash.findLast((p) => !names.has(p.name));
  return kept ? `${text} Deleted preset ${kept.name} is still in the browser trash. To restore it, copy its entry from sortie-manager.presets.trash in this site's storage into a file as a one-item JSON list, then Import that file.` : text;
}

/** The text of a backup file, or null when it is not valid UTF-8 (null stays null). `File.text()`
 * would put U+FFFD into a latin-1 backup and import it. */
export function decodePresetBytes(bytes: Uint8Array | null): string | null {
  if (bytes === null) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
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
    defined(form.querySelector("#launch-session")).insertAdjacentHTML("beforeend", `<label>Workload lifetime in seconds
      <input type="number" name="ttlSeconds" id="launch-ttl" min="1" step="1" aria-describedby="launch-ttl-hint"></label>
      <p class="hint" id="launch-ttl-hint">sortie asks for the removal of the machine when its work ends, or after this time. Such a machine starts without a terminal. Not for the shell profile, nor with Keep the VM.</p>`);
    defined(form.querySelector("#launch-ttl")).addEventListener("input", sync);
  }
  const ttl = form.elements.namedItem("ttlSeconds") as HTMLInputElement;
  const limit = meta.launchLimits?.maxTtlSeconds;
  ttl.max = String(limit ?? MAX_TTL_SECONDS);
  ttl.placeholder = limit === undefined ? "" : String(limit);
}

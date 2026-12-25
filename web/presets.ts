import { codepoint } from "../codepoint.ts";
import { defined } from "../defined.ts";
import { graphemeSegmenter } from "../grapheme.ts";
import { hasInvisible } from "../invisible.ts";
import { MAX_TTL_SECONDS, NO_ARGS_PROFILES } from "../launchlimits.ts";
import type { BrowserTimers } from "./timers.ts";
export { NO_ARGS_PROFILES };
/**
 * Named presets store the full launch form as localStorage JSON. Treat other tabs, older
 * builds and hand edits as untrusted. Invalid JSON or shape yields no presets here; the
 * form (`storedPresets` in `launch-presets.ts`) treats a non-empty stored value that parses empty
 * as unreadable and refuses writes over it.
 */

export const PRESET_TEXT_FIELDS = ["dir", "backend", "host", "provider", "profile", "envFile", "image", "message", "args"] as const;
export const PRESET_OPTIONAL_TEXT_FIELDS = ["name", "labels", "rendezvous"] as const;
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
    (f.count === undefined || validCount(f.count)) && (f.attach === undefined || typeof f.attach === "boolean") &&
    (f.ttlSeconds === undefined || validTtl(f.ttlSeconds));
}

/** Grapheme count of `s`: what ``N characters'' in the limit means to the person
 * typing it — a flag, a ZWJ emoji sequence, or a letter with combining marks is
 * one character, not 2-5 code points. No segmenter (older runtime) counts code
 * points, the stricter fallback. */
function graphemeCount(s: string): number {
  if (!graphemeSegmenter) return [...s].length;
  let n = 0;
  for (const _segment of graphemeSegmenter.segment(s)) n++;
  return n;
}

export function validName(name: string): boolean {
  // Length counts graphemes of the NFC spelling, not UTF-16 units or code points:
  // an astral character, a flag pair, a ZWJ sequence and a combining sequence are
  // each one character a user can see and type.
  const n = graphemeCount(name.normalize("NFC"));
  // ZWJ/ZWNJ are allowed inside a word for scripts that need them, but at either edge they
  // join nothing, render as nothing, and make visibly identical names distinct stored values:
  // `"\u200Dabc"` and `"abc"` would coexist. Trimming cannot catch them (not whitespace).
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
    // Corrupt JSON reads as no presets, but name it: a silently emptied list
    // reads as "no presets saved" when the store is actually unreadable (the
    // entry in `launch-presets.ts` refuses writes over a non-empty unreadable value, so
    // the operator must be able to tell the two apart from the console).
    console.warn("sortie-manager: stored presets unreadable, treating as none", e);
    return [];
  }
  if (!Array.isArray(v) || v.length > max || !v.every(isPreset)) {
    // A valid-JSON wrong shape is the other unreadable kind: name which gate
    // refused it, or a hand-edited/older-build store reads as "no presets"
    // with no console trace (the corrupt-JSON arm above already named its).
    console.warn(`sortie-manager: stored presets unreadable (wrong shape: ${Array.isArray(v) ? `${v.length} entries` : typeof v}), treating as none`);
    return [];
  }
  // copy only the known fields, so extra stored keys never reach the form
  return v.map((p) => ({ name: presetName(p.name), form: pickForm(p.form) }));
}

/** The stored list, or [] for a missing, corrupt or wrong-shaped value. */
export function parsePresets(raw: string | null): Preset[] {
  const list = parseEntries(raw, MAX_PRESETS);
  // Stored names fold to NFC: two spellings of one name (NFC + NFD) are one preset, not two.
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
  };
}

/** Insert or replace `name` with `form` and return the list sorted by name. Names store as NFC. */
export function savePreset(all: Preset[], name: string, form: PresetForm): Preset[] {
  if (!validName(name)) throw new Error(hasInvisible(name) ? "the name holds an invisible character" : `a preset name is 1 to ${MAX_PRESET_NAME} characters, no leading or trailing spaces`);
  const stored = presetName(name);
  const rest = all.filter((p) => presetName(p.name) !== stored);
  if (rest.length >= MAX_PRESETS) throw new Error(`at most ${MAX_PRESETS} presets`);
  // Codepoint order, not localeCompare: preset order must not move between
  // browsers/locales (ICU default locale is host-dependent; server lists pin codepoint).
  return [...rest, { name: stored, form: pickForm(form) }].sort((a, b) => codepoint(a.name, b.name));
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

/** Downloads `all` as the backup file. */
export function downloadPresets(all: Preset[], timers: BrowserTimers): void {
  const url = URL.createObjectURL(new Blob([serializePresets(all)], { type: "application/json" }));
  // The revoke timer is armed in `finally`: a `link.click()` throw otherwise
  // leaks this URL for the page's life and the export never names itself.
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = "sortie-manager-presets.json";
    link.click();
  } finally {
    timers.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/** Deleted presets per name kept in the trash: the browser counterpart of the
 * profile `.trash/` (`src/profiles.ts`), so a mistaken delete restores without
 * an exported backup. The trash is a separate localStorage value, never the
 * live list `parsePresets` reads. */
export const PRESET_TRASH_KEEP = 8;
/** Entries a trash may hold, dropping the oldest: a full copy set for every live preset. */
const MAX_TRASH = MAX_PRESETS * PRESET_TRASH_KEEP;

/** Append `preset` to a trash list (oldest first), trimming each name to its
 * newest `PRESET_TRASH_KEEP` copies. A copy of an already-live name is kept
 * too: the trash entry is history, the live list is current. */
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

/** Parse a stored trash value with the live list's shape checks, allowing the
 * several copies of one name `trashPreset` keeps: a corrupt
 * trash reads as empty through this pure parse (its only job is restoring
 * deletes), but the entry (`storedTrash` in `launch-presets.ts`) treats a non-empty
 * stored value that parses empty as corrupt and refuses writes over it, so
 * a save/delete/import never replaces a damaged-but-recoverable trash with
 * `[victim]` alone and silently destroys the older restore copies. */
export function parseTrash(raw: string | null): Preset[] {
  return parseEntries(raw, MAX_TRASH);
}

/** Whether a raw stored trash value (`parseTrash` input) is corrupt: a
 * non-empty value that parses empty, the same rule `storedPresets` applies to
 * the live list. `[]` is a valid empty trash; a missing key is not corrupt. */
export function trashCorrupt(raw: string | null): boolean {
  return raw !== null && parseTrash(raw).length === 0 && !/^\[\s*\]$/.test(raw.trim());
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
  // Any valid JSON empty array ("[]", "[ ]", pretty-printed) is an empty backup;
  // a raw string that is no JSON array at all (empty, whitespace, "null", an
  // object) parses/strips to zero presets but is not that backup — refuse it,
  // so a truncated or wrong-shaped file never reads as a successful no-op.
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

/** Decode imported backup bytes as fatal UTF-8, or null when they are not valid
 * UTF-8 (null input stays null). File.text() decodes lossily, so a latin-1 backup
 * parsed as U+FFFD instead of refusing; fatal decoding refuses it whole, like
 * parseBody on the HTTP boundary. */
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

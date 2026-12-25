import { byId, errMessage } from "./dom.ts";
import { decodePresetBytes, deletePreset, downloadPresets, importRefusal, mergePresets, parsePresets, parseTrash, presetName, PRESET_OPTIONAL_TEXT_FIELDS, PRESET_TEXT_FIELDS, savePreset, trashCorrupt, trashLost as lostTo, validName, type Preset, type PresetForm } from "./presets.ts";
import type { BrowserTimers } from "./timers.ts";
export { NO_ARGS_PROFILES, setupLaunchBudget } from "./presets.ts";

const PRESETS_KEY = "sortie-manager.presets";
const PRESET_TRASH_KEY = "sortie-manager.presets.trash";

type App = {
  ask: (title: string, text: string, okLabel: string, danger?: boolean) => Promise<boolean>;
  guard: (p: Promise<unknown>, statusId?: string) => Promise<void>;
  setStatus: (id: string, text: string, tone?: "" | "good" | "bad") => void;
  describeByStatus: (field: HTMLElement, statusId: string) => void;
  storeGet: (key: string) => string | null;
  storeSet: (key: string, value: string) => boolean;
  fillSelect: (select: HTMLSelectElement, options: [string, string][], chosen?: string) => void;
  notOffered: (wanted: Partial<Record<"backend" | "profile" | "rendezvous", string | undefined>>) => string;
  syncLaunchCount: () => void;
  syncLaunchFields: () => void;
  /** Why the custom profiles could not be read, or "". */
  unread: () => string;
  browserTimers: BrowserTimers;
};

/** The preset row of the launch form (its markup is in web/launch.ts). `fillPresets` lists the stored ones; `refuseCorruptPresets` tells when they cannot be read. */
export function mountPresets({ ask, guard, setStatus, describeByStatus, storeGet, storeSet, fillSelect, notOffered, syncLaunchCount, syncLaunchFields, unread, browserTimers }: App): { fillPresets: (chosen: string) => void; refuseCorruptPresets: () => boolean } {
  const $ = byId;

  /**
   * Stored presets, or a loud refusal when storage holds unreadable data. A corrupt
   * or wrong-shaped stored value used to parse as "no presets" everywhere, so Save
   * overwrote a damaged-but-recoverable list as if it were empty and Export
   * downloaded an empty backup over the real one — silent data loss behind a
   * console warning only the developer tools showed. Reads that fail here surface
   * in the status line under the presets; the missing key stays quiet.
   */
  function storedPresets(): { list: Preset[]; corrupt: boolean } {
    const raw = storeGet(PRESETS_KEY);
    if (raw === null) return { list: [], corrupt: false };
    const list = parsePresets(raw);
    // `[]` (with optional whitespace) is a valid empty store; anything else that parses to empty is corrupt data.
    const corrupt = list.length === 0 && !/^\[\s*\]$/.test(raw.trim());
    if (corrupt) console.warn(`sortie-manager: stored presets for ${PRESETS_KEY} are unreadable; refusing to treat them as empty`);
    return { list, corrupt };
  }

  /** Refuse a preset write (save/delete/export/import-merge) while stored data is unreadable:
   * overwriting it would destroy the only copy the recovery docs name. Returns true when refused. */
  function refuseCorruptPresets(): boolean {
    if (!storedPresets().corrupt) return false;
    setStatus("preset-status", "Stored presets are unreadable in this browser, so nothing was changed. Your saved presets were not overwritten or emptied. Check site data/storage, then reload.", "bad");
    return true;
  }

  /** Stored preset trash, refusing writes while unreadable (`trashCorrupt` in
   * `web/presets.ts`): a corrupt trash parsed as empty used to be
   * overwritten with `[victim]` alone, destroying every older restore copy. */
  function storedTrash(): { list: Preset[]; corrupt: boolean } {
    const raw = storeGet(PRESET_TRASH_KEY);
    const corrupt = trashCorrupt(raw);
    if (corrupt) console.warn(`sortie-manager: stored preset trash for ${PRESET_TRASH_KEY} is unreadable; refusing to treat it as empty`);
    return { list: parseTrash(raw), corrupt };
  }

  /** Refuse while the trash a write must preserve into is unreadable. */
  function refuseCorruptTrash(): boolean {
    if (!storedTrash().corrupt) return false;
    setStatus("preset-status", "Stored preset trash is unreadable in this browser, so nothing was changed. Your saved presets and their restore copies were not overwritten. Check site data/storage, then reload.", "bad");
    return true;
  }

  function presetForm(): PresetForm {
    const d = new FormData($<HTMLFormElement>("launch-form"));
    const s = (k: string) => String(d.get(k) ?? "");
    const optional = Object.fromEntries(PRESET_OPTIONAL_TEXT_FIELDS.flatMap((k) => (s(k) ? [[k, s(k)]] : []))) as Partial<Record<(typeof PRESET_OPTIONAL_TEXT_FIELDS)[number], string>>;
    return {
      ...(Object.fromEntries(PRESET_TEXT_FIELDS.map((k) => [k, s(k)])) as Record<(typeof PRESET_TEXT_FIELDS)[number], string>),
      ...optional,
      keep: d.get("keep") === "on",
      count: Number(d.get("count")),
      attach: $<HTMLInputElement>("launch-attach").checked,
      ...(s("ttlSeconds") ? { ttlSeconds: Number(s("ttlSeconds")) } : {}),
    };
  }

  function fillPresets(chosen: string) {
    const { list: all } = storedPresets();
    fillSelect($("launch-preset"), [["", "None"], ...all.map((p) => [p.name, p.name] as [string, string])], chosen);
    $<HTMLButtonElement>("preset-delete").disabled = !$<HTMLSelectElement>("launch-preset").value;
    $("preset-name-row").hidden = true;
  }

  function applyPreset(name: string) {
    $<HTMLButtonElement>("preset-delete").disabled = !name;
    const p = parsePresets(storeGet(PRESETS_KEY)).find((x) => presetName(x.name) === presetName(name));
    if (!name) { setStatus("preset-status", ""); return; }
    if (!p) { // deleted in another tab, or the store is damaged
      fillPresets("");
      if (!refuseCorruptPresets()) setStatus("preset-status", `Preset ${name} is no longer saved. The form is unchanged.`, "bad");
      return;
    }
    setStatus("launch-status", ""); // about the choices that the preset replaces
    const form = $<HTMLFormElement>("launch-form");
    // Selects (backend/profile) take the offered spelling when the preset's value matches
    // NFC-folded: a hand-edited or imported preset spelling the profile NFD would otherwise
    // set the select to "" and silently launch whichever profile the empty value names.
    for (const k of PRESET_TEXT_FIELDS) {
      const elx = form.elements.namedItem(k) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
      const offered = elx instanceof HTMLSelectElement ? [...elx.options].map((o) => o.value).find((v) => v.normalize("NFC") === p.form[k].normalize("NFC")) : undefined;
      elx.value = offered ?? p.form[k];
    }
    for (const k of PRESET_OPTIONAL_TEXT_FIELDS) {
      const elx = form.elements.namedItem(k) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
      if (elx) elx.value = p.form[k] ?? "";
    }
    (form.elements.namedItem("keep") as HTMLInputElement).checked = p.form.keep;
    $<HTMLInputElement>("launch-count").value = String(p.form.count ?? 1);
    $<HTMLInputElement>("launch-attach").checked = p.form.attach ?? true;
    const ttl = form.elements.namedItem("ttlSeconds") as HTMLInputElement | null;
    if (ttl) ttl.value = p.form.ttlSeconds === undefined ? "" : String(p.form.ttlSeconds);
    syncLaunchCount();
    syncLaunchFields();
    const { backend, profile, rendezvous } = p.form;
    const gone = notOffered({ backend, profile, rendezvous });
    setStatus("preset-status", gone && ((notOffered({ profile }) && unread()) || `Preset ${name}: ${gone} no longer offered`), gone ? "bad" : "");
  }

  /** Puts what `next` drops or replaces into the preset trash. False when the browser cannot store it. */
  function trashLost(live: Preset[], next: Preset[]): boolean {
    const kept = parseTrash(storeGet(PRESET_TRASH_KEY));
    const trash = lostTo(kept, live, next);
    return trash === kept || storeSet(PRESET_TRASH_KEY, JSON.stringify(trash));
  }

  function savePresetAs() {
    const nameEl = $<HTMLInputElement>("preset-name");
    const name = nameEl.value.trim();
    if (refuseCorruptPresets() || refuseCorruptTrash()) return;
    try {
      const list = storedPresets().list;
      const next = savePreset(list, name, presetForm());
      // Preserve the version an overwrite would destroy, like a profile save (src/profiles.ts):
      // a same-name save replaces the stored form with no other copy, so a fat-fingered or buggy
      // overwrite is unrecoverable past this point. A failed trash write refuses the save with the
      // prior preset still listed (docs/recovery.md); an identical re-save trashes nothing.
      if (!trashLost(list, next)) {
        throw new Error("browser storage is unavailable, so no restore copy of the prior preset could be kept. The prior preset is still listed; allow this site to store data");
      }
      if (!storeSet(PRESETS_KEY, JSON.stringify(next))) throw new Error("browser storage is unavailable");
    } catch (e) {
      setStatus("preset-status", `Could not save the preset: ${errMessage(e)}. Press Save preset to try again.`, "bad");
      // The field the message is about, if it is about one.
      const wrong = validName(name) ? [$<HTMLInputElement>("launch-count"), document.getElementById("launch-ttl") as HTMLInputElement | null].find((x) => x && !x.checkValidity()) : nameEl;
      if (wrong === nameEl) {
        nameEl.setAttribute("aria-invalid", "true");
        describeByStatus(nameEl, "preset-status");
      } else nameEl.removeAttribute("aria-invalid");
      wrong?.closest("details")?.setAttribute("open", "");
      wrong?.focus();
      return;
    }
    nameEl.removeAttribute("aria-invalid");
    const ids = (nameEl.getAttribute("aria-describedby") ?? "").split(/\s+/).filter((id) => id && id !== "preset-status");
    if (ids.length) nameEl.setAttribute("aria-describedby", ids.join(" "));
    else nameEl.removeAttribute("aria-describedby");
    fillPresets(presetName(name)); // as it is stored, or the list would show None
    $("preset-save").focus(); // fillPresets hid the name row that held it
    setStatus("preset-status", `Saved preset ${name}`, "good");
  }

  async function deleteChosenPreset() {
    const name = $<HTMLSelectElement>("launch-preset").value;
    if (!name || !(await ask(`Delete preset ${name}?`, "The form keeps its values; only the saved preset goes. It stays in the browser trash for restore.", "Delete", true))) { if (name) setStatus("preset-status", `Delete cancelled. Preset ${name} is still listed. Press Delete preset to delete it.`); return; }
    const delBtn = $<HTMLButtonElement>("preset-delete");
    delBtn.disabled = true;
    delBtn.setAttribute("aria-busy", "true");
    try {
      if (refuseCorruptPresets() || refuseCorruptTrash()) return;
      const list = storedPresets().list;
      const next = deletePreset(list, name);
      // Soft-delete first, like a profile trash move: if the trash write
      // fails the delete refuses and the preset stays listed, never gone
      // past its only in-browser restore point (docs/recovery.md).
      if (!trashLost(list, next)) {
        setStatus("preset-status", "Could not delete the preset: browser storage is unavailable, so no restore copy could be kept. The preset is still listed; allow this site to store data, then press Delete preset again.", "bad");
        return;
      }
      if (!storeSet(PRESETS_KEY, JSON.stringify(next))) {
        setStatus("preset-status", "Could not delete the preset: browser storage is unavailable. The preset is still listed (and kept in the trash); allow this site to store data, then press Delete preset again.", "bad");
        return;
      }
      fillPresets("");
      $("launch-preset").focus(); // Delete stays disabled: nothing is chosen now
      setStatus("preset-status", `Deleted preset ${name}`);
    } finally {
      delBtn.disabled = !$<HTMLSelectElement>("launch-preset").value;
      delBtn.removeAttribute("aria-busy");
    }
  }

  function exportPresets() {
    if (refuseCorruptPresets()) return;
    // Exporting an empty list downloads `[]`, which import reads as a no-op merge:
    // the "Exported presets" line looked like a completed backup with nothing in it.
    // Name the empty state instead, like every other empty surface in the dialog.
    const list = storedPresets().list;
    if (!list.length) { setStatus("preset-status", "No presets to export. Save a preset first, then Export presets."); return; }
    downloadPresets(list, browserTimers);
    setStatus("preset-status", "Exported presets as sortie-manager-presets.json.");
  }

  // Presets live only in this browser's localStorage; an exported file is the
  // off-browser backup (docs/recovery.md). Import merges by name through the
  // same parse gate as stored data, so a corrupt file refuses loudly instead
  // of silently restoring nothing.
  async function importPresets(file: File) {
    if (refuseCorruptPresets() || refuseCorruptTrash()) return;
    let merged: ReturnType<typeof mergePresets>;
    let raw: string | null;
    try {
      // Fatal UTF-8 (`decodePresetBytes`), not `file.text()`: the latter decodes
      // lossily, so a latin-1 backup merged as U+FFFD names instead of refusing.
      raw = decodePresetBytes(new Uint8Array(await file.arrayBuffer()));
      merged = mergePresets(storedPresets().list, raw);
    } catch (e) {
      // `mergePresets` never throws (it returns null on a bad backup); the only
      // throw left is reading the chosen file. Naming it
      // as an invalid backup sent the user to re-export a good file while the
      // real fault — an unreadable file handle — stayed hidden.
      setStatus("preset-status", `Could not import presets: that file could not be read, ${errMessage(e)}. Pick the backup file again, then Import it.`, "bad");
      return;
    }
    if (!merged) {
      setStatus("preset-status", importRefusal(raw, storedPresets().list, parseTrash(storeGet(PRESET_TRASH_KEY))), "bad");
      return;
    }
    // Preserve the live form an import overwrites (import wins by name): trash it
    // first, and refuse the import whole if that write fails (docs/recovery.md).
    // Identical forms trash nothing.
    const existingBefore = storedPresets().list;
    const before = new Set(existingBefore.map((p) => presetName(p.name)));
    if (!trashLost(existingBefore, merged)) {
      setStatus("preset-status", "Could not import presets: browser storage is unavailable, so no restore copy of the presets being replaced could be kept. Nothing was changed; allow this site to store data, then Import again.", "bad");
      return;
    }
    if (!storeSet(PRESETS_KEY, JSON.stringify(merged))) {
      setStatus("preset-status", "Could not import presets: browser storage is unavailable, so nothing was saved. Allow this site to store data, then Import again.", "bad");
      return;
    }
    fillPresets("");
    // The merged count alone read as "this file added N" for a backup that only
    // restated what is already saved; naming how many names were new (merge by
    // name, lib presets.ts `mergePresets`) says what the import actually did.
    const added = merged.filter((p) => !before.has(presetName(p.name))).length;
    setStatus("preset-status", `Imported presets: ${merged.length} saved, ${added} of them new.`, "good");
  }

  $<HTMLSelectElement>("launch-preset").addEventListener("change", (e) => applyPreset((e.target as HTMLSelectElement).value));
  // Toggle like the dashboard overflow/wall siblings: pressing Save as preset with the
  // name row already open folded it instead of silently discarding the typed name and
  // kidnapping focus back to the (now stale) preset select value. Cancel names the
  // fold and returns focus to that opener (disclosure.ts restore pattern), instead of
  // stranding focus on a control the hide just removed from the tab order.
  $("preset-save").addEventListener("click", () => {
    const row = $("preset-name-row");
    if (!row.hidden) {
      row.hidden = true;
      setStatus("preset-status", "Preset save cancelled. Nothing saved. Press Save as preset to save again.");
      return;
    }
    row.hidden = false;
    const input = $<HTMLInputElement>("preset-name");
    input.removeAttribute("aria-invalid"); // left by a refused name from last time
    input.value = $<HTMLSelectElement>("launch-preset").value;
    input.focus();
  });
  $("preset-name-save").addEventListener("click", savePresetAs);
  document.getElementById("preset-name-cancel")?.addEventListener("click", () => { $("preset-name-row").hidden = true; setStatus("preset-status", "Preset save cancelled. Nothing saved. Press Save as preset to save again."); $<HTMLButtonElement>("preset-save").focus(); });
  $("preset-name").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault(); // Enter saves the preset, never launches: see bindDialogKey.
    savePresetAs();
  });
  $("preset-delete").addEventListener("click", () => void guard(deleteChosenPreset(), "preset-status"));
  $("preset-export").addEventListener("click", () => { void guard(Promise.resolve().then(exportPresets), "preset-status"); });
  // The file input is visually hidden (the button above is the control): keyboard and
  // touch users need a focusable, 24px+ target that opens the picker (WCAG 2.1.1,
  // 2.5.8). Clicking the button forwards to the input; the input keeps its
  // aria-labelledby so AT names it the same way. The input itself stays out of the
  // tab order (tabIndex -1 below) so a keyboard user meets one Import stop, not two.
  const presetImport = $<HTMLInputElement>("preset-import");
  presetImport.tabIndex = -1;
  $("preset-import-button").addEventListener("click", () => presetImport.click());
  $<HTMLInputElement>("preset-import").addEventListener("change", (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (file) void guard(importPresets(file), "preset-status");
  });
  return { fillPresets, refuseCorruptPresets };
}

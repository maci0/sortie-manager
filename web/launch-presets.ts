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
   * The stored presets, and whether the stored text is unreadable. Such text must not count as an
   * empty list: a save would overwrite data that may still be recovered, and an export would write
   * an empty backup.
   */
  function storedPresets(): { list: Preset[]; corrupt: boolean } {
    const raw = storeGet(PRESETS_KEY);
    if (raw === null) return { list: [], corrupt: false };
    const list = parsePresets(raw);
    // `[]` is a valid empty store; anything else that parses to an empty list is damaged.
    const corrupt = list.length === 0 && !/^\[\s*\]$/.test(raw.trim());
    if (corrupt) console.warn(`sortie-manager: stored presets for ${PRESETS_KEY} are unreadable; refusing to treat them as empty`);
    return { list, corrupt };
  }

  /** Refuses to save, delete, export or import while the stored presets are unreadable: they are the
   * only copy (docs/recovery.md). True when it refused. */
  function refuseCorruptPresets(): boolean {
    if (!storedPresets().corrupt) return false;
    setStatus("preset-status", "Stored presets are unreadable in this browser, so nothing was changed. Check this site's data in the browser, then reload the page.", "bad");
    return true;
  }

  /** The preset trash, and whether it is unreadable (`trashCorrupt` in `web/presets.ts`): a write
   * would replace every older restore copy. */
  function storedTrash(): { list: Preset[]; corrupt: boolean } {
    const raw = storeGet(PRESET_TRASH_KEY);
    const corrupt = trashCorrupt(raw);
    if (corrupt) console.warn(`sortie-manager: stored preset trash for ${PRESET_TRASH_KEY} is unreadable; refusing to treat it as empty`);
    return { list: parseTrash(raw), corrupt };
  }

  /** Refuses while the trash is unreadable. True when it refused. */
  function refuseCorruptTrash(): boolean {
    if (!storedTrash().corrupt) return false;
    setStatus("preset-status", "Stored preset trash is unreadable in this browser, so nothing was changed. Check this site's data in the browser, then reload the page.", "bad");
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
    // A select takes the offered spelling of the preset's value, compared in NFC: an edited or
    // imported preset can spell a profile in NFD, which no option has, and the select would be empty.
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
      // A save under a name in use replaces the only copy, so that goes to the trash first, as with
      // profiles (src/profiles.ts). If it cannot, nothing is saved (docs/recovery.md). Saving the
      // same form again trashes nothing.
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
    if (!name || !(await ask(`Delete preset ${name}?`, "The form keeps its values; only the saved preset goes. A copy stays in the browser trash.", "Delete", true))) { if (name) setStatus("preset-status", `Delete cancelled. Preset ${name} is still listed. Press Delete preset to delete it.`); return; }
    const delBtn = $<HTMLButtonElement>("preset-delete");
    delBtn.disabled = true;
    delBtn.setAttribute("aria-busy", "true");
    try {
      if (refuseCorruptPresets() || refuseCorruptTrash()) return;
      const list = storedPresets().list;
      const next = deletePreset(list, name);
      // To the trash first: if that fails, the preset stays listed (docs/recovery.md).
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
    // An exported empty list would look like a backup.
    const list = storedPresets().list;
    if (!list.length) { setStatus("preset-status", "No presets to export. Save a preset first, then Export presets."); return; }
    downloadPresets(list, browserTimers);
    setStatus("preset-status", "Exported presets as sortie-manager-presets.json.");
  }

  // The presets are only in this browser's localStorage; the exported file is the backup
  // (docs/recovery.md). An import merges by name and is checked like the stored text.
  async function importPresets(file: File) {
    if (refuseCorruptPresets() || refuseCorruptTrash()) return;
    let merged: ReturnType<typeof mergePresets>;
    let raw: string | null;
    try {
      // `file.text()` would replace invalid UTF-8 by U+FFFD; `decodePresetBytes` refuses it.
      raw = decodePresetBytes(new Uint8Array(await file.arrayBuffer()));
      merged = mergePresets(storedPresets().list, raw);
    } catch (e) {
      // Only reading the file can throw: `mergePresets` returns null for a bad backup.
      setStatus("preset-status", `Could not import presets: that file could not be read, ${errMessage(e)}. Pick the backup file again, then Import it.`, "bad");
      return;
    }
    if (!merged) {
      setStatus("preset-status", importRefusal(raw, storedPresets().list, parseTrash(storeGet(PRESET_TRASH_KEY))), "bad");
      return;
    }
    // An import wins over a preset of the same name, whose form goes to the trash first. If it cannot,
    // the whole import is refused (docs/recovery.md). The same form trashes nothing.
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
    // The number of new names, as a backup can hold only presets that are already here.
    const added = merged.filter((p) => !before.has(presetName(p.name))).length;
    setStatus("preset-status", `Imported presets: ${merged.length} saved, ${added} of them new.`, "good");
  }

  $<HTMLSelectElement>("launch-preset").addEventListener("change", (e) => applyPreset((e.target as HTMLSelectElement).value));
  // Pressed again, it folds the open name row. Cancel does the same and gives the focus back.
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
  // The button stands for the file input, which is visually hidden and out of the tab order: one
  // stop, of at least 24 px (WCAG 2.1.1, 2.5.8).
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

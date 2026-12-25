import { bindDialogKey, describeByStatus, mountDialog } from "./dialog.ts";
import { byId, el, errMessage, showDialogRestoringFocus } from "./dom.ts";

export type Custom = { name: string; path: string; script: string };
export type ProfileList = { builtin: string[]; custom: Custom[] };
type Submits = Map<string, { key: string; payload: string }>;
type App = {
  api: <T>(path: string, init?: RequestInit) => Promise<T>;
  ask: (title: string, text: string, okLabel: string, danger?: boolean) => Promise<boolean>;
  guard: (p: Promise<unknown>, statusId?: string) => Promise<void>;
  setStatus: (id: string, text: string, tone?: "" | "good" | "bad") => void;
  submitKey: (map: Submits, scope: string, payload: string) => string;
  clearSubmitKey: (map: Submits, scope: string) => void;
  releaseSubmitKey: (map: Submits, scope: string, error: unknown) => void;
  readCustoms: () => Promise<ProfileList | null>;
};

const STARTER = "#!/usr/bin/env bash\nset -euo pipefail\n";

const markup = `<dialog id="profiles" aria-labelledby="profiles-title">
  <form method="dialog" id="profiles-form">
    <div class="dialog-head">
      <h2 id="profiles-title">Profiles</h2>
      <button type="button" class="shut" id="profiles-close">Close</button>
    </div>
    <div class="dialog-body">
      <div class="profile-index">
        <button type="button" id="profile-new">New profile</button>
        <h3>Your scripts</h3>
        <ul id="custom-profiles" class="profile-list"></ul>
        <h3>Built in</h3>
        <p id="builtin-profiles"></p>
        <p class="hint">Your scripts are offered in the Launch form too, and launch as the profile path.</p>
      </div>
      <div class="profile-edit">
        <label>Name <input name="name" pattern="[a-z0-9][a-z0-9\\-]{0,39}" aria-describedby="profile-name-hint" autocomplete="off" spellcheck="false" placeholder="my-profile"></label>
        <p class="hint" id="profile-name-hint">Lowercase letters, digits and hyphens, up to 40 characters.</p>
        <label>Script <textarea name="script" rows="16" spellcheck="false" placeholder="#!/usr/bin/env bash"></textarea></label>
      </div>
    </div>
    <div class="dialog-foot">
      <p class="status-line" id="profile-status" role="status"></p>
      <button type="button" id="profile-delete" class="danger">Delete profile</button>
      <span id="profile-unsaved-row" hidden>Unsaved edits</span>
      <button type="button" id="profile-save" class="primary">Save profile</button>
    </div>
  </form>
</dialog>`;

/** Adds the Profiles dialog to the page. Returns what opens it. */
export function mountProfiles({ api, ask, guard, setStatus, submitKey, clearSubmitKey, releaseSubmitKey, readCustoms }: App): (opener: HTMLElement) => Promise<void> {
  const $ = byId;
  const dialog = mountDialog("profiles", markup);
  const form = $<HTMLFormElement>("profiles-form");
  const nameEl = form.elements.namedItem("name") as HTMLInputElement;
  const scriptEl = form.elements.namedItem("script") as HTMLTextAreaElement;
  const saveBtn = $<HTMLButtonElement>("profile-save");
  const delBtn = $<HTMLButtonElement>("profile-delete");
  // Scopes are names. A save and a delete share one, so either drops a lost answer's key of the other: the server would replay it.
  const submits: Submits = new Map();

  /** The script/name as last loaded or saved; null means the blank starter. Dirty edits name themselves here. */
  let loaded: { name: string; script: string } | null = null;
  /** The scripts on the server, by folded name. Only one of these can be deleted. */
  let saved = new Set<string>();
  let busy = false;
  function syncUnsaved(): boolean {
    saveBtn.disabled = busy;
    delBtn.disabled = busy || !saved.has(nameEl.value.trim().normalize("NFC"));
    const dirty = loaded ? nameEl.value !== loaded.name || scriptEl.value !== loaded.script : nameEl.value.trim() !== "" || scriptEl.value !== STARTER;
    $("profile-unsaved-row").hidden = !dirty;
    return dirty;
  }

  /** Marks the name field as the one to fix, with the status line as its reason, or as good again. */
  function nameInvalid(bad: boolean): void {
    if (bad) {
      nameEl.setAttribute("aria-invalid", "true");
      describeByStatus(nameEl, "profile-status");
      nameEl.focus();
    } else {
      nameEl.removeAttribute("aria-invalid");
      nameEl.setAttribute("aria-describedby", "profile-name-hint");
    }
  }

  /** Marks the script in the editor in the list, or none. */
  function mark(b?: HTMLElement): void {
    for (const l of $("custom-profiles").querySelectorAll("button")) l.removeAttribute("aria-current");
    b?.setAttribute("aria-current", "true");
  }

  /** The editor as a new script starts. */
  function blank(): void {
    nameEl.value = "";
    scriptEl.value = STARTER;
    loaded = null;
    nameInvalid(false);
    setStatus("profile-status", "");
    syncUnsaved();
    mark();
  }

  async function open(keepEdit: boolean, opener?: HTMLElement): Promise<void> {
    const r = await readCustoms();
    if (!r) return;
    const customs = r.custom;
    saved = new Set(customs.map((c) => c.name.normalize("NFC")));
    $("builtin-profiles").textContent = r.builtin.join(", ");
    if (!keepEdit) blank();
    else if (nameEl.value) {
      const found = customs.find((c) => c.name.normalize("NFC") === nameEl.value.normalize("NFC"));
      if (found) loaded = { name: found.name, script: found.script };
    }
    syncUnsaved();
    $("custom-profiles").replaceChildren(
      ...(customs.length
        ? customs.map((c) => {
            const b = el("button", { type: "button" }, c.name);
            if (keepEdit && nameEl.value.normalize("NFC") === c.name.normalize("NFC")) b.setAttribute("aria-current", "true");
            b.addEventListener("click", async () => {
              // Loading another profile replaces the editor; unsaved edits are lost silently otherwise.
              // A native confirm prompt cannot run inside the modal Profiles dialog (focus is trapped
              // behind it and the return path is inconsistent), so use the styled ask() dialog,
              // which stacks above it and returns focus to this button (WCAG 2.1.1, 2.4.3).
              if (syncUnsaved() && !(await ask("Discard unsaved profile edits and load this profile?", "The unsaved edits to the profile in the editor are lost.", "Discard edits", true))) { setStatus("profile-status", `Load cancelled. The unsaved profile edits are kept. Press ${c.name} again to load it and discard them.`); return; }
              loaded = { name: c.name, script: c.script };
              nameEl.value = c.name;
              scriptEl.value = c.script;
              nameInvalid(false);
              syncUnsaved();
              setStatus("profile-status", `${c.path}, loaded for editing`);
              mark(b);
            });
            return el("li", {}, b);
          })
        : [el("li", { className: "hint" }, "None yet. Give the script a name, then save it.")]),
    );
    // After a save the dialog may have been closed meanwhile: it stays closed.
    if (!keepEdit && !dialog.open) showDialogRestoringFocus(dialog, opener);
    if (dialog.open) nameEl.focus();
  }

  async function save(remove: boolean): Promise<void> {
    if (busy) return;
    const name = nameEl.value.trim();
    const script = scriptEl.value;
    // Save is a button click, so the name pattern never runs natively (unlike the launch submit path): name the first
    // failure in the live status and mark the field, instead of round-tripping a server reject (WCAG 3.3.1/3.3.3).
    if (!remove && (!name || !nameEl.checkValidity())) {
      const why = !name || nameEl.validity.valueMissing ? "is required"
        : nameEl.validity.patternMismatch ? "must be lowercase letters, digits and hyphens, up to 40 characters, starting with a letter or digit"
        : "is not valid yet";
      setStatus("profile-status", `Profile name ${why}. Fix it, then save again.`, "bad");
      nameInvalid(true);
      return;
    }
    nameInvalid(false); // what the server refuses from here on is not the name
    busy = true;
    syncUnsaved();
    const busyBtn = remove ? delBtn : saveBtn;
    const busyLabel = busyBtn.textContent;
    busyBtn.setAttribute("aria-busy", "true");
    busyBtn.textContent = remove ? "Deleting…" : "Saving…";
    const unbusy = () => {
      busyBtn.removeAttribute("aria-busy");
      busyBtn.textContent = busyLabel;
      busy = false;
      syncUnsaved();
    };
    try {
      if (remove) {
        if (!(await ask(`Delete the profile ${name}?`, "The script file is removed from your profiles directory.", "Delete", true))) { unbusy(); setStatus("profile-status", `Delete cancelled. The profile ${name} is kept. Press Delete profile to delete it.`); return; }
        const delPayload = "{}";
        await api(`profiles/${encodeURIComponent(name)}`, { method: "DELETE", headers: { "idempotency-key": submitKey(submits, name, delPayload) }, body: delPayload });
        clearSubmitKey(submits, name);
        saved.delete(name.normalize("NFC"));
        // Edits that were never saved stay in the editor as a new script.
        const drafted = script !== (loaded?.name === name ? loaded.script : STARTER);
        loaded = null;
        if (!drafted && nameEl.value.trim() === name) {
          nameEl.value = "";
          scriptEl.value = STARTER;
        }
        setStatus("profile-status", `Deleted ${name}${drafted ? ". The unsaved edits are still in the editor" : ""}`, "good");
      } else {
        const putPayload = JSON.stringify({ script });
        const p = await api<Custom>(`profiles/${encodeURIComponent(name)}`, { method: "PUT", headers: { "idempotency-key": submitKey(submits, name, putPayload) }, body: putPayload });
        clearSubmitKey(submits, name);
        setStatus("profile-status", `Saved ${p.path}`, "good");
        loaded = { name: p.name, script: p.script };
        saved.add(p.name.normalize("NFC"));
      }
    } catch (e) {
      // A lost response keeps its key, so the retry replays instead of re-trashing
      // (save) or re-deleting (delete) past the restore point.
      releaseSubmitKey(submits, name, e);
      setStatus("profile-status", `Could not ${remove ? "delete" : "save"} the profile: ${errMessage(e)}. Press ${remove ? "Delete profile" : "Save profile"} to try again.`, "bad");
      // The name was checked above, so the server refused something else: the focus stays on the button for the retry.
      unbusy();
      return;
    }
    unbusy();
    // Stay in the editor with the saved script; closing first would strand the user at the fleet.
    await open(true).catch((e: unknown) => {
      setStatus("profile-status", `${remove ? `Deleted ${name}` : `Saved ${name}`}, but the list of profiles could not be read again: ${errMessage(e)}. Close this dialog and press Profiles to try again.`, "bad");
    });
  }

  for (const field of [nameEl, scriptEl]) for (const kind of ["input", "change"]) field.addEventListener(kind, syncUnsaved);
  saveBtn.addEventListener("click", () => void guard(save(false), "profile-status"));
  delBtn.addEventListener("click", () => void guard(save(true), "profile-status"));
  const leave = async () => {
    if (syncUnsaved() && !(await ask("Discard unsaved profile edits?", "Unsaved edits will be lost.", "Discard edits", true))) setStatus("profile-status", "Close cancelled. The unsaved profile edits are kept. Press Close again to discard them.");
    else dialog.close();
  };
  $("profile-new").addEventListener("click", async () => {
    if (syncUnsaved() && !(await ask("Discard unsaved profile edits and start a new profile?", "The unsaved edits to the profile in the editor are lost.", "Discard edits", true))) { setStatus("profile-status", "Unsaved profile edits are kept. Press New profile again to discard them."); return; }
    blank();
    nameEl.focus();
  });
  $("profiles-close").addEventListener("click", () => void leave());
  // Escape is the same door out. The event is stopped here, before `ask` (stacked above this dialog) has an answer.
  dialog.addEventListener("cancel", (e) => {
    if (!syncUnsaved()) return;
    e.preventDefault();
    void leave();
  });
  bindDialogKey(dialog, "profile-save");
  return (opener) => open(false, opener);
}

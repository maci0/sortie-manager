/** The launch form: what to run, where and from which checkout, what the launch will do in words, and the launch itself. */
import { duration } from "../duration.ts";
import { defined } from "../defined.ts";
import { byId, el, errMessage, showDialogRestoringFocus } from "./dom.ts";
import { nameAndId, shortName } from "./dashboard.ts";
import { bindDialogKey, describeByStatus, fillSelect, mountDialog, pickOption } from "./dialog.ts";
import * as launchPresets from "./launch-presets.ts";
import type { Custom, ProfileList } from "./profiles.ts";
import type { Dock } from "./term.ts";
import type { BrowserTimers } from "./timers.ts";
import type { Item } from "./types.ts";

const markup = `<dialog id="launch" aria-labelledby="launch-title">
  <form method="dialog" id="launch-form">
    <div class="dialog-head">
      <h2 id="launch-title">Launch a machine</h2>
      <button type="button" class="shut" id="launch-close">Close</button>
    </div>
    <div class="dialog-body">
      <div class="presets">
        <label>Preset <select id="launch-preset"></select></label>
        <button type="button" class="quiet" id="preset-save">Save as preset</button>
        <button type="button" class="quiet" id="preset-delete">Delete<span class="visually-hidden"> preset</span></button>
        <button type="button" class="quiet" id="preset-export">Export<span class="visually-hidden"> presets</span></button>
        <button type="button" class="quiet" id="preset-import-button">Import<span class="visually-hidden"> presets</span></button>
        <input type="file" id="preset-import" class="visually-hidden" accept=".json,application/json" aria-labelledby="preset-import-button">
      </div>
      <div class="row" id="preset-name-row" hidden>
        <label>Preset name <input id="preset-name" autocomplete="off" aria-describedby="preset-name-hint" placeholder="batch of scout machines"></label>
        <button type="button" id="preset-name-save">Save preset</button>
        <button type="button" id="preset-name-cancel">Cancel</button>
        <p class="hint" id="preset-name-hint">1 to 64 characters, no leading or trailing spaces.</p>
      </div>
      <p class="status-line" id="preset-status" role="status"></p>
      <div class="step">
        <label for="launch-profile">Profile</label>
        <p class="hint" id="launch-profile-hint">What the machine runs</p>
        <div class="fields"><select name="profile" id="launch-profile" aria-describedby="launch-profile-hint"></select></div>
      </div>
      <div class="step">
        <label for="launch-backend">Backend</label>
        <p class="hint" id="launch-backend-hint">Where it runs</p>
        <div class="fields">
          <select name="backend" id="launch-backend" aria-describedby="launch-backend-hint"></select>
          <label class="count">Machines <input type="number" name="count" id="launch-count" min="1" max="20" value="1" required aria-describedby="launch-count-hint"></label>
          <label data-for-backend="ssh">SSH host <input name="host" placeholder="user@host:22" autocomplete="off"> <span class="hint">Blank takes sortie's default.</span></label>
          <label data-for-backend="provider">Provider <input name="provider" placeholder="name of sortie-provider-NAME" autocomplete="off"> <span class="hint">Blank takes sortie's default.</span></label>
        </div>
        <p class="visually-hidden" id="launch-count-hint">Required. Machines: 1 to 20.</p>
      </div>
      <div class="step">
        <label for="launch-dir">Checkout <span class="required-marker" aria-hidden="true">*</span><span class="visually-hidden">required</span></label>
        <p class="hint">What it works on</p>
        <div class="fields">
          <input name="dir" id="launch-dir" required aria-describedby="launch-dir-hint" placeholder="/home/you/src/project" autocomplete="off" spellcheck="false">
          <p class="hint" id="launch-dir-hint">Absolute path on this computer, shared with the new machine.</p>
        </div>
      </div>
      <div class="step">
        <p class="step-name">Once it runs</p>
        <div class="fields checks">
          <label><input type="checkbox" name="attach" id="launch-attach" checked> Attach when it starts</label>
          <label><input type="checkbox" name="keep"> Keep the VM after the profile exits</label>
          <p class="hint" id="launch-attach-hint" hidden>Attach needs one machine: with several, no terminals open.</p>
        </div>
      </div>
      <details class="group">
        <summary>Session <span class="held"></span></summary>
        <div class="fields" id="launch-session">
          <label data-feature="sessionName" hidden>Session name <input name="name" id="launch-name" pattern="[a-zA-Z][a-zA-Z0-9_.\\-]{0,62}" placeholder="worker-1" autocomplete="off"> <span class="hint">For a launch of one machine.</span></label>
          <label data-feature="rendezvous" hidden>Rendezvous <select name="rendezvous" id="launch-rendezvous"></select></label>
          <label data-feature="labels" hidden>Labels <textarea name="labels" rows="2" placeholder="role=worker&#10;project=demo"></textarea> <span class="hint">One KEY=VALUE per line.</span></label>
        </div>
      </details>
      <details class="group">
        <summary>Environment <span class="held"></span></summary>
        <div class="fields">
          <label data-env-file>Env file <input name="envFile" placeholder="/home/you/project.env" autocomplete="off" spellcheck="false"></label>
          <label data-image>Container image <input name="image" placeholder="ghcr.io/you/dev:latest" autocomplete="off" spellcheck="false"></label>
        </div>
      </details>
      <details class="group">
        <summary>Instructions <span class="held"></span></summary>
        <div class="fields">
          <label data-args>Profile arguments <textarea name="args" rows="3" placeholder="--flag=value"></textarea> <span class="hint">One per line.</span></label>
          <label data-cloud-only>Instructions for the cloud agent <textarea name="message" rows="3" placeholder="e.g. run the review and leave the tree clean"></textarea> <span class="hint">The provider reads this. Do not put secrets here.</span></label>
        </div>
      </details>
    </div>
    <div class="dialog-foot">
      <p class="status-line" id="launch-status" role="status"></p>
      <p class="plan" id="launch-plan"></p>
      <button type="submit" value="launch" class="primary" id="launch-go" aria-describedby="launch-plan">Launch</button>
    </div>
  </form>
</dialog>`;

type Meta = Parameters<typeof launchPresets.setupLaunchBudget>[1] & { sessionName?: boolean; labels?: boolean; rendezvous?: string[]; profiles: string[]; backends: string[] };
type Submit = { key: string; payload: string };
type App = {
  api: <T>(path: string, init?: RequestInit) => Promise<T>;
  ask: (title: string, text: string, okLabel: string, danger?: boolean) => Promise<boolean>;
  guard: (p: Promise<unknown>, statusId?: string) => Promise<void>;
  setStatus: (id: string, text: string, tone?: "" | "good" | "bad") => void;
  setBusy: (b: HTMLButtonElement, on: boolean) => void;
  toast: (text: string, severity: "failed") => void;
  storeGet: (key: string) => string | null;
  storeSet: (key: string, value: string) => boolean;
  submitKey: (map: Submit, scope: string, payload: string) => string;
  clearSubmitKey: (map: Submit, scope: string) => void;
  releaseSubmitKey: (map: Submit, scope: string, error: unknown) => void;
  answerLost: (error: unknown) => boolean;
  /** The manager settings, or null after the page has said why there are none. */
  needMeta: (otherwise: string) => Promise<Meta | null>;
  readCustoms: () => Promise<ProfileList | null>;
  sshHostOf: (i: Item) => string;
  fleet: () => Item[];
  selected: () => string | null;
  select: (id: string) => void;
  attach: (i: Item) => void;
  refreshFleet: () => Promise<void>;
  dock: () => Promise<Dock>;
  openProvisioning: () => Promise<void>;
  browserTimers: BrowserTimers;
};

export type Plan = { count: number; backend: string; host: string; provider: string; profile: string; dir: string; attach: boolean; keep: boolean; ttlSeconds: number };

/** The last part of a local path; either separator, so a Windows path is named correctly. */
const folder = (path: string): string => path.split(/[/\\]/).filter(Boolean).pop() ?? path;
const span = (s: number): string => (s < 60 ? `${s} s` : duration(s));

/** What pressing Launch will do. Every second part is a choice the form holds. */
export function launchPlan(p: Plan): string[] {
  if (!p.dir.trim()) return ["Add the checkout to launch from."];
  const many = p.count > 1;
  const queued = many || !p.attach;
  const machines = many ? "machines" : "machine";
  const start = `${queued ? "Queues" : "Starts"} ${many ? p.count : "one"} `;
  const [before, place, after] = p.backend === "ssh" ? [`${start}${machines} on `, p.host.trim() || "sortie's default SSH host", ""] as const
    : p.backend === "provider" ? [`${start}${machines} from `, p.provider.trim() || "sortie's default provider", ""] as const
    : [start, p.backend, ` ${machines}`] as const;
  return [before, place, `${after}${queued ? " to run " : ", runs "}`, p.profile, " in the checkout ", folder(p.dir.trim()), [
    queued ? "." : ", then attaches a terminal.",
    p.keep ? " The VM stays after the profile exits." : "",
    p.ttlSeconds ? ` sortie asks for its removal when it ends, after ${span(p.ttlSeconds)} at the latest.` : "",
  ].join("")];
}

/** What a fold holds, or what there is to set in it while that is nothing. */
export function heldText(fields: { name: string; value: string; lines: boolean }[]): { text: string; set: boolean } {
  const set = fields.filter((f) => f.value.trim());
  if (!set.length) return { text: fields.map((f, n) => (n ? f.name.toLowerCase() : f.name)).join(", "), set: false };
  return {
    text: set.map((f) => {
      const lines = f.value.split("\n").filter((l) => l.trim());
      return f.lines ? `${f.name}: ${lines.length === 1 ? lines[0]?.trim() : `${lines.length} lines`}` : f.value.trim();
    }).join(" · "),
    set: true,
  };
}

/** Adds the form to the page. `open` shows it with the last choices, `clone` with those of a machine; both tell whether it opened. */
export function mountLaunch({ api, ask, guard, setStatus, setBusy, toast, storeGet, storeSet, submitKey, clearSubmitKey, releaseSubmitKey, answerLost, needMeta, readCustoms, sshHostOf, fleet, selected, select, attach: attachTo, refreshFleet, dock, openProvisioning, browserTimers }: App): { open: (opener?: HTMLElement | null) => Promise<boolean>; clone: (i: Item, opener?: HTMLElement | null) => Promise<void> } {
  const $ = byId;
  const dialog = mountDialog("launch", markup);
  const form = $<HTMLFormElement>("launch-form");
  let meta: Meta | undefined;
  let customs: Custom[] = [];
  /** Why the launch form could not list them, or "": a profile missing from it is then not one that went away. */
  let unread = "";

  function launchProfiles(): [string, string][] {
    return [...(meta?.profiles ?? []).map((p) => [p, p] as [string, string]), ...customs.map((c) => [`custom:${c.name}`, `${c.name}, yours`] as [string, string])];
  }

  // sortie rejects --image for gauntlet/shell/docker, --env-file for shell, profile args for
  // built-in no-arg profiles, and --message/--rendezvous for ssh/provider.
  function scriptProfile(profile: string): boolean {
    return profile !== "gauntlet" && profile !== "shell";
  }
  function supportsEnvFile(profile: string): boolean {
    return profile !== "shell";
  }
  function supportsImage(profile: string): boolean {
    return scriptProfile(profile) && profile !== "docker";
  }
  function supportsArgs(profile: string): boolean {
    return !launchPresets.NO_ARGS_PROFILES.has(profile);
  }
  function cloudBackend(backend: string): boolean {
    return backend !== "ssh" && backend !== "provider";
  }

  function syncLaunchFields() {
    const backend = $<HTMLSelectElement>("launch-backend").value;
    const profile = $<HTMLSelectElement>("launch-profile").value;
    for (const l of document.querySelectorAll<HTMLElement>("[data-for-backend]")) l.hidden = l.dataset.forBackend !== backend;
    for (const l of document.querySelectorAll<HTMLElement>("[data-env-file]")) l.hidden = !supportsEnvFile(profile);
    for (const l of document.querySelectorAll<HTMLElement>("[data-image]")) l.hidden = !supportsImage(profile);
    for (const l of document.querySelectorAll<HTMLElement>("[data-args]")) l.hidden = !supportsArgs(profile);
    for (const l of document.querySelectorAll<HTMLElement>("[data-cloud-only]")) l.hidden = !cloudBackend(backend);
    const nameLabel = document.querySelector<HTMLElement>('[data-feature="sessionName"]');
    if (nameLabel) nameLabel.hidden = !meta?.sessionName;
    const labelsLabel = document.querySelector<HTMLElement>('[data-feature="labels"]');
    if (labelsLabel) labelsLabel.hidden = !meta?.labels;
    const rdvLabel = document.querySelector<HTMLElement>('[data-feature="rendezvous"]');
    if (rdvLabel) {
      const showRdv = Boolean(meta?.rendezvous?.length && cloudBackend(backend));
      rdvLabel.hidden = !showRdv;
      const sel = document.getElementById("launch-rendezvous") as HTMLSelectElement | null;
      if (sel) {
        for (const opt of sel.options) {
          if (opt.value === "tailnet" || opt.value === "boot") opt.disabled = backend === "agy";
        }
        if (backend === "agy" && (sel.value === "tailnet" || sel.value === "boot")) sel.value = "";
      }
    }
    showPlan();
  }

  /** The words beside Launch, and what each fold holds. */
  function showPlan() {
    const d = new FormData(form);
    const s = (k: string) => String(d.get(k) ?? "");
    const parts = launchPlan({
      count: Number(d.get("count")), backend: s("backend"), host: s("host"), provider: s("provider"), dir: s("dir"),
      profile: s("profile").replace(/^custom:/, ""), attach: d.has("attach"), keep: d.has("keep"), ttlSeconds: Number(s("ttlSeconds")),
    });
    $("launch-plan").replaceChildren(...parts.map((part, n) => (n % 2 ? el("strong", {}, part) : part)));
    for (const fold of dialog.querySelectorAll("details")) {
      const labels = [...fold.querySelectorAll("label")].filter((l) => !l.hidden);
      const { text, set } = heldText(labels.map((l) => {
        const field = defined(l.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea"));
        return { name: (l.firstChild?.textContent ?? "").trim(), value: field.disabled ? "" : field.value, lines: field.tagName === "TEXTAREA" };
      }));
      const held = defined(fold.querySelector(".held"));
      held.textContent = text;
      held.classList.toggle("set", set);
    }
  }

  const LAUNCH_KEY = "sortie-manager.launch";
  const LAUNCH_REMEMBERED = ["dir", "host", "provider", "envFile", "image"] as const;
  const LAUNCH_DRAFT_KEY = "sortie-manager.launch-draft";
  /** Text fields kept across a closed launch dialog (a failed validation or an accidental close must not wipe a half-typed spec). */
  const LAUNCH_DRAFT_FIELDS = ["dir", "host", "provider", "name", "labels", "rendezvous", "envFile", "image", "message", "args", "count", "ttlSeconds"] as const;

  function launchDraft(): string {
    const f = form;
    const d: Record<string, string> = {};
    for (const k of ["backend", "profile", ...LAUNCH_DRAFT_FIELDS]) d[k] = (f.elements.namedItem(k) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null)?.value ?? "";
    if ((f.elements.namedItem("keep") as HTMLInputElement).checked) d.keep = "on";
    return JSON.stringify(d);
  }
  const storeLaunchDraft = () => { storeSet(LAUNCH_DRAFT_KEY, launchDraft()); };
  /** Forgets the draft a finished launch came from, never the next one written meanwhile. */
  function dropLaunchDraft(submitted: string): void {
    if (storeGet(LAUNCH_DRAFT_KEY) === submitted) storeSet(LAUNCH_DRAFT_KEY, "{}");
  }

  /** The text fields of a stored form; anything else in there is not ours. Throws on text that is not JSON. */
  function savedFields(key: string): Record<string, string> {
    const saved: unknown = JSON.parse(storeGet(key) ?? "{}");
    return Object.fromEntries(Object.entries(saved ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"));
  }

  /** What a select has no option for, and so does not show: a removed backend or saved script, a rendezvous of a newer sortie. */
  function notOffered(wanted: Partial<Record<"backend" | "profile" | "rendezvous", string | undefined>>): string {
    return Object.entries(wanted).filter(([k, value]) => {
      const list = $<HTMLSelectElement>(`launch-${k}`);
      return value && !list.closest("label")?.hidden && list.value.normalize("NFC") !== value.normalize("NFC");
    }).map(([k, value]) => `${k} ${value?.replace(/^custom:/, "")}`).join(", ");
  }

  const LAUNCH_RUNNING = "The last launch is still being submitted or runs in the terminal. The next one can start when it has ended.";
  let launchOpens = 0;
  async function openLaunch(opener?: HTMLElement | null): Promise<boolean> {
    const open = ++launchOpens;
    customs = [];
    unread = "";
    try {
      const list = await readCustoms();
      if (!list) return false; // Profiles, or this form again, was opened meanwhile
      customs = list.custom;
    } catch (e) {
      if (open !== launchOpens) return false;
      console.warn("sortie-manager: custom profiles unavailable", e);
      unread = `Could not read your profiles: ${errMessage(e)}. Close this form, then press Launch again to use one.`;
    }
    // The last launch's choices come back, so launching the next machine of a batch is one click.
    let last: Record<string, string> = {};
    try {
      last = savedFields(LAUNCH_KEY);
    } catch (e) {
      // a corrupt saved launch is the same as none; JSON.parse is the only thing that throws here.
      // Warn so a repeatedly-corrupt stored value is diagnosable instead of silent.
      console.warn("sortie-manager: invalid launch choices", e);
    }
    // A draft from a previous close reopens verbatim. After a launch there is none, and the remembered last one fills the form.
    let draft: Record<string, string> = {};
    try {
      draft = savedFields(LAUNCH_DRAFT_KEY);
    } catch (e) {
      console.warn("sortie-manager: invalid launch draft", e);
    }
    meta = await needMeta("Launch options did not load. Press Launch again.") ?? undefined;
    if (!meta || open !== launchOpens) return false; // pressed again meanwhile: the newer press fills and shows the form
    const backend = draft.backend || last.backend;
    fillSelect($("launch-backend"), meta.backends.map((b) => [b, b]), pickOption(meta.backends, backend, "grok"));
    const profile = draft.profile || last.profile;
    const offers = launchProfiles();
    // A failed read does not say the script is gone. Keep the choice, which the server refuses without its file, or closing the form would forget it.
    if (unread && profile?.startsWith("custom:")) offers.push([profile, profile.slice(7)]);
    fillSelect($("launch-profile"), offers, pickOption(offers.map(([v]) => v), profile, "gauntlet"));
    if (meta.rendezvous?.length) fillSelect($("launch-rendezvous"), [["", "Default"], ...meta.rendezvous.map((v) => [v, v] as [string, string])], "");
    // The budget setup creates the TTL input, so it runs before the draft fill below can
    // restore a saved lifetime into it (and must not clear a restored value).
    launchPresets.setupLaunchBudget(form, meta, syncLaunchCount);
    for (const k of LAUNCH_DRAFT_FIELDS) {
      const input = form.elements.namedItem(k) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
      if (!input) continue;
      // A field emptied in the draft stays empty: the last launch's env file belongs to another project. Without either it is
      // cleared, as the page still holds the last launch's session name, which sortie refuses twice.
      input.value = k === "count" ? draft[k] || "1" : draft[k] ?? last[k] ?? "";
    }
    (form.elements.namedItem("keep") as HTMLInputElement).checked = draft.keep === "on";
    syncLaunchFields();
    presetRow.fillPresets("");
    syncLaunchCount();
    const gone = notOffered({ backend, profile });
    if (unread) setStatus("launch-status", unread, "bad");
    else if (gone) setStatus("launch-status", `No longer offered: ${gone}. Check what is selected instead before you launch.`, "bad");
    else if ($("launch-go").getAttribute("aria-busy") === "true") setStatus("launch-status", LAUNCH_RUNNING);
    else setStatus("launch-status", "");
    if (!presetRow.refuseCorruptPresets()) setStatus("preset-status", "");
    for (const fold of dialog.querySelectorAll("details")) fold.open = false;
    showDialogRestoringFocus(dialog, opener);
    (form.elements.namedItem("dir") as HTMLInputElement).focus();
    return true;
  }

  function launchSpec(f: HTMLFormElement): Record<string, unknown> {
    const d = new FormData(f);
    const s = (k: string) => String(d.get(k) ?? "").trim();
    const backend = s("backend");
    const profile = s("profile");
    const count = Number(d.get("count") ?? 1);
    // NFC-folded like the clone lookup above: the select value is built from the current
    // `customs` names, but a value carried in from a preset/clone spelling (NFD) must still
    // resolve to its profileFile instead of launching with neither profile nor file.
    const custom = profile.startsWith("custom:") ? customs.find((c) => `custom:${c.name}`.normalize("NFC") === profile.normalize("NFC")) : undefined;
    return {
      dir: s("dir"),
      backend,
      host: backend === "ssh" ? s("host") : "",
      provider: backend === "provider" ? s("provider") : "",
      profile: custom ? "" : profile,
      profileFile: custom?.path ?? "",
      envFile: supportsEnvFile(profile) ? s("envFile") : "",
      image: supportsImage(profile) ? s("image") : "",
      message: cloudBackend(backend) ? s("message") : "",
      name: meta?.sessionName && count === 1 ? s("name") : "",
      labels: meta?.labels && s("labels") ? s("labels").split("\n").map((x) => x.trim()).filter(Boolean) : [],
      rendezvous: meta?.rendezvous?.length && cloudBackend(backend) ? s("rendezvous") : "",
      keep: d.get("keep") === "on",
      ttlSeconds: s("ttlSeconds") ? Number(s("ttlSeconds")) : undefined,
      args: supportsArgs(profile) && s("args") ? s("args").split("\n").map((x) => x.trim()).filter(Boolean) : [],
    };
  }

  /** One key per logical submit, held across retries: a lost response retried by pressing Launch again reuses it, and the server replays. */
  const launchSubmit = { key: "", payload: "" };

  async function launch(f: HTMLFormElement) {
    const go = $<HTMLButtonElement>("launch-go");
    const label = go.textContent;
    setBusy(go, true);
    go.textContent = "Launching…";
    try {
      await launchOnce(f);
    } finally {
      setBusy(go, false);
      go.textContent = label;
      if ($("launch-status").textContent === LAUNCH_RUNNING) setStatus("launch-status", "");
    }
  }

  async function launchOnce(f: HTMLFormElement) {
    setStatus("fleet-action-status", ""); // "Launch failed" about the last try must not stand over a machine this one starts
    const spec = launchSpec(f);
    const d = new FormData(f);
    const attach = d.get("attach") === "on";
    storeSet(LAUNCH_KEY, JSON.stringify(Object.fromEntries(["backend", "profile", ...LAUNCH_REMEMBERED].map((k) => [k, String(d.get(k) ?? "")]))));
    const count = Number(d.get("count"));
    const draft = launchDraft();
    if (count > 1 || !attach) return queueLaunch(spec, count, draft);
    const watched = selected();
    const before = new Set(fleet().map((i) => i.id));
    const termDock = await dock().catch((e: unknown) => {
      console.warn("sortie-manager: terminal import failed", e);
      return null;
    });
    if (!termDock) {
      // The launch dialog is closed by submit, so `launch-status` inside it reads as
      // silence: the fleet-page line (and its toast) is the one the user is looking at.
      toast("Could not launch: the terminal failed to load, so nothing was started. Reload the page, then Launch again.", "failed");
      setStatus("fleet-action-status", "Could not launch: the terminal failed to load, so nothing was started. Reload the page, then Launch again.", "bad");
      return;
    }
    // One key per submit, held across retries (see `submitKey`): a reconnected or
    // retried socket for this submit is refused server-side instead of provisioning twice.
    const payload = JSON.stringify(spec);
    let code: Awaited<ReturnType<Dock["open"]>>;
    try {
      code = await termDock.open(`launch ${folder(String(spec.dir))}`, "/ws/launch", { spec: payload, idem: submitKey(launchSubmit, "launch", payload) });
    } catch (e) {
      // The pane never opened. A client-side throw (terminal setup) happened before any
      // socket existed, so nothing launched and the key may go; a socket that closed
      // without an exit frame resolves null below and keeps its key there instead.
      clearSubmitKey(launchSubmit, "launch");
      toast(`Could not launch: ${errMessage(e)}. Press Launch to try again.`, "failed");
      setStatus("fleet-action-status", `Could not launch: ${errMessage(e)}. Press Launch to try again.`, "bad");
      return;
    }
    await refreshFleet();
    const added = fleet().filter((i) => !before.has(i.id));
    if (code !== 0) {
      // The server has this launch already: the key stays, and nothing new ran.
      if (code === "refused") {
        setStatus("fleet-action-status", "Nothing new was launched: the same launch is still running or has just finished. Look for its machine in the fleet. To add another one like it, give it a session name, or launch again in 10 minutes.", "bad");
        return;
      }
      // No exit frame (null: the socket closed mid-launch) or a client killed by signal (128 and
      // up: the server's provisioning cap) may still have launched: keep the key so a resubmit
      // cannot provision twice. Any other exit, 130 after Ctrl-C too, is sortie's own answer: the server frees the key as well.
      const cancelled = code === 130;
      const lost = code === null || (code > 127 && !cancelled);
      if (!lost) clearSubmitKey(launchSubmit, "launch");
      // The terminal tab already shows the launch output; name it here too, or a refused
      // launch reads as nothing happened once the dialog closes.
      setStatus("fleet-action-status", lost ? `Launch outcome unknown: the terminal closed without reporting. ${added.length ? `New in the fleet since: ${added.map(nameAndId).join(", ")}. If that is not it` : "If no new machine is listed"}, press Launch machine and submit the form unchanged, which cannot start it twice.` : `${cancelled ? "Launch cancelled." : `Launch failed (exit ${code}). See the terminal output, fix the problem, then press Launch to try again.`}${added.length ? ` New in the fleet since: ${added.map(nameAndId).join(", ")}. If the terminal says that the cleanup is not complete, release it.` : ""}`, "bad");
      return;
    }
    clearSubmitKey(launchSubmit, "launch"); // completed: the next submit is a new logical launch
    dropLaunchDraft(draft); // the remembered last launch, not this draft, seeds the next open
    const [fresh, other] = added;
    // The queue or another tab can add machines meanwhile and nothing ties one to this launch: never attach to a guess.
    if (other) setStatus("fleet-action-status", "Launched. Other machines appeared too, so pick yours to attach.", "good");
    // Another machine opened while this one started: leave it open.
    else if (fresh && selected() !== watched && selected() !== fresh.id) setStatus("fleet-action-status", `Launched ${shortName(fresh)}. Open it to attach.`, "good");
    else if (fresh) {
      if (selected() !== fresh.id) select(fresh.id); // already picked while it started: select() would toggle it off
      attachTo(fresh);
    }
    else setStatus("fleet-action-status", "Launched. The machine is not in the list yet. Open it from there to attach.", "good"); // the list could not be read, say
  }

  async function queueLaunch(spec: Record<string, unknown>, count: number, draft: string) {
    const payload = JSON.stringify({ spec, count });
    try {
      const { joined } = await api<{ joined?: true }>("provisioning", { method: "POST", headers: { "idempotency-key": submitKey(launchSubmit, "launch", payload) }, body: payload });
      clearSubmitKey(launchSubmit, "launch");
      if (joined) setStatus("fleet-action-status", "Nothing added: the same launch is still in progress. Submit it again when it has finished.");
      else {
        dropLaunchDraft(draft);
        setStatus("fleet-action-status", `Submitted ${count} ${count === 1 ? "machine" : "machines"} to the provisioning queue`, "good");
      }
      void guard(openProvisioning(), "fleet-action-status");
    } catch (e) {
      releaseSubmitKey(launchSubmit, "launch", e);
      // The launch dialog already closed, so the next step is reopening it; a network/protocol failure keeps the submit key, so the resubmit replays instead of provisioning twice.
      setStatus("fleet-action-status", answerLost(e) ? `No answer about this launch, which may be running: ${errMessage(e)}. Look at the provisioning queue. If it is not there, press Launch machine and submit the form unchanged, which cannot start it twice.` : `Could not launch: ${errMessage(e)}. Press Launch machine to reopen the form, correct it and submit again.`, "bad");
    }
  }

  function syncLaunchCount() {
    // attaching follows one machine's terminal tab; copies have none. The label says
    // why the checkbox is dimmed (WCAG 3.3.1), so a disabled control is never unexplained.
    const many = Number($<HTMLInputElement>("launch-count").value) > 1;
    const attach = $<HTMLInputElement>("launch-attach");
    const timed = Boolean(meta?.launchLimits?.maxTtlSeconds || document.querySelector<HTMLInputElement>("#launch-ttl")?.value);
    attach.disabled = many || timed;
    // The hint explains the dimmed state (WCAG 3.3.1); describe it only while shown, or every SR hears it at count=1.
    if (attach.disabled) attach.setAttribute("aria-describedby", "launch-attach-hint");
    else attach.removeAttribute("aria-describedby");
    const hint = $("launch-attach-hint");
    hint.hidden = !attach.disabled;
    hint.textContent = timed ? "With a lifetime the machine starts without a terminal." : "Attach needs one machine: with several, no terminals open.";
    $<HTMLInputElement>("launch-name").disabled = many;
    showPlan();
  }

  /** Fills the form with the settings of machine `i`. */
  async function clone(i: Item, opener?: HTMLElement | null): Promise<void> {
    if (!(await openLaunch(opener))) return;
    // sortie never lists a script's path: `run` shows "custom", Compose the service's `profile_name`. A saved script of that name need not be this one.
    const script = i.profile === "custom";
    const custom = script || meta?.profiles.includes(i.profile) ? undefined : customs.find((c) => c.name === i.profile);
    const profile = custom ? `custom:${custom.name}` : i.profile;
    for (const [k, v] of Object.entries({
      dir: i.dir ?? "",
      backend: i.backend,
      host: sshHostOf(i),
      provider: "",
      profile,
      name: "",
      // Not the labels by which Compose knows its own: `compose down` would remove the clone as well.
      labels: (i.labels ?? []).filter((l) => !/^compose(-slot|-replaces)?=/.test(l)).join("\n"),
      rendezvous: "",
      envFile: "",
      image: "",
      message: "",
      args: "",
      count: "1",
      ttlSeconds: "",
    })) {
      const ctl = form.elements.namedItem(k) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
      if (ctl) ctl.value = v;
    }
    (form.elements.namedItem("keep") as HTMLInputElement).checked = false;
    const offers = $<HTMLSelectElement>("launch-profile").value === profile;
    syncLaunchFields();
    syncLaunchCount();
    setStatus("launch-status", `${offers ? `Cloning ${shortName(i)}${custom ? ` with your script ${custom.name}. sortie lists only the name: check that it is the same script` : ""}` : unread || `${script ? `sortie does not say which script ${shortName(i)} runs` : `No profile or saved script is called ${i.profile}`}; pick a profile before launching`}${i.backend === "ssh" ? ". sortie does not list the SSH user: add user@ before the host if it needs one" : i.backend === "provider" ? ". sortie does not list the provider: enter its name" : ""}`, offers ? "" : "bad");
  }

  const presetRow = launchPresets.mountPresets({ ask, guard, setStatus, describeByStatus, storeGet, storeSet, fillSelect, notOffered, syncLaunchCount, syncLaunchFields, unread: () => unread, browserTimers });
  $("launch-count").addEventListener("input", syncLaunchCount);
  // A hidden-only field left filled when the backend/profile changes is dropped by launchSpec:
  // name it (and clear it when resolved) instead of surfacing the loss only as a server-side error at launch.
  const syncLaunchStale = () => {
    syncLaunchFields();
    const stale = (["host", "provider", "rendezvous", "envFile", "image", "message", "args"] as const).filter((k) => {
      const elx = document.querySelector<HTMLElement>(`#launch-form [name="${k}"]`);
      return elx?.closest("label")?.hidden && (elx as HTMLInputElement).value.trim();
    });
    const shown = { host: "SSH host", provider: "Provider", rendezvous: "Rendezvous", envFile: "Env file", image: "Container image", message: "Instructions", args: "Profile arguments" } as const;
    if (stale.length) setStatus("launch-status", `Not sent on launch, hidden for this choice: ${stale.map((k) => shown[k]).join(", ")}. Switch back to send them.`, "bad");
    else if ($("launch-status").textContent?.startsWith("Not sent on launch")) setStatus("launch-status", "");
  };
  for (const f of ["launch-backend", "launch-profile"] as const) $(f).addEventListener("change", syncLaunchStale);
  for (const k of ["host", "provider", "rendezvous", "envFile", "image", "message", "args"] as const) {
    const elx = document.querySelector<HTMLElement>(`#launch-form [name="${k}"]`);
    elx?.addEventListener("input", syncLaunchStale);
  }
  form.addEventListener("input", showPlan);
  // The browser cannot point at an invalid field in a closed fold.
  form.addEventListener("invalid", (e) => { (e.target as HTMLElement).closest("details")?.setAttribute("open", ""); }, true);
  form.addEventListener("submit", (e) => {
    const f = e.target as HTMLFormElement;
    void guard(launch(f), "launch-status");
  });
  $("launch-close").addEventListener("click", () => { storeLaunchDraft(); dialog.close(); });
  // Escape closes a native dialog without the click handler: keep the same draft either way out.
  dialog.addEventListener("close", storeLaunchDraft);
  bindDialogKey(dialog, "launch-go");
  return { open: openLaunch, clone };
}

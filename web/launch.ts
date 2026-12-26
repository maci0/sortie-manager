/** The launch form: what to run, where and from which checkout, what the launch will do in words, and the launch itself. */
import { defined } from "../defined.ts";
import { byId, dropPeriod, el, errMessage, showDialogRestoringFocus } from "./dom.ts";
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
          <input name="dir" id="launch-dir" required aria-describedby="launch-dir-hint" placeholder="/home/you/src/project" autocomplete="off" spellcheck="false" data-autofocus>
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
          <label data-feature="holdMode" hidden>Agent hold <select name="holdMode" id="launch-hold-mode"></select> <span class="hint">Grok only. No hold ends the agent turn once SSH is up.</span></label>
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
      <p class="status-line" id="launch-status" role="status" tabindex="-1"></p>
      <p class="plan" id="launch-plan"></p>
      <button type="submit" value="launch" class="primary" id="launch-go" aria-describedby="launch-plan">Launch</button>
    </div>
  </form>
</dialog>`;

type Meta = Parameters<typeof launchPresets.setupLaunchBudget>[1] & { sessionName?: boolean; labels?: boolean; rendezvous?: string[]; noHold?: boolean; hold?: boolean; profiles: string[]; backends: string[] };
type Submit = { key: string; payload: string };
type App = {
  api: <T>(path: string, init?: RequestInit) => Promise<T>;
  ask: (title: string, text: string, okLabel: string, danger?: boolean) => Promise<boolean>;
  guard: (p: Promise<unknown>, statusId?: string) => Promise<void>;
  setStatus: (id: string, text: string, tone?: "" | "good" | "bad") => void;
  setBusy: (b: HTMLButtonElement, on: boolean) => void;
  storeGet: (key: string) => string | null;
  storeSet: (key: string, value: string) => boolean;
  submitKey: (map: Submit, scope: string, payload: string) => string;
  clearSubmitKey: (map: Submit, scope: string) => void;
  releaseSubmitKey: (map: Submit, scope: string, error: unknown) => void;
  answerLost: (error: unknown) => boolean;
  /** The manager settings, or null after the page has said why there are none. */
  needMeta: (otherwise: string) => Promise<Meta | null>;
  peekMeta?: () => Meta | undefined;
  readCustoms: () => Promise<ProfileList | null>;
  sshHostOf: (i: Item) => string;
  fleet: () => Item[];
  selected: () => string | null;
  select: (id: string) => void;
  attach: (i: Item) => void;
  refreshFleet: () => Promise<void>;
  dock: () => Promise<Dock>;
  openProvisioning: () => Promise<void>;
  /** A batch is in the queue. The page says so, and later what became of it. */
  submitted: (job: string, text: string) => void;
  /** A launch without an answer may be in the queue. */
  readQueue: () => void;
  browserTimers: BrowserTimers;
};

export type Plan = { count: number; backend: string; host: string; provider: string; profile: string; dir: string; attach: boolean; keep: boolean; ttlSeconds: number; holdMode?: string };

/** The last part of a local path; either separator, so a Windows path is named correctly. */
const folder = (path: string): string => path.split(/[/\\]/).filter(Boolean).pop() ?? path;
/** A time limit to the second: `duration` rounds down, and a machine would outlive what it says. */
const span = (s: number): string => ([[86_400, "d"], [3_600, "h"], [60, "m"], [1, "s"]] as const)
  .flatMap(([size, unit], n, all) => { const part = Math.floor((s % (all[n - 1]?.[0] ?? Infinity)) / size); return part ? [`${part}${unit}`] : []; }).join(" ");

/** What pressing Launch will do. Every second part is a choice the form holds. */
export function launchPlan(p: Plan): string[] {
  if (!p.dir.trim()) return ["Add the checkout to launch from."];
  if (p.ttlSeconds > 0 && p.profile === "shell") return ["The shell profile cannot have a lifetime. Choose another profile to launch."];
  if (p.ttlSeconds > 0 && p.keep) return ["A machine with a lifetime cannot be kept. Clear Keep the VM to launch."];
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
    p.backend === "grok" && p.holdMode === "no-hold" ? " Agent turn ends once SSH is up." : "",
    p.ttlSeconds > 0 ? ` sortie asks for its removal when it ends, after ${span(p.ttlSeconds)} at the latest.` : "",
  ].join("")];
}

/** The form field that a refusal of `launchArgv` or `copyCount` (`src/`) is about, by the words it starts with; "" where it names none. */
export function refusedField(message: string): string {
  const fields: [RegExp, string][] = [
    [/^Checkout\b/, "dir"], [/^SSH host\b/, "host"], [/^Provider(?! option)\b/, "provider"], [/^Backend\b/, "backend"], [/^Machines\b/, "count"],
    [/^Env file\b/, "envFile"], [/^Container image\b/, "image"], [/^Instructions\b/, "message"], [/^Rendezvous\b/, "rendezvous"], [/^(Agent hold|No hold|Keep holding)\b/, "holdMode"], [/^Labels?\b/, "labels"],
    [/^(A session|Session) name\b/, "name"], [/^A workload lifetime and keeping\b/, "keep"], [/^(A w|W)orkload lifetime\b/, "ttlSeconds"],
    [/^(Profile argument|The \S+ profile takes no arguments)/, "args"], [/^(Profile|Choose a profile|The shell profile)\b/, "profile"],
  ];
  return fields.find(([start]) => start.test(message))?.[1] ?? "";
}

type Refusal = { refused: string; held: boolean };
/**
 * Asks for a launch in a terminal. Resolves with the open connection once sortie runs, and with the server's words when nothing ran:
 * `held` because it has this launch already. Null is a connection that ended without an answer, "unreached" one that never came about:
 * the server starts sortie only on an open connection.
 */
export function askLaunch(spec: string, idem: string): Promise<WebSocket | Refusal | "unreached" | null> {
  const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws/launch?${new URLSearchParams({ spec, idem, cols: "80", rows: "24" })}`);
  ws.binaryType = "arraybuffer";
  return new Promise((resolve) => {
    const settled = new AbortController();
    const { signal } = settled;
    const settle = (answer: WebSocket | Refusal | "unreached" | null) => { settled.abort(); resolve(answer); };
    let said = "";
    let refused = false;
    let reached = false;
    // The server keeps a refused connection open until the page has sent its size.
    ws.addEventListener("open", () => { reached = true; ws.send(JSON.stringify({ t: "r", c: 80, r: 24 })); }, { signal });
    ws.addEventListener("message", (e: MessageEvent<unknown>) => {
      if (typeof e.data !== "string") { said += new TextDecoder().decode(e.data as ArrayBuffer); return; }
      const frame = JSON.parse(e.data) as { t?: string } | null;
      if (frame?.t === "started") settle(ws);
      else if (frame?.t === "exit") refused = true;
    }, { signal });
    ws.addEventListener("close", (e) => {
      settle(refused || e.code === 1011 ? { refused: said || e.reason, held: false } : e.code === 1008 ? { refused: e.reason, held: true } : reached ? null : "unreached");
    }, { signal });
  });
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
export function mountLaunch({ api, ask, guard, setStatus, setBusy, storeGet, storeSet, submitKey, clearSubmitKey, releaseSubmitKey, answerLost, needMeta, peekMeta, readCustoms, sshHostOf, fleet, selected, select, attach: attachTo, refreshFleet, dock, openProvisioning, submitted, readQueue, browserTimers }: App): { open: (opener?: HTMLElement | null) => Promise<boolean>; clone: (i: Item, opener?: HTMLElement | null) => Promise<void> } {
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

  const backendForEls = [...dialog.querySelectorAll<HTMLElement>("[data-for-backend]")];
  const envFileEls = [...dialog.querySelectorAll<HTMLElement>("[data-env-file]")];
  const imageEls = [...dialog.querySelectorAll<HTMLElement>("[data-image]")];
  const argsEls = [...dialog.querySelectorAll<HTMLElement>("[data-args]")];
  const cloudOnlyEls = [...dialog.querySelectorAll<HTMLElement>("[data-cloud-only]")];
  const nameLabel = dialog.querySelector<HTMLElement>('[data-feature="sessionName"]');
  const labelsLabel = dialog.querySelector<HTMLElement>('[data-feature="labels"]');
  const rdvLabel = dialog.querySelector<HTMLElement>('[data-feature="rendezvous"]');
  const holdLabel = dialog.querySelector<HTMLElement>('[data-feature="holdMode"]');
  const folds = [...dialog.querySelectorAll("details")];
  type FoldEntry = { held: HTMLElement; entries: { label: HTMLLabelElement; name: string; field: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement }[] };
  const readFoldMeta = (): FoldEntry[] => folds.map((fold) => ({
    held: defined(fold.querySelector<HTMLElement>(".held")),
    entries: [...fold.querySelectorAll("label")].map((label) => ({
      label,
      name: (label.firstChild?.textContent ?? "").trim(),
      field: defined(label.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea")),
    })),
  }));
  let foldMeta = readFoldMeta();
  let hadTtl = Boolean(form.elements.namedItem("ttlSeconds"));

  function syncLaunchFields(updatePlan = true) {
    const backend = $<HTMLSelectElement>("launch-backend").value;
    const profile = $<HTMLSelectElement>("launch-profile").value;
    for (const l of backendForEls) l.hidden = l.dataset.forBackend !== backend;
    for (const l of envFileEls) l.hidden = !supportsEnvFile(profile);
    for (const l of imageEls) l.hidden = !supportsImage(profile);
    for (const l of argsEls) l.hidden = !supportsArgs(profile);
    for (const l of cloudOnlyEls) l.hidden = !cloudBackend(backend);
    if (nameLabel) nameLabel.hidden = !meta?.sessionName;
    if (labelsLabel) labelsLabel.hidden = !meta?.labels;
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
    if (holdLabel) holdLabel.hidden = !(backend === "grok" && (meta?.noHold || meta?.hold));
    if (updatePlan) showPlan();
  }

  /** The words beside Launch, and what each fold holds. Reads form elements directly to avoid FormData DOM-walk cost. */
  function showPlan() {
    const val = (k: string): string => {
      const e = form.elements.namedItem(k) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
      return !e || e.disabled ? "" : e.value;
    };
    const checkedOf = (k: string): boolean => {
      const e = form.elements.namedItem(k) as HTMLInputElement | null;
      return Boolean(e && !e.disabled && e.checked);
    };
    const parts = launchPlan({
      count: Number(val("count")), backend: val("backend"), host: val("host"), provider: val("provider"), dir: val("dir"),
      profile: val("profile").replace(/^custom:/, ""), attach: checkedOf("attach"), keep: checkedOf("keep"),
      ttlSeconds: Number(val("ttlSeconds")) || meta?.launchLimits?.maxTtlSeconds || 0,
      holdMode: val("holdMode"),
    });
    $("launch-plan").replaceChildren(...parts.map((part, n) => (n % 2 ? el("strong", {}, part) : part)));
    for (const { held, entries } of foldMeta) {
      const { text, set } = heldText(entries.filter((e) => !e.label.hidden).map((e) => ({
        name: e.name,
        value: e.field.disabled ? "" : e.field.value,
        lines: e.field.tagName === "TEXTAREA",
      })));
      if (held.textContent !== text) held.textContent = text;
      held.classList.toggle("set", set);
    }
  }

  /** What the browser had no room to store, such as with full site data: kept for as long as the page is open. */
  const unstored = new Map<string, string>();
  const recall = (key: string): string | null => unstored.get(key) ?? storeGet(key);
  function keep(key: string, value: string): void {
    if (storeSet(key, value)) unstored.delete(key);
    else unstored.set(key, value);
  }

  const LAUNCH_KEY = "sortie-manager.launch";
  const LAUNCH_REMEMBERED = ["dir", "host", "provider", "envFile", "image"] as const;
  const LAUNCH_DRAFT_KEY = "sortie-manager.launch-draft";
  /** Text fields kept across a closed launch dialog (a failed validation or an accidental close must not wipe a half-typed spec). */
  const LAUNCH_DRAFT_FIELDS = ["dir", "host", "provider", "name", "labels", "rendezvous", "holdMode", "envFile", "image", "message", "args", "count", "ttlSeconds"] as const;

  function launchDraft(): string {
    const f = form;
    const d: Record<string, string> = {};
    for (const k of ["backend", "profile", ...LAUNCH_DRAFT_FIELDS]) d[k] = (f.elements.namedItem(k) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null)?.value ?? "";
    if ((f.elements.namedItem("keep") as HTMLInputElement).checked) d.keep = "on";
    d.attach = (f.elements.namedItem("attach") as HTMLInputElement).checked ? "on" : "off";
    return JSON.stringify(d);
  }
  const storeLaunchDraft = () => { keep(LAUNCH_DRAFT_KEY, launchDraft()); };
  /** Forgets the draft a finished launch came from, never the next one written meanwhile. */
  function dropLaunchDraft(submitted: string): void {
    if (recall(LAUNCH_DRAFT_KEY) === submitted) keep(LAUNCH_DRAFT_KEY, "{}");
  }

  /** The text fields of a stored form; anything else in there is not ours. Throws on text that is not JSON. */
  function savedFields(key: string): Record<string, string> {
    const saved: unknown = JSON.parse(recall(key) ?? "{}");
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
  let cachedCustoms: Custom[] | null = null;
  async function openLaunch(opener?: HTMLElement | null): Promise<boolean> {
    const open = ++launchOpens;
    unread = "";
    const customsPending = readCustoms();
    // The last launch's choices come back, so launching the next machine of a batch is one click.
    let last: Record<string, string> = {};
    try {
      last = savedFields(LAUNCH_KEY);
    } catch (e) {
      // Only JSON.parse throws here, and text that is no JSON counts as no saved launch.
      console.warn("sortie-manager: invalid launch choices", e);
    }
    // A draft from a previous close reopens verbatim. After a launch there is none, and the remembered last one fills the form.
    let draft: Record<string, string> = {};
    try {
      draft = savedFields(LAUNCH_DRAFT_KEY);
    } catch (e) {
      console.warn("sortie-manager: invalid launch draft", e);
    }
    meta = peekMeta?.() ?? (await needMeta("Launch options did not load. Press Launch again.")) ?? undefined;
    if (!meta || open !== launchOpens) return false; // pressed again meanwhile: the newer press fills and shows the form
    const backend = draft.backend || last.backend;
    unmark();
    fillSelect($("launch-backend"), meta.backends.map((b) => [b, b]), pickOption(meta.backends, backend, "grok"));
    const profile = draft.profile || last.profile;
    customs = cachedCustoms ?? [];
    const applyProfiles = (showGone: boolean) => {
      const offers = launchProfiles();
      // A failed read does not say the script is gone. Keep the choice, which the server refuses without its file, or closing the form would forget it.
      if (unread && profile?.startsWith("custom:")) offers.push([profile, profile.slice(7)]);
      else if (!showGone && profile?.startsWith("custom:") && !offers.some(([v]) => v.normalize("NFC") === profile.normalize("NFC"))) offers.push([profile, profile.slice(7)]);
      fillSelect($("launch-profile"), offers, pickOption(offers.map(([v]) => v), profile, "gauntlet"));
    };
    applyProfiles(cachedCustoms !== null);
    if (meta.rendezvous?.length) fillSelect($("launch-rendezvous"), [["", "Default"], ...meta.rendezvous.map((v) => [v, v] as [string, string])], "");
    if (meta.noHold || meta.hold) {
      const holdOptions: [string, string][] = [["", "Default"]];
      if (meta.noHold) holdOptions.push(["no-hold", "No hold (zero hold tokens)"]);
      if (meta.hold) holdOptions.push(["hold", "Keep holding"]);
      fillSelect($("launch-hold-mode"), holdOptions, "");
    }
    // This adds the lifetime field, so it comes before the loop that fills it from the draft.
    launchPresets.setupLaunchBudget(form, meta, syncLaunchCount);
    if (!hadTtl && form.elements.namedItem("ttlSeconds")) {
      hadTtl = true;
      foldMeta = readFoldMeta();
    }
    for (const k of LAUNCH_DRAFT_FIELDS) {
      const input = form.elements.namedItem(k) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
      if (!input) continue;
      // A field emptied in the draft stays empty: the last launch's env file belongs to another project. Without either it is
      // cleared, as the page still holds the last launch's session name, which sortie refuses twice.
      input.value = k === "count" ? draft[k] || "1" : draft[k] ?? last[k] ?? "";
    }
    (form.elements.namedItem("keep") as HTMLInputElement).checked = draft.keep === "on";
    if (draft.attach) $<HTMLInputElement>("launch-attach").checked = draft.attach === "on";
    syncLaunchFields(false);
    presetRow.fillPresets("");
    syncLaunchCount();
    if ($("launch-go").getAttribute("aria-busy") === "true") setStatus("launch-status", LAUNCH_RUNNING);
    else setStatus("launch-status", "");
    if (!presetRow.refuseCorruptPresets()) setStatus("preset-status", "");
    for (const fold of folds) fold.open = false;
    showDialogRestoringFocus(dialog, opener);
    const initialProfile = $<HTMLSelectElement>("launch-profile").value;
    try {
      const list = await customsPending;
      if (!list || open !== launchOpens) return false; // Profiles, or this form again, was opened meanwhile
      customs = cachedCustoms = list.custom;
    } catch (e) {
      if (open !== launchOpens) return false;
      console.warn("sortie-manager: custom profiles unavailable", e);
      unread = `Could not read your profiles: ${errMessage(e)}. Close this form, then press Launch again to use one.`;
      customs = [];
    }
    if ($<HTMLSelectElement>("launch-profile").value === initialProfile) {
      applyProfiles(true);
      syncLaunchFields();
      syncLaunchCount();
    }
    const gone = notOffered({ backend, profile });
    if (unread) setStatus("launch-status", unread, "bad");
    else if (gone) setStatus("launch-status", `No longer offered: ${gone}. Check what is selected instead before you launch.`, "bad");
    else if ($("launch-go").getAttribute("aria-busy") === "true") setStatus("launch-status", LAUNCH_RUNNING);
    else setStatus("launch-status", "");
    return true;
  }

  function launchSpec(f: HTMLFormElement): Record<string, unknown> {
    const d = new FormData(f);
    const s = (k: string) => String(d.get(k) ?? "").trim();
    const backend = s("backend");
    const profile = s("profile");
    const count = Number(d.get("count") ?? 1);
    // Compared in NFC: a value from a preset can be in NFD, and the launch would go without its script.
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
      holdMode: backend === "grok" && (meta?.noHold || meta?.hold) ? s("holdMode") : "",
      keep: d.get("keep") === "on",
      ttlSeconds: s("ttlSeconds") ? Number(s("ttlSeconds")) : undefined,
      args: supportsArgs(profile) && s("args") ? s("args").split("\n").map((x) => x.trim()).filter(Boolean) : [],
    };
  }

  /** One key per logical submit, held across retries: a lost response retried by pressing Launch again reuses it, and the server replays. */
  const launchSubmit = { key: "", payload: "" };
  const SUBMIT_KEY = "sortie-manager.launch-submit";
  /** The tab keeps the key across a reload too, after which the form comes back from its draft. */
  const holdSubmit = () => {
    try {
      sessionStorage.setItem(SUBMIT_KEY, JSON.stringify(launchSubmit));
    } catch (e) {
      console.warn("sortie-manager: cannot keep the launch key across a reload", e);
    }
  };
  try {
    const { key, payload } = Object(JSON.parse(sessionStorage.getItem(SUBMIT_KEY) ?? "{}")) as { key?: unknown; payload?: unknown };
    if (typeof key === "string" && typeof payload === "string") Object.assign(launchSubmit, { key, payload });
  } catch (e) {
    console.warn("sortie-manager: no launch key from before a reload", e);
  }
  const keyFor = (payload: string): string => {
    const key = submitKey(launchSubmit, "launch", payload);
    holdSubmit();
    return key;
  };
  const freeKey = () => {
    clearSubmitKey(launchSubmit, "launch");
    holdSubmit();
  };

  const SLOW = "Still waiting for the server. You can close this form: the page says how the launch went.";
  const SLOW_MS = 2_000;
  /** A launch as it was sent: from which showing of the form, with what in it, and the folder it is called by. */
  type Sent = { open: number; draft: string; from: string };
  /** The launch the server has not answered yet. */
  let unanswered: Sent | null = null;

  let unmark = () => {};
  /** Puts a refusal at the field it is about, until the form is changed: the cause may be in another field. False when the form shows no such field. */
  function mark(refusal: string): boolean {
    const name = refusedField(refusal);
    const field = name ? form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null : null;
    const label = field?.closest("label") ?? null;
    if (!field || field.disabled || label?.hidden) return false;
    const nothing = "Nothing was launched. Correct the marked field.";
    const hints = field.getAttribute("aria-describedby");
    const why = el("p", { id: "launch-refusal" }, refusal);
    (label ?? field).after(why);
    field.setAttribute("aria-invalid", "true");
    field.setAttribute("aria-describedby", [why.id, hints].filter(Boolean).join(" "));
    unmark = () => {
      unmark = () => {};
      why.remove();
      field.removeAttribute("aria-invalid");
      if (hints) field.setAttribute("aria-describedby", hints);
      else field.removeAttribute("aria-describedby");
      if ($("launch-status").textContent === nothing) setStatus("launch-status", "");
    };
    field.closest("details")?.setAttribute("open", "");
    setStatus("launch-status", nothing, "bad");
    field.focus();
    return true;
  }

  /** Says why a launch did not go through: in the form while that is open, else on the page. `refusal` is the server's reason. */
  function explain(sent: Sent, inForm: string, onPage: string, refusal = ""): void {
    unanswered = null;
    if (!dialog.open) { setStatus("fleet-action-status", onPage, "bad"); return; }
    // The form may have been changed while the server took its time: what was refused is then not what it shows.
    const same = launchDraft() === sent.draft;
    if (same && mark(refusal)) return;
    setStatus("launch-status", inForm, "bad");
    if (same) $("launch-status").focus();
  }

  /** The server has taken the launch: closes the form it came from. False when that is closed already, or shown anew. */
  function closeForm(sent: Sent): boolean {
    unanswered = null;
    if (!dialog.open || sent.open !== launchOpens) return false;
    dialog.close();
    return true;
  }

  async function launch(f: HTMLFormElement) {
    const go = $<HTMLButtonElement>("launch-go");
    const label = go.textContent;
    unmark();
    setStatus("launch-status", "");
    const spec = launchSpec(f);
    const sent = unanswered = { open: launchOpens, draft: launchDraft(), from: folder(String(spec.dir)) };
    keep(LAUNCH_DRAFT_KEY, sent.draft); // for a reload before the answer
    setBusy(go, true);
    go.textContent = "Launching…";
    const slow = browserTimers.setTimeout(() => { if (unanswered === sent && dialog.open) setStatus("launch-status", SLOW); }, SLOW_MS);
    try {
      await launchOnce(f, spec, sent);
    } finally {
      browserTimers.clearTimeout(slow);
      unanswered = null;
      setBusy(go, false);
      go.textContent = label;
      if ([LAUNCH_RUNNING, SLOW].includes($("launch-status").textContent ?? "")) setStatus("launch-status", "");
    }
  }

  async function launchOnce(f: HTMLFormElement, spec: Record<string, unknown>, sent: Sent) {
    setStatus("fleet-action-status", ""); // "Launch failed" about the last try must not stand over a machine this one starts
    const d = new FormData(f);
    keep(LAUNCH_KEY, JSON.stringify(Object.fromEntries(["backend", "profile", ...LAUNCH_REMEMBERED].map((k) => [k, String(d.get(k) ?? "")]))));
    const count = Number(d.get("count"));
    if (count > 1 || d.get("attach") !== "on") return queueLaunch(spec, count, sent);
    const watched = selected();
    const before = new Set(fleet().map((i) => i.id));
    const termDock = await dock().catch((e: unknown) => {
      console.warn("sortie-manager: terminal import failed", e);
      return null;
    });
    if (!termDock) {
      const text = "Could not launch: the terminal failed to load, so nothing was started. Reload the page, then launch again.";
      return explain(sent, text, text);
    }
    const payload = JSON.stringify(spec);
    const answer = await askLaunch(payload, keyFor(payload));
    if (answer === "unreached") {
      void refreshFleet(); // the page then says whether it is signed out
      const text = `Nothing was launched from ${sent.from}: the server did not answer. If it was restarted, sign in with its new link, then launch again.`;
      return explain(sent, text, text);
    }
    if (!answer) {
      // It may have been taken before the connection broke: the key stays, so that a resubmit cannot provision twice.
      const lost = `No answer about the launch from ${sent.from}, which may be running. Look for its machine in the fleet. If it is not there`;
      return explain(sent, `${lost}, press Launch again with the form unchanged, which cannot start it twice.`, `${lost}, press Launch machine and submit the form unchanged, which cannot start it twice.`);
    }
    if ("refused" in answer) {
      if (answer.held) { // the server has this launch already: the key stays, and nothing new ran
        const text = "Nothing new was launched: the same launch is still running or has just finished. Look for its machine in the fleet. To add another one like it, give it a session name, or launch again in 10 minutes.";
        return explain(sent, text, text);
      }
      freeKey();
      return refused(sent, answer.refused);
    }
    const shown = closeForm(sent);
    if (!shown) setStatus("fleet-action-status", `Launching ${sent.from}. Its output is in the terminal.`);
    let code: Awaited<ReturnType<Dock["open"]>>;
    let pane: HTMLElement | undefined;
    try {
      const run = termDock.open(`launch ${sent.from}`, "/ws/launch", {}, answer, !shown);
      pane = termDock.newest;
      code = await run;
    } catch (e) {
      answer.close(); // it runs on without its terminal
      setStatus("fleet-action-status", `The launch from ${sent.from} is running, but its terminal could not open: ${errMessage(e)}. Look for its machine in the fleet.`, "bad");
      return;
    }
    await refreshFleet();
    const added = fleet().filter((i) => !before.has(i.id));
    if (code !== 0) {
      // No exit frame (null: the socket closed mid-launch) or a client killed by signal (128 and
      // up: the server's provisioning cap) may still have launched: keep the key so a resubmit
      // cannot provision twice. Any other exit, 130 after Ctrl-C too, is sortie's own answer: the server frees the key as well.
      const cancelled = code === 130;
      const lost = code === null || (code > 127 && !cancelled);
      if (!lost) freeKey();
      // Said here too: the terminal tab shows it, but may not be in view.
      setStatus("fleet-action-status", lost ? `Launch outcome unknown: the terminal closed without reporting. ${added.length ? `New in the fleet since: ${added.map(nameAndId).join(", ")}. If that is not it` : "If no new machine is listed"}, press Launch machine and submit the form unchanged, which cannot start it twice.` : `${cancelled ? "Launch cancelled." : `Launch failed (exit ${code}). See the terminal output, fix the problem, then press Launch to try again.`}${added.length ? ` New in the fleet since: ${added.map(nameAndId).join(", ")}. If the terminal says that the cleanup is not complete, release it.` : ""}`, "bad");
      return;
    }
    freeKey(); // completed: the next submit is a new logical launch
    dropLaunchDraft(sent.draft); // the remembered last launch, not this draft, seeds the next open
    setStatus("fleet-action-status", "");
    const [fresh, other] = added;
    const at = document.activeElement;
    const typing = Boolean(at?.matches("input, textarea, select, canvas") && !pane?.contains(at));
    // The queue or another tab can add machines meanwhile and nothing ties one to this launch: never attach to a guess.
    if (other) setStatus("fleet-action-status", "Launched. Other machines appeared too, so pick yours to attach.", "good");
    // Another machine opened while this one started, or the operator went on to something else: leave it open.
    // Nor take the keyboard from a filter, or from another terminal or desktop.
    else if (fresh && (typing || ((!shown || selected() !== watched) && selected() !== fresh.id))) setStatus("fleet-action-status", `Launched ${shortName(fresh)}. ${selected() === fresh.id ? "Press Attach for its terminal" : "Open it to attach"}.`, "good");
    else if (fresh) {
      if (selected() !== fresh.id) select(fresh.id); // already picked while it started: select() would toggle it off
      attachTo(fresh);
    }
    else setStatus("fleet-action-status", "Launched. The machine is not in the list yet. Open it from there to attach.", "good"); // the list could not be read, say
  }

  function refused(sent: Sent, reason: string): void {
    explain(sent, `Nothing was launched: ${dropPeriod(reason)}.`, `Could not launch ${sent.from}: ${dropPeriod(reason)}. Press Launch machine to correct the form.`, reason);
  }

  async function queueLaunch(spec: Record<string, unknown>, count: number, sent: Sent) {
    const payload = JSON.stringify({ spec, count });
    let job: { id: string; joined?: true };
    try {
      job = await api<{ id: string; joined?: true }>("provisioning", { method: "POST", headers: { "idempotency-key": keyFor(payload) }, body: payload });
    } catch (e) {
      releaseSubmitKey(launchSubmit, "launch", e);
      holdSubmit();
      if (!answerLost(e)) { refused(sent, errMessage(e)); return; }
      // A network or protocol failure keeps the submit key, so the resubmit replays instead of provisioning twice.
      const lost = `No answer about the launch from ${sent.from}, which may be running: ${errMessage(e)}. Look at the queue. If it is not there`;
      explain(sent, `${lost}, press Launch again with the form unchanged, which cannot start it twice.`, `${lost}, press Launch machine and submit the form unchanged, which cannot start it twice.`);
      readQueue();
      return;
    }
    freeKey();
    if (job.joined) {
      const text = "Nothing was added: the same launch is still in progress. Submit it again when it has finished.";
      explain(sent, text, text);
      return;
    }
    const closed = new Promise<unknown>((done) => { dialog.addEventListener("close", done, { once: true }); });
    const shown = closeForm(sent);
    if (shown) await closed; // it stores the draft and gives the focus back
    dropLaunchDraft(sent.draft);
    submitted(job.id, `Submitted ${count} ${count === 1 ? "machine" : "machines"} from ${sent.from} to the queue`);
    if (shown) void guard(openProvisioning(), "fleet-action-status");
  }

  function syncLaunchCount() {
    // Attach follows the terminal tab of one machine; copies have none.
    const many = Number($<HTMLInputElement>("launch-count").value) > 1;
    const attach = $<HTMLInputElement>("launch-attach");
    const timed = Boolean(meta?.launchLimits?.maxTtlSeconds || document.querySelector<HTMLInputElement>("#launch-ttl")?.value);
    attach.disabled = many || timed;
    // The hint says why the box is off (WCAG 3.3.1). It describes the box only then, or it would be read with one machine too.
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
    const custom = script || meta?.profiles.includes(i.profile) ? undefined : customs.find((c) => c.name.normalize("NFC") === i.profile.normalize("NFC"));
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
      holdMode: "",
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
  // `launchSpec` drops a field that the backend or profile hides: say so before the launch.
  const STALE_FIELDS = ["host", "provider", "rendezvous", "holdMode", "envFile", "image", "message", "args"] as const;
  const syncLaunchStale = () => {
    syncLaunchFields();
    const stale = STALE_FIELDS.filter((k) => {
      const elx = document.querySelector<HTMLElement>(`#launch-form [name="${k}"]`);
      return elx?.closest("label")?.hidden && (elx as HTMLInputElement).value.trim();
    });
    const shown = { host: "SSH host", provider: "Provider", rendezvous: "Rendezvous", holdMode: "Agent hold", envFile: "Env file", image: "Container image", message: "Instructions", args: "Profile arguments" } as const;
    if (stale.length) setStatus("launch-status", `Not sent on launch, hidden for this choice: ${stale.map((k) => shown[k]).join(", ")}. Switch back to send them.`, "bad");
    else if ($("launch-status").textContent?.startsWith("Not sent on launch")) setStatus("launch-status", "");
  };
  for (const f of ["launch-backend", "launch-profile"] as const) $(f).addEventListener("change", syncLaunchStale);
  for (const k of STALE_FIELDS) {
    document.querySelector<HTMLElement>(`#launch-form [name="${k}"]`)?.addEventListener("input", syncLaunchStale);
  }
  form.addEventListener("input", (e) => {
    if (!(e.target as HTMLElement).closest("#preset-name-row")) unmark();
    showPlan();
  });
  // The browser cannot point at an invalid field in a closed fold.
  form.addEventListener("invalid", (e) => { (e.target as HTMLElement).closest("details")?.setAttribute("open", ""); }, true);
  form.addEventListener("submit", (e) => {
    e.preventDefault(); // open until the server has answered
    void guard(launch(form), "launch-status");
  });
  $("launch-close").addEventListener("click", () => { storeLaunchDraft(); dialog.close(); });
  // Escape closes a native dialog without the click handler: keep the same draft either way out.
  dialog.addEventListener("close", () => {
    storeLaunchDraft();
    if (unanswered) setStatus("fleet-action-status", `Launching ${unanswered.from}. The server has not answered yet.`);
  });
  bindDialogKey(dialog, "launch-go");
  return { open: openLaunch, clone };
}

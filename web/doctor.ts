/** The Preflight dialog: the choices of a launch, checked by `sortie doctor` before anything starts. */
import { bindDialogKey, fillSelect, lamp, mountDialog, pickOption, stateBar } from "./dialog.ts";
import { byId as $, el, errMessage, showDialogRestoringFocus } from "./dom.ts";
import type { Item } from "./types.ts";

const markup = `<dialog id="doctor" aria-labelledby="doctor-title">
  <form method="dialog">
    <div class="dialog-head">
      <h2 id="doctor-title">Preflight</h2>
      <button type="button" class="shut" id="doctor-close-top">Close</button>
    </div>
    <div class="dialog-body">
      <div class="step">
        <label for="doctor-profile">Profile</label>
        <p class="hint" id="doctor-profile-hint">Your own scripts are not checked here</p>
        <div class="fields"><select id="doctor-profile" aria-describedby="doctor-profile-hint"></select></div>
      </div>
      <div class="step">
        <label for="doctor-backend">Backend</label>
        <div class="fields">
          <select id="doctor-backend"></select>
          <label data-doctor-backend="ssh" hidden>SSH host <input id="doctor-host" placeholder="user@host:22" autocomplete="off"> <span class="hint">Blank takes sortie's default.</span></label>
          <label data-doctor-backend="provider" hidden>Provider <input id="doctor-provider" placeholder="name of sortie-provider-NAME" autocomplete="off"> <span class="hint">Blank takes sortie's default.</span></label>
        </div>
      </div>
      <div class="step">
        <label for="doctor-dir">Checkout</label>
        <p class="hint" id="doctor-dir-hint">Blank checks the manager's own</p>
        <div class="fields">
          <input id="doctor-dir" data-autofocus aria-describedby="doctor-dir-hint" placeholder="/home/you/src/project" autocomplete="off" spellcheck="false">
          <div class="checks" data-doctor-all hidden>
            <label><input type="checkbox" id="doctor-all"> Check all backends, rendezvous, mux and agent</label>
          </div>
        </div>
      </div>
      <div id="doctor-result">
        <p id="doctor-status" role="status">Run the checks to see what would stop a launch with these choices. Nothing is started.</p>
        <ul id="doctor-checks" class="checks-list"></ul>
      </div>
      <div class="step" id="doctor-recover-step" hidden>
        <span class="step-name">Untracked Grok agents</span>
        <div class="fields">
          <div class="row">
            <button type="button" id="doctor-recover-scan">Scan untracked agents</button>
          </div>
          <p class="status-line" id="doctor-recover-status" role="status"></p>
          <ul id="doctor-recover-list" class="checks-list"></ul>
        </div>
      </div>
    </div>
    <div class="dialog-foot">
      <button type="button" id="doctor-run" class="primary">Run checks</button>
    </div>
  </form>
</dialog>`;

type Check = { name: string; status: string; message: string | null };

/** The checks to act on first: failures, then warnings, then what passed. */
const rank = (c: Check): number => (c.status === "fail" ? 0 : c.status === "ok" ? 2 : 1);
const markOf = (c: Check): string => (["failed", "caution", "running"] as const)[rank(c)] ?? "caution";

/** What the checks say in one line. */
export function verdict(checks: Check[]): string {
  const [failed, warned, passed] = [0, 1, 2].map((r) => checks.filter((c) => rank(c) === r).length) as [number, number, number];
  if (!checks.length) return "sortie reported no checks";
  if (passed === checks.length) return checks.length === 1 ? "The check passed" : `All ${checks.length} checks passed`;
  const warnings = warned ? `${warned} ${warned === 1 ? "warning" : "warnings"}` : "";
  return failed ? [`${failed} of ${checks.length} checks failed`, warnings].filter(Boolean).join(", ") : `${warnings}, nothing failed`;
}

/** Adds the dialog to the page. Returns what opens it, with the choices of the launch form and the machine on screen. */
export function mountDoctor({ api, needMeta, peekMeta, current, sshHostOf }: {
  api: <T>(path: string) => Promise<T>;
  /** The manager settings, or null after the page has said why there are none. */
  needMeta: (otherwise: string) => Promise<{ backends: string[]; profiles: string[]; doctorAll?: boolean; recover?: boolean } | null>;
  peekMeta?: () => { backends: string[]; profiles: string[]; doctorAll?: boolean; recover?: boolean } | undefined;
  current: () => Item | undefined;
  sshHostOf: (i: Item) => string;
}): (opener?: HTMLElement | null) => Promise<void> {
  const dialog = mountDialog("doctor", markup);
  const backendEl = $<HTMLSelectElement>("doctor-backend");
  const profileEl = $<HTMLSelectElement>("doctor-profile");
  const dirEl = $<HTMLInputElement>("doctor-dir");
  const hostEl = $<HTMLInputElement>("doctor-host");
  const providerEl = $<HTMLInputElement>("doctor-provider");
  const allWrap = dialog.querySelector<HTMLElement>("[data-doctor-all]");
  const allEl = $<HTMLInputElement>("doctor-all");
  const recoverStep = $("doctor-recover-step");
  const recoverBtn = $<HTMLButtonElement>("doctor-recover-scan");
  const recoverStatus = $("doctor-recover-status");
  const recoverList = $("doctor-recover-list");
  const runBtn = $<HTMLButtonElement>("doctor-run");
  const list = $("doctor-checks");
  const status = $("doctor-status");
  let running = false;
  let scanning = false;
  /** The choices the rows on screen were checked for. */
  let checked = "";

  function choices(): string {
    const q = new URLSearchParams({ backend: backendEl.value, profile: profileEl.value, dir: dirEl.value.trim() });
    if (backendEl.value === "ssh" && hostEl.value.trim()) q.set("host", hostEl.value.trim());
    if (backendEl.value === "provider" && providerEl.value.trim()) q.set("provider", providerEl.value.trim());
    if (allEl.checked && allWrap && !allWrap.hidden) q.set("all", "1");
    return String(q);
  }

  /** The line over the rows, with a cell for each check under it. Cleared first: an identical repeated result still announces (WCAG 4.1.3). */
  function say(text: string, tone = "verdict", states: string[] = []) {
    status.textContent = "";
    status.className = tone;
    status.textContent = text;
    $("doctor-result").querySelector(".state-bar")?.remove();
    if (states.length) status.after(stateBar(states));
  }

  // The rows are about the choices that were checked: once one changes, say so, or a passed check
  // reads as one of the new choice.
  function markStale() {
    if (running || !list.querySelector("li") || choices() === checked) return;
    // Once per run: `input` fires with every key.
    if (list.querySelector("li.stale")) return;
    say("Checks are stale. Press Run checks to check the current choices.");
    for (const row of list.querySelectorAll("li")) {
      row.classList.add("stale");
      const mark = row.querySelector(".lamp");
      if (mark) mark.className = "lamp queued"; // unknown until the next run
    }
  }

  async function run() {
    if (running) return;
    running = true;
    runBtn.disabled = true;
    runBtn.textContent = "Checking…";
    checked = choices();
    say("Checking…");
    list.replaceChildren();
    try {
      const { checks } = await api<{ ok: boolean; checks: Check[] }>(`doctor?${checked}`);
      const sorted = checks.toSorted((a, b) => rank(a) - rank(b));
      say(verdict(checks), "verdict", sorted.map(markOf));
      list.replaceChildren(...sorted.map((c) => el("li", {},
        lamp(markOf(c)),
        el("span", {}, c.name, el("span", { className: "visually-hidden" }, `: ${c.status}`)),
        ...(c.message ? [el("span", { className: "message", lang: "und", dir: "auto" }, c.message)] : []))));
    } catch (e) {
      say(`Could not run preflight checks: ${errMessage(e)}. Press Run checks to try again.`, "status-line bad");
    } finally {
      running = false;
      runBtn.disabled = false;
      runBtn.textContent = "Run checks";
      // A choice changed during the run: these rows are for the earlier one.
      markStale();
    }
  }

  async function scanRecover() {
    if (scanning) return;
    scanning = true;
    recoverBtn.disabled = true;
    recoverBtn.textContent = "Scanning…";
    recoverStatus.textContent = "";
    recoverStatus.className = "status-line";
    recoverStatus.textContent = "Scanning for untracked Grok agents…";
    recoverList.replaceChildren();
    try {
      const result = await api<{ agents?: string[] }>("recover");
      const agents = Array.isArray(result.agents) ? result.agents : [];
      if (!agents.length) {
        recoverStatus.className = "status-line good";
        recoverStatus.textContent = "No untracked Grok agents found.";
      } else {
        recoverStatus.className = "status-line";
        recoverStatus.textContent = `Found ${agents.length} untracked Grok ${agents.length === 1 ? "agent" : "agents"}. Inspect or remove with sortie rm --force <id>.`;
        recoverList.replaceChildren(...agents.map((agent) => el("li", {},
          lamp("caution"),
          el("span", { lang: "und", dir: "auto" }, agent),
          el("span", { className: "message" }, "Not tracked in local sortie store"))));
      }
    } catch (e) {
      recoverStatus.className = "status-line bad";
      recoverStatus.textContent = `Could not scan untracked agents: ${errMessage(e)}. Press Scan untracked agents to try again.`;
    } finally {
      scanning = false;
      recoverBtn.disabled = false;
      recoverBtn.textContent = "Scan untracked agents";
    }
  }

  const syncFields = () => {
    for (const l of dialog.querySelectorAll<HTMLElement>("[data-doctor-backend]")) l.hidden = l.dataset.doctorBackend !== backendEl.value;
  };
  /** What the open machine filled in: replaced by the next one's, unlike a typed value. */
  const filled = new Map<HTMLInputElement, string>();
  const prefill = (field: HTMLInputElement, value: string) => {
    if (field.value && field.value !== filled.get(field)) return;
    field.value = value;
    filled.set(field, value);
  };
  const chosen = (id: string) => (document.getElementById(id) as HTMLSelectElement | null)?.value || undefined;
  backendEl.addEventListener("change", syncFields);
  for (const field of [backendEl, profileEl, dirEl, hostEl, providerEl]) for (const kind of ["input", "change"]) field.addEventListener(kind, markStale);
  allEl.addEventListener("change", markStale);
  // Reopening refills the selects without a change event, then focuses the directory.
  dialog.addEventListener("focusin", markStale);
  runBtn.addEventListener("click", () => void run());
  recoverBtn.addEventListener("click", () => void scanRecover());
  $("doctor-close-top").addEventListener("click", () => dialog.close());
  bindDialogKey(dialog, "doctor-run");
  return async (opener) => {
    const meta = peekMeta?.() ?? (await needMeta("Preflight options did not load. Press Preflight again."));
    if (!meta) return;
    fillSelect(backendEl, meta.backends.map((b) => [b, b]), pickOption(meta.backends, chosen("launch-backend"), "grok"));
    fillSelect(profileEl, meta.profiles.map((p) => [p, p]), pickOption(meta.profiles, chosen("launch-profile"), "gauntlet"));
    if (allWrap) {
      allWrap.hidden = !meta.doctorAll;
      if (!meta.doctorAll) allEl.checked = false;
    }
    recoverStep.hidden = !meta.recover;
    if (!meta.recover) {
      recoverStatus.textContent = "";
      recoverList.replaceChildren();
    }
    const picked = current();
    prefill(dirEl, picked?.dir ?? "");
    prefill(hostEl, picked ? sshHostOf(picked) : "");
    syncFields();
    showDialogRestoringFocus(dialog, opener);
  };
}

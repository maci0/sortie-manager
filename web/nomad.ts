import { graphemeSegmenter } from "../grapheme.ts";
import { fillSelect, lamp, mountDialog, reading } from "./dialog.ts";
import { byId, el, errMessage, remoteText, showDialogRestoringFocus } from "./dom.ts";
import { REAL_BROWSER_TIMERS, type BrowserTimers } from "./timers.ts";

/** The first 8 graphemes. A cut by UTF-16 units can leave half a surrogate pair, and one by code points can
 * split a flag, a joined emoji or a letter with combining marks. A browser without a segmenter counts code points. */
const head8 = (s: string): string => {
  if (!graphemeSegmenter) return [...s].slice(0, 8).join("");
  let out = "";
  let taken = 0;
  for (const { segment } of graphemeSegmenter.segment(s)) {
    if (taken++ >= 8) break;
    out += segment;
  }
  return out;
};

const markup = `<dialog id="nomad" aria-labelledby="nomad-title">
  <form method="dialog">
    <div class="dialog-head">
      <h2 id="nomad-title">Nomad jobs</h2>
      <button type="button" class="shut" id="nomad-close">Close</button>
    </div>
    <div class="dialog-body">
      <div class="step">
        <label for="nomad-job">Job</label>
        <div class="fields"><select id="nomad-job"></select></div>
      </div>
      <div id="nomad-rows"></div>
      <details id="nomad-logs" hidden>
        <summary>Allocation logs</summary>
        <div class="row">
          <label>Allocation task <select id="nomad-task"></select></label>
          <label>Stream <select id="nomad-stream">
            <option value="stdout">stdout</option>
            <option value="stderr">stderr</option>
          </select></label>
          <button type="button" id="nomad-read-log" disabled>Read log</button>
        </div>
        <pre id="nomad-log-text" aria-live="polite"></pre>
      </details>
    </div>
    <div class="dialog-foot">
      <p class="status-line" role="status" id="nomad-status"></p>
      <button type="button" id="nomad-refresh">Refresh</button>
      <button type="button" class="danger" id="nomad-stop">Stop job</button>
      <button type="button" class="primary" id="nomad-run">Submit job</button>
    </div>
  </form>
</dialog>`;

type Row = { id: string; node: string | null; session: string | null; tasks: string[]; state: string; reason: string; cpu: number | null; rss: number | null };
type Count = { reason: string; count: number | null };
type Scheduling = { reason: string; failures: { group: string; exhausted: number | null; constraints: Count[]; resources: Count[] }[] };
type Answer = { allocations: Row[]; total: number; scheduling: Scheduling | null };

/** Nomad's client states: `pending` waits for a node, `complete` ended well, `lost` is out of reach. */
const lampOfAllocation = (state: string): string => ({ running: "running", pending: "queued", failed: "failed", complete: "idle" })[state] ?? "caution";

function drawn({ allocations, total, scheduling }: Answer): HTMLElement[] {
  const why = scheduling ? scheduling.reason : "Scheduling details unavailable";
  return [
    ...(why ? [el("p", {}, why)] : []),
    ...(scheduling?.failures ?? []).map((f) => el("p", { className: "why" }, el("strong", {}, f.group || "Task group"), [
      "",
      ...(f.exhausted === null ? [] : [`nodes exhausted: ${f.exhausted}`]),
      ...[...f.constraints, ...f.resources].map((c) => `${c.reason}, nodes: ${c.count ?? "n/a"}`),
    ].join(" · "))),
    el("p", { className: "why" }, `Latest ${allocations.length} of ${total} allocations`),
    ...(allocations.length ? [el("ul", { className: "allocations" }, ...allocations.map((a) => {
      const load = [...(a.cpu === null ? [] : [reading(`${a.cpu.toFixed(1)}% CPU`)]), ...(a.rss === null ? [] : [reading(`${(a.rss / 1048576).toFixed(1)} MiB RSS`)])];
      return el("li", {},
        lamp(lampOfAllocation(a.state)),
        el("span", {}, a.state),
        el("span", { className: "where" }, [head8(a.id), a.node ? `Node ${head8(a.node)}` : "Unplaced", a.session ? `Session ${a.session}` : ""].filter(Boolean).join(" · ")),
        el("span", { className: "load" }, ...load.flatMap((part, n) => (n ? [" · ", ...part] : part))),
        ...(a.reason ? [el("span", { className: "cause" }, a.reason)] : []));
    }))] : []),
  ];
}

export function mountNomad(
  jobs: string[],
  api: <T>(path: string, init?: RequestInit) => Promise<T>,
  ask: (title: string, text: string, okLabel: string, danger?: boolean) => Promise<boolean>,
  // One key for each submit or stop, kept over retries (`submitKey` in `app.ts`): pressing the button again after a
  // lost answer gets the first outcome from the server instead of doing it twice. Cleared only on success.
  submitKey: (scope: string, payload: string) => string,
  clearSubmitKey: (scope: string) => void,
  // For the poll: the real timers, or simulated ones in a seeded test (`timers.ts`).
  timers: BrowserTimers = REAL_BROWSER_TIMERS,
): (opener?: HTMLElement | null) => void {
  const $ = byId;
  const dialog = mountDialog("nomad", markup);
  const select = $<HTMLSelectElement>("nomad-job");
  const rows = remoteText($("nomad-rows"), "Nomad jobs");
  const status = $("nomad-status");
  const logs = $("nomad-logs");
  const logText = remoteText($<HTMLPreElement>("nomad-log-text"), "Allocation log");
  const task = $<HTMLSelectElement>("nomad-task");
  const stream = $<HTMLSelectElement>("nomad-stream");
  const readLog = $<HTMLButtonElement>("nomad-read-log");
  const runBtn = $<HTMLButtonElement>("nomad-run");
  const stopBtn = $<HTMLButtonElement>("nomad-stop");
  const refreshBtn = $<HTMLButtonElement>("nomad-refresh");
  fillSelect(select, jobs.map(j => [j, j]));
  let busy = false;
  // One background poll at a time. A load the user starts supersedes it by number.
  let pollFlight = false;
  let latest = 0;
  // The outcome of the last submit or stop. The status line keeps it through reloads and polls: with only "Could not
  // load Nomad jobs" there after a failed reload, the submit itself would seem to have failed.
  let notice = "";
  let noticeBad = false;
  // The newest snapshot, held back while the task select has the focus (`update`).
  let pending: Answer | null = null;
  /** The snapshot on screen, as text. */
  let shown = "";
  function show(answer: Answer) {
    const next = JSON.stringify(answer);
    if (next === shown) return;
    shown = next;
    rows.replaceChildren(...drawn(answer));
  }
  let logRequest = 0;
  // A log read failure stays in the status line until the next read, choice or load.
  let logFailed = false;
  // The status line shows a list load failure: later failed polls stay silent.
  let loadFailed = false;
  function clearFailure() {
    logFailed = loadFailed = false;
    status.classList.toggle("bad", noticeBad);
  }
  function clearLog() {
    logText.textContent = "";
    if (!logFailed) return;
    clearFailure();
    status.textContent = notice;
  }
  /** Drops the log on screen and any read in flight, whose answer no longer counts. */
  function dropLog() {
    logRequest++;
    clearLog();
    idleReadLog();
  }
  function resetLog() {
    pending = null;
    task.replaceChildren();
    dropLog();
  }
  // While a log is read, the button says so and cannot be pressed again.
  const readLogIdle = readLog.textContent;
  const idleReadLog = () => {
    readLog.disabled = !task.value;
    readLog.textContent = readLogIdle;
    readLog.removeAttribute("aria-busy");
  };
  readLog.onclick = async () => {
    const request = ++logRequest;
    const [allocation, name] = task.value.split("/");
    if (!allocation || !name) return;
    readLog.disabled = true;
    readLog.setAttribute("aria-busy", "true");
    readLog.textContent = "Reading…";
    clearLog();
    logText.textContent = "Reading allocation log…";
    const query = new URLSearchParams({ job: select.value, allocation, task: name, stream: stream.value });
    try {
      const r = await api<{ text: string; truncated: boolean }>(`nomad?${query}`);
      if (request === logRequest && dialog.open) {
        logText.textContent = (r.truncated ? "[Earlier output left out]\n" : "") + (r.text || (r.truncated ? "" : "No log output."));
        logText.scrollTop = logText.scrollHeight;
      }
    } catch (e) {
      if (request === logRequest && dialog.open) {
        logText.textContent = "";
        logFailed = true;
        loadFailed = false; // this line replaces a list failure: the next one says so again
        status.classList.add("bad");
        status.textContent = `Could not read this allocation log: ${errMessage(e)}. Press Read log to try again, or pick another allocation.`;
      }
    } finally {
      // A read that was overtaken leaves the button to the newer one, or to `dropLog`.
      if (request === logRequest) idleReadLog();
    }
  };
  task.onchange = stream.onchange = dropLog;
  function showTasks({ allocations }: Answer) {
    const choices = allocations.flatMap((a) => a.tasks.map((t) => [`${a.id}/${t}`, `${head8(a.id)} · ${t}`] as [string, string]));
    const previous = task.value;
    fillSelect(task, choices, previous);
    if (previous && previous !== task.value) dropLog();
    logs.hidden = !choices.length;
    // A read in flight keeps its button until it settles.
    if (!readLog.hasAttribute("aria-busy")) readLog.disabled = logs.hidden;
  }
  async function update(action?: "run" | "stop", polling = false) {
    if (busy || !dialog.open || (polling && pollFlight)) return;
    const mine = ++latest;
    const focused = document.activeElement;
    // A load or an action disables all of them: a second submit would stack its question on the first. A poll does
    // not, since disabling a button drops the keyboard focus it holds (WCAG 2.4.3).
    if (polling) pollFlight = true;
    else busy = select.disabled = runBtn.disabled = stopBtn.disabled = refreshBtn.disabled = true;
    // The pressed button says what it is doing. A poll changes no label, as it writes no status.
    const busyBtn = action === "run" ? runBtn : action === "stop" ? stopBtn : polling ? undefined : refreshBtn;
    const busyLabel = busyBtn?.textContent;
    if (busyBtn) {
      busyBtn.setAttribute("aria-busy", "true");
      busyBtn.textContent = action === "run" ? "Submitting…" : action === "stop" ? "Stopping…" : "Reading…";
    }
    // Only a load that the user started announces its progress. A poll that did so every 5 s would talk over the
    // allocations that a screen reader is reading (WCAG 4.1.3).
    if (!polling) clearFailure();
    if (!action && !polling) status.textContent = notice || "Reading Nomad jobs…";
    const job = select.value;
    let landed = !action;
    try {
      if (action) {
        status.textContent = action === "run" ? `Submitting ${job} to Nomad…` : `Stopping ${job} in Nomad…`;
        if (!(await ask(action === "run" ? "Submit job?" : "Stop job?", job, action === "run" ? "Submit or update" : "Stop", true))) { noticeBad = false; clearFailure(); notice = action === "run" ? `Submit cancelled. Nothing sent. Press Submit job to submit ${job}.` : `Stop cancelled. Nothing sent. Press Stop job to stop ${job}.`; status.textContent = notice; return; }
        const payload = JSON.stringify({ job, action });
        // The key outlives any failure: after a lost answer, a retry gets the outcome that the server recorded and
        // registers nothing twice. The server forgets a null outcome, so that a retry runs again.
        const r = await api<{ evaluation: string | null }>("nomad", { method: "POST", headers: { "idempotency-key": submitKey(`nomad:${job}`, payload) }, body: payload });
        const evaluation = r.evaluation ? `, evaluation ${r.evaluation}` : "";
        notice = action === "run" ? `Submitted ${job} to Nomad${evaluation}.` : `Stopped ${job} in Nomad${evaluation}.`;
        landed = true;
        noticeBad = false;
        clearFailure();
        status.textContent = notice;
        clearSubmitKey(`nomad:${job}`);
      }
      const r = await api<Answer>(`nomad?job=${encodeURIComponent(job)}`);
      if (!dialog.open || mine !== latest) return;
      pollFailures = 0;
      // A successful poll also clears an earlier load failure.
      if (!logFailed && ((!action && !polling) || loadFailed)) {
        clearFailure();
        status.textContent = notice;
      }
      // Rows and options written again at every poll would move a screen reader's cursor and take the focus out of
      // the task select (WCAG 4.1.3, 2.4.3). So only a changed snapshot is written, and none while the select has
      // the focus.
      const taskFocused = dialog.contains(task) && task.contains(document.activeElement);
      if (taskFocused) {
        // Held back until the focus leaves the select. Rows that a failed load emptied come back at once.
        if (!shown) show(r);
        pending = r;
      } else {
        show(r);
        showTasks(r);
      }
    } catch (e) {
      if (mine !== latest) return;
      if (!landed) {
        // The action itself failed: the list on screen still stands.
        notice = `Could not ${action === "run" ? `submit ${job} to` : `stop ${job} in`} Nomad: ${errMessage(e)}. Press ${action === "run" ? "Submit" : "Stop"} job to try again.`;
        noticeBad = true;
        clearFailure();
        status.textContent = notice;
        return;
      }
      if (polling) pollFailures++;
      // Failing polls are announced once, a failed load that the user started every time. A submit or stop that went
      // through keeps its outcome beside the failure, or the job would seem never to have been sent.
      if (dialog.open && (!polling || !loadFailed)) {
        logFailed = false;
        loadFailed = true;
        status.classList.add("bad");
        status.textContent = notice ? `${notice} The allocation list could not be reloaded: ${errMessage(e)}. Press Refresh to try again.` : `Could not load Nomad jobs: ${errMessage(e)}. Press Refresh to try again.`;
      }
      rows.replaceChildren();
      shown = "";
      if (polling) {
        // One failed poll says nothing about the log being read, its task or its focus.
        pending = null;
        return;
      }
      resetLog();
      logs.hidden = true;
    } finally {
      if (polling) pollFlight = false;
      else {
        busy = select.disabled = runBtn.disabled = stopBtn.disabled = refreshBtn.disabled = false;
        if (document.activeElement === document.body && focused instanceof HTMLElement && dialog.contains(focused)) focused.focus({ preventScroll: true });
      }
      if (busyBtn && busyLabel !== undefined) { busyBtn.textContent = busyLabel; busyBtn.removeAttribute("aria-busy"); }
      if (dialog.open && !document.hidden && mine === latest) armPoll(pollFailures ? Math.min(60_000, 5000 * 2 ** (pollFailures - 1)) : 5000);
    }
  }
  // Armed by `open`, disarmed at every close. The close listener must not be a `once` one: it would miss the second
  // close, and each reopening would leave a 5 s poll behind for good.
  let pollTimer: ReturnType<BrowserTimers["setTimeout"]> | undefined;
  let pollFailures = 0;
  const disarmPoll = () => {
    if (pollTimer !== undefined) timers.clearTimeout(pollTimer);
    pollTimer = undefined;
  };
  const armPoll = (delayMs: number) => {
    disarmPoll();
    if (!dialog.open || document.hidden) return;
    pollTimer = timers.setTimeout(() => {
      pollTimer = undefined;
      if (dialog.open && !document.hidden) poll();
    }, delayMs);
  };
  const stopPolling = () => {
    disarmPoll();
    pollFailures = 0;
    document.removeEventListener("visibilitychange", onVisible);
    resetLog();
    logs.hidden = true;
    notice = ""; // the next opening starts clean
    noticeBad = false;
  };
  const poll = () => void update(undefined, true);
  const onVisible = () => {
    if (document.hidden) disarmPoll();
    else if (dialog.open) { pollFailures = 0; poll(); }
  };
  dialog.addEventListener("close", stopPolling);
  const open = (opener?: HTMLElement | null) => {
    showDialogRestoringFocus(dialog, opener);
    pollFailures = 0;
    void update();
    document.addEventListener("visibilitychange", onVisible);
  };
  // Shows the snapshot that was held back while the select had the focus.
  task.addEventListener("focusout", () => {
    const late = pending;
    pending = null;
    if (!late || !dialog.open) return;
    show(late);
    showTasks(late);
  });
  select.onchange = () => { notice = ""; noticeBad = false; status.classList.remove("bad"); status.textContent = ""; resetLog(); logs.hidden = true; void update(); };
  $("nomad-run").onclick = () => void update("run");
  $("nomad-stop").onclick = () => void update("stop");
  $("nomad-refresh").onclick = () => void update();
  $("nomad-close").onclick = () => dialog.close();
  return open;
}

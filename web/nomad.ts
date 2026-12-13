import { graphemeSegmenter } from "../grapheme.ts";
import { byId, remoteText, showDialogRestoringFocus } from "./dom.ts";
import { everyMs, REAL_BROWSER_TIMERS, type BrowserTimers } from "./timers.ts";

/** First 8 graphemes: `slice(0, 8)` counts UTF-16 units and can cut an astral
 * character in half, leaving a lone surrogate in the display; counting code
 * points still splits a flag pair, a ZWJ emoji sequence, or a base letter from
 * its combining marks, showing half a character. No segmenter (older runtime)
 * falls back to code points, which at least never lone-surrogates. */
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
    <h2 id="nomad-title">Nomad jobs</h2>
    <label>Job <select id="nomad-job"></select></label>
    <button type="button" id="nomad-run">Submit job</button>
    <button type="button" id="nomad-stop">Stop job</button>
    <button type="button" id="nomad-refresh">Refresh</button>
    <button type="button" id="nomad-close">Close</button>
    <p role="status" id="nomad-status"></p>
    <pre id="nomad-rows" lang="und" dir="auto" tabindex="0" role="region" aria-label="Nomad jobs"></pre>
    <details id="nomad-logs" hidden>
      <summary>Allocation logs</summary>
      <label>Allocation task <select id="nomad-task"></select></label>
      <label>Stream <select id="nomad-stream">
        <option value="stdout">stdout</option>
        <option value="stderr">stderr</option>
      </select></label>
      <button type="button" id="nomad-read-log" disabled>Read log</button>
      <pre id="nomad-log-text" lang="und" dir="auto" tabindex="0" role="region" aria-label="Allocation log" aria-live="polite"></pre>
    </details>
  </form>
</dialog>`;

export function mountNomad(
  jobs: string[],
  api: <T>(path: string, init?: RequestInit) => Promise<T>,
  ask: (title: string, text: string, okLabel: string, danger?: boolean) => Promise<boolean>,
  fillSelect: (select: HTMLSelectElement, options: [string, string][], chosen?: string) => void,
  errMessage: (e: unknown) => string,
  // One key per logical submit, held across retries (see `submitKey` in app.ts): a lost
  // response retried by pressing Submit/Stop again replays server-side instead of
  // registering or stopping the job twice. Cleared only on completion.
  submitKey: (scope: string, payload: string) => string,
  clearSubmitKey: (scope: string) => void,
  // Poll timer queue; production real timers, a seeded harness its simulated queue (see `web/timers.ts`).
  timers: BrowserTimers = REAL_BROWSER_TIMERS,
): (opener?: HTMLElement | null) => void {
  document.body.insertAdjacentHTML("beforeend", markup);
  const $ = byId;
  const dialog = $<HTMLDialogElement>("nomad");
  const select = $<HTMLSelectElement>("nomad-job");
  const rows = remoteText($<HTMLPreElement>("nomad-rows"), "Nomad jobs");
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
  let polling = false;
  // The last submit/stop outcome: without this remembered line "Accepted" was
  // clobbered by the next manual Refresh's "Reading Nomad jobs…" and, after a
  // failed follow-up load, by "Could not load Nomad jobs" — reading as if the
  // submit itself had failed. Polls and the action's own reload keep it visible.
  let notice = "";
  // Latest snapshot deferred while the task select holds focus (see update()).
  let pendingText = "";
  let pendingChoices: [string, string][] | null = null;
  let logRequest = 0;
  function resetLog() {
    logRequest++;
    readLog.disabled = true;
    task.replaceChildren();
    logText.textContent = "";
  }
  // In-flight label like Submit/Stop above: this read changed only the log pane,
  // so a slow fetch left the pressed button reading "Read log" (clickable again,
  // double-reading) while nothing on it named the wait.
  const readLogIdle = readLog.textContent;
  let logFlight = 0;
  const idleReadLog = () => {
    readLog.disabled = !task.value;
    readLog.textContent = readLogIdle;
    readLog.removeAttribute("aria-busy");
  };
  readLog.onclick = async () => {
    const request = ++logRequest;
    const mine = ++logFlight;
    const [allocation, name] = task.value.split("/");
    if (!allocation || !name) return;
    readLog.disabled = true;
    readLog.setAttribute("aria-busy", "true");
    readLog.textContent = "Reading…";
    logText.textContent = "Reading allocation log…";
    const query = new URLSearchParams({ job: select.value, allocation, task: name, stream: stream.value });
    try {
      const r = await api<{ text: string; truncated: boolean }>(`nomad?${query}`);
      if (request === logRequest && dialog.open) logText.textContent =
        (r.text || "No complete log output available.") + (r.truncated ? "\n[Output truncated]" : "");
    } catch (e) {
      if (request === logRequest && dialog.open) logText.textContent = `Could not read this allocation log — ${errMessage(e)}. Try again, or pick another allocation.`;
    } finally {
      // A superseded read leaves its button to the newer read (or the change
      // handler's idle reset below): restoring here would re-enable mid-flight.
      if (mine === logFlight) idleReadLog();
    }
  };
  task.onchange = stream.onchange = () => { logRequest++; logFlight++; logText.textContent = ""; idleReadLog(); };
  async function update(action?: "run" | "stop") {
    if (busy || !dialog.open) return;
    // Busy disables the other actions too: a queued refresh/submit during a slow round-trip
    // read as silence, and a second submit stacked a second confirm over the first.
    busy = select.disabled = runBtn.disabled = stopBtn.disabled = refreshBtn.disabled = true;
    // In-flight label on the pressed button like Doctor/Resources: disabling
    // alone left a slow submit/refresh reading as silence on the button. Polls
    // (no action, `polling`) keep silent labels to match their silent status.
    const busyBtn = action === "run" ? runBtn : action === "stop" ? stopBtn : polling ? undefined : refreshBtn;
    const busyLabel = busyBtn?.textContent;
    if (busyBtn) {
      busyBtn.setAttribute("aria-busy", "true");
      busyBtn.textContent = action === "run" ? "Submitting…" : action === "stop" ? "Stopping…" : "Reading…";
    }
    // Only a user-initiated load announces progress: this also runs on the 5s poll, and
    // writing "Reading Nomad jobs…"/"" into the role=status region twice per poll would flood a
    // screen reader reading allocations (WCAG 4.1.3). Polls stay silent; real changes
    // are written below only when the snapshot actually differs.
    if (!action && !polling) status.textContent = notice || "Reading Nomad jobs…";
    const job = select.value;
    try {
      if (action) {
        status.textContent = action === "run" ? `Submitting ${job} to Nomad…` : `Stopping ${job} in Nomad…`;
        if (!(await ask(action === "run" ? "Submit job?" : "Stop job?", job, action === "run" ? "Submit or update" : "Stop", true))) { notice = action === "run" ? `Submit cancelled — nothing sent. Press Submit job to submit ${job}.` : `Stop cancelled — the job keeps running. Press Stop job to stop ${job}.`; status.textContent = notice; return; }
        const payload = JSON.stringify({ job, action });
        // Held across any failure (cleared only below, on success): a lost
        // response retries under this key and replays server-side instead of
        // registering twice; a null outcome is forgotten server-side, so the
        // retry re-runs there.
        const r = await api<{ evaluation: string | null }>("nomad", { method: "POST", headers: { "idempotency-key": submitKey(`nomad:${job}:${action}`, payload) }, body: payload });
        notice = action === "run" ? `Submitted ${job} to Nomad${r.evaluation ? ` (evaluation ${r.evaluation})` : ""}. Press Refresh to see its allocations.` : `Stopped ${job} in Nomad${r.evaluation ? ` (evaluation ${r.evaluation})` : ""}. Press Refresh to see its allocations.`;
        status.textContent = notice;
        clearSubmitKey(`nomad:${job}:${action}`);
      }
      type Row = { id: string; node: string | null; session: string | null; tasks: string[]; state: string; reason: string; cpu: number | null; rss: number | null };
      type Count = { reason: string; count: number | null };
      type Scheduling = { reason: string; failures: { group: string; exhausted: number | null; constraints: Count[]; resources: Count[] }[] };
      const r = await api<{ allocations: Row[]; total: number; scheduling: Scheduling | null }>(`nomad?job=${encodeURIComponent(job)}`);
      if (!dialog.open) return;
      if (!action && !polling) status.textContent = notice;
      const text = [
        r.scheduling?.reason || (r.scheduling ? "" : "Scheduling details unavailable"),
        ...(r.scheduling?.failures ?? []).map(f => [
          f.group || "Task group",
          ...(f.exhausted === null ? [] : [`${f.exhausted} nodes exhausted`]),
          ...[...f.constraints, ...f.resources].map(c => `${c.reason} (${c.count ?? "—"})`),
        ].join(" · ")),
        `Latest ${r.allocations.length} of ${r.total} allocations`,
        ...r.allocations.map(a => [
          head8(a.id), a.node ? `Node ${head8(a.node)}` : "Unplaced", a.session ? `Session ${a.session}` : "",
          a.state, a.cpu === null ? "" : `${a.cpu.toFixed(1)}% CPU`,
          a.rss === null ? "" : `${(a.rss / 1048576).toFixed(1)} MiB RSS`, a.reason,
        ].filter(Boolean).join(" · ")),
      ].filter(Boolean).join("\n");
      // Rewriting identical rows/select options on every poll moves a screen reader's
      // virtual cursor and destroys focus in the task select (WCAG 4.1.3, 2.4.3); a
      // poll writes only when the snapshot changed, and never while the task select
      // (or the log it would reset) holds focus.
      const taskFocused = dialog.contains(task) && task.contains(document.activeElement);
      if (taskFocused) {
        // Defer: remember the fresh snapshot and apply it when focus leaves the select.
        pendingText = text;
        pendingChoices = r.allocations.flatMap(a => a.tasks.map(t => [`${a.id}/${t}`, `${head8(a.id)} · ${t}`] as [string, string]));
      } else {
        if (rows.textContent !== text) rows.textContent = text;
        const choices: [string, string][] = r.allocations.flatMap(a => a.tasks.map(t => [`${a.id}/${t}`, `${head8(a.id)} · ${t}`]));
        const previous = task.value;
        fillSelect(task, choices, previous);
        if (previous && previous !== task.value) { logRequest++; logText.textContent = ""; }
        readLog.disabled = logs.hidden = !choices.length;
      }
    } catch (e) {
      // A polling failure announces once, not every 5s; a user-initiated failure always names the retry.
      // A submit/stop that already landed keeps its outcome beside the load failure:
      // naming only the load read as if the job had never been sent.
      if (dialog.open && (!polling || status.textContent === "")) status.textContent = notice ? `${notice} The allocation list could not be reloaded — ${errMessage(e)}. Press Refresh to try again.` : `Could not load Nomad jobs — ${errMessage(e)}. Press Refresh to try again.`;
      rows.textContent = "";
      resetLog();
      logs.hidden = true;
    } finally {
      busy = select.disabled = runBtn.disabled = stopBtn.disabled = refreshBtn.disabled = false;
      polling = false;
      if (busyBtn && busyLabel !== undefined) { busyBtn.textContent = busyLabel; busyBtn.removeAttribute("aria-busy"); }
    }
  }
  // Poll state lives at mount scope, armed in open() and disarmed on close: a
  // `{once:true}` close listener consumed itself on the first close, so every
  // reopen armed a fresh interval and visibility listener the consumed handler
  // could never clear — a permanent 5 s tick (skipped while hidden) per reopen.
  let stopPoll: (() => void) | undefined;
  const stopPolling = () => {
    stopPoll?.();
    stopPoll = undefined;
    document.removeEventListener("visibilitychange", onVisible);
    resetLog();
    logs.hidden = true;
    pendingText = "";
    pendingChoices = null;
  };
  const poll = () => { polling = true; void update(); };
  const onVisible = () => { if (!document.hidden && dialog.open) poll(); };
  dialog.addEventListener("close", stopPolling);
  const open = (opener?: HTMLElement | null) => {
    showDialogRestoringFocus(dialog, opener);
    void update();
    // A hidden tab's dialog cannot be read: the tick skips the fetch (update() already
    // refuses a closed dialog), and returning visible refreshes at once.
    if (stopPoll === undefined) stopPoll = everyMs(timers, () => { if (!document.hidden) poll(); }, 5000);
    document.addEventListener("visibilitychange", onVisible);
  };
  // Apply a snapshot deferred while the task select held focus, so the rows never
  // lag a whole dialog session behind what the server last reported.
  task.addEventListener("focusout", () => {
    if (!dialog.open) { pendingText = ""; pendingChoices = null; return; }
    if (pendingText && rows.textContent !== pendingText) rows.textContent = pendingText;
    pendingText = "";
    if (pendingChoices) {
      const choices = pendingChoices;
      pendingChoices = null;
      const previous = task.value;
      fillSelect(task, choices, previous);
      if (previous && previous !== task.value) { logRequest++; logText.textContent = ""; }
      readLog.disabled = logs.hidden = !choices.length;
    }
  });
  select.onchange = () => { notice = ""; status.textContent = ""; resetLog(); logs.hidden = true; void update(); };
  $("nomad-run").onclick = () => void update("run");
  $("nomad-stop").onclick = () => void update("stop");
  $("nomad-refresh").onclick = () => void update();
  // Close by id, like the other dialogs: the unnamed default button read as a
  // second, ambiguous way out of the form Submit/Stop already drive.
  $("nomad-close").onclick = () => dialog.close();
  return open;
}

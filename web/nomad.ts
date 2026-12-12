const markup = `<dialog id="nomad" aria-labelledby="nomad-title">
  <form method="dialog">
    <h2 id="nomad-title">Nomad jobs</h2>
    <label>Job <select id="nomad-job"></select></label>
    <button type="button" id="nomad-run">Submit</button>
    <button type="button" id="nomad-stop">Stop job</button>
    <button type="button" id="nomad-refresh">Refresh</button>
    <button>Close</button>
    <p role="status" id="nomad-status"></p>
    <pre id="nomad-rows"></pre>
    <details id="nomad-logs" hidden>
      <summary>Allocation logs</summary>
      <label>Allocation task <select id="nomad-task"></select></label>
      <label>Stream <select id="nomad-stream">
        <option value="stdout">stdout</option>
        <option value="stderr">stderr</option>
      </select></label>
      <button type="button" id="nomad-read-log" disabled>Read log</button>
      <pre id="nomad-log-text" aria-live="polite"></pre>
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
): () => void {
  document.body.insertAdjacentHTML("beforeend", markup);
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const dialog = $<HTMLDialogElement>("nomad");
  const select = $<HTMLSelectElement>("nomad-job");
  const rows = $("nomad-rows");
  const status = $("nomad-status");
  const logs = $("nomad-logs");
  const logText = $("nomad-log-text");
  const task = $<HTMLSelectElement>("nomad-task");
  const stream = $<HTMLSelectElement>("nomad-stream");
  const readLog = $<HTMLButtonElement>("nomad-read-log");
  const runBtn = $<HTMLButtonElement>("nomad-run");
  const stopBtn = $<HTMLButtonElement>("nomad-stop");
  const refreshBtn = $<HTMLButtonElement>("nomad-refresh");
  fillSelect(select, jobs.map(j => [j, j]));
  let busy = false;
  let logRequest = 0;
  // Held across a failed/timed-out submit so the retry reuses one key (server replays
  // the first evaluation); cleared on success or when job/action changes.
  const nomadSubmit = { key: "", payload: "" };
  function resetLog() {
    logRequest++;
    readLog.disabled = true;
    task.replaceChildren();
    logText.textContent = "";
  }
  readLog.onclick = async () => {
    const request = ++logRequest;
    const [allocation, name] = task.value.split("/");
    if (!allocation || !name) return;
    logText.textContent = "Loading…";
    const query = new URLSearchParams({ job: select.value, allocation, task: name, stream: stream.value });
    try {
      const r = await api<{ text: string; truncated: boolean }>(`nomad?${query}`);
      if (request === logRequest && dialog.open) logText.textContent =
        (r.text || "No complete log output available.") + (r.truncated ? "\n[Output truncated]" : "");
    } catch (e) {
      if (request === logRequest && dialog.open) logText.textContent = `Could not read this allocation log — ${errMessage(e)}. Try again, or pick another allocation.`;
    }
  };
  task.onchange = stream.onchange = () => { logRequest++; logText.textContent = ""; };
  async function update(action?: "run" | "stop") {
    if (busy || !dialog.open) return;
    // Busy disables the other actions too: a queued refresh/submit during a slow round-trip
    // read as silence, and a second submit stacked a second confirm over the first.
    busy = select.disabled = runBtn.disabled = stopBtn.disabled = refreshBtn.disabled = true;
    if (!action) status.textContent = "Loading Nomad jobs…";
    const job = select.value;
    try {
      if (action) {
        if (!(await ask(action === "run" ? "Submit job?" : "Stop job?", job, action === "run" ? "Submit or update" : "Stop", true))) return;
        const payload = JSON.stringify({ job, action });
        if (!nomadSubmit.key || nomadSubmit.payload !== payload) {
          nomadSubmit.key = crypto.randomUUID();
          nomadSubmit.payload = payload;
        }
        nomadSubmit.key = submitKey(`nomad:${job}:${action}`, payload);
        const r = await api<{ evaluation: string | null }>("nomad", { method: "POST", headers: { "idempotency-key": nomadSubmit.key }, body: payload });
        nomadSubmit.key = "";
        nomadSubmit.payload = "";
        status.textContent = `Accepted · ${r.evaluation ?? job}`;
        clearSubmitKey(`nomad:${job}:${action}`);
      }
      type Row = { id: string; node: string | null; session: string | null; tasks: string[]; state: string; reason: string; cpu: number | null; rss: number | null };
      type Count = { reason: string; count: number | null };
      type Scheduling = { reason: string; failures: { group: string; exhausted: number | null; constraints: Count[]; resources: Count[] }[] };
      const r = await api<{ allocations: Row[]; total: number; scheduling: Scheduling | null }>(`nomad?job=${encodeURIComponent(job)}`);
      if (!dialog.open) return;
      if (!action) status.textContent = "";
      rows.textContent = [
        r.scheduling?.reason || (r.scheduling ? "" : "Scheduling details unavailable"),
        ...(r.scheduling?.failures ?? []).map(f => [
          f.group || "Task group",
          ...(f.exhausted === null ? [] : [`${f.exhausted} nodes exhausted`]),
          ...[...f.constraints, ...f.resources].map(c => `${c.reason} (${c.count ?? "—"})`),
        ].join(" · ")),
        `Latest ${r.allocations.length} of ${r.total} allocations`,
        ...r.allocations.map(a => [
          a.id.slice(0, 8), a.node ? `Node ${a.node.slice(0, 8)}` : "Unplaced", a.session ? `Session ${a.session}` : "",
          a.state, a.cpu === null ? "" : `${a.cpu.toFixed(1)}% CPU`,
          a.rss === null ? "" : `${(a.rss / 1048576).toFixed(1)} MiB RSS`, a.reason,
        ].filter(Boolean).join(" · ")),
      ].filter(Boolean).join("\n");
      const choices: [string, string][] = r.allocations.flatMap(a => a.tasks.map(t => [`${a.id}/${t}`, `${a.id.slice(0, 8)} · ${t}`]));
      const previous = task.value;
      fillSelect(task, choices, previous);
      if (previous && previous !== task.value) { logRequest++; logText.textContent = ""; }
      readLog.disabled = logs.hidden = !choices.length;
    } catch (e) {
      if (dialog.open) status.textContent = `Could not load Nomad jobs — ${errMessage(e)}. Press Refresh to try again.`;
      rows.textContent = "";
      resetLog();
      logs.hidden = true;
    } finally { busy = select.disabled = runBtn.disabled = stopBtn.disabled = refreshBtn.disabled = false; }
  }
  const open = () => {
    dialog.showModal();
    void update();
    const timer = setInterval(() => void update(), 5000);
    dialog.addEventListener("close", () => { clearInterval(timer); resetLog(); logs.hidden = true; }, { once: true });
  };
  select.onchange = () => { status.textContent = ""; resetLog(); logs.hidden = true; void update(); };
  $("nomad-run").onclick = () => void update("run");
  $("nomad-stop").onclick = () => void update("stop");
  $("nomad-refresh").onclick = () => void update();
  return open;
}

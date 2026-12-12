import { defined } from "../defined.ts";
import { showDialogRestoringFocus } from "./dom.ts";
const markup = `<dialog id="provisioning" aria-labelledby="provisioning-title">
  <div class="map-head">
    <h2 id="provisioning-title">Provisioning queue</h2>
    <form method="dialog"><button>Close</button></form>
  </div>
  <p class="hint">Cancellation removes queued copies. Any copy already running can still provision a machine.</p>
  <p class="status-line" role="status"></p>
  <ol class="checks-list"></ol>
</dialog>`;

type Copy = { state: "queued" | "running" | "started" | "failed" | "cancelled"; message?: string; session?: string };
type Job = { id: string; copies: Copy[] };
type API = <T>(path: string, init?: RequestInit) => Promise<T>;

export function provisioningPanel(api: API, changed: () => void): (opener?: HTMLElement | null) => void {
  document.body.insertAdjacentHTML("beforeend", markup);
  const dialog = defined(document.querySelector<HTMLDialogElement>("#provisioning"));
  const list = defined(dialog.querySelector("ol"));
  const status = defined(dialog.querySelector<HTMLElement>("[role=status]"));
  let timer: ReturnType<typeof setInterval> | undefined;
  let pending = false;
  let rendered = "";
  let started: number | null = null;
  const errText = (e: unknown) => e instanceof Error && e.message ? e.message : String(e);

  async function refresh() {
    // Background ticks while the tab is hidden fetch nothing; the visibility
    // listener below refreshes at once on return. The open handler's own
    // refresh is unaffected (the dialog is open and the tab visible then).
    if (document.hidden) return;
    if (pending) return;
    pending = true;
    if (!rendered) status.textContent = "Reading provisioning jobs…";
    try {
      const { jobs } = await api<{ jobs: Job[] }>("provisioning");
      if (!dialog.open) return;
      const count = jobs.reduce((total, job) => total + job.copies.filter((c) => c.state === "started").length, 0);
      if (count !== started) {
        started = count;
        changed();
      }
      const snapshot = JSON.stringify(jobs);
      status.textContent = jobs.length ? "" : "No provisioning jobs. Launch machines to fill the queue.";
      if (snapshot === rendered) return;
      rendered = snapshot;
      const focused = (document.activeElement as HTMLElement | null)?.dataset.cancel;
      list.replaceChildren(...jobs.map((job) => {
        const li = document.createElement("li");
        li.className = "card";
        li.style.display = "block";
        const counts = (state: Copy["state"]) => job.copies.filter((copy) => copy.state === state).length;
        const queued = counts("queued");
        const running = counts("running");
        const progress = document.createElement("progress");
        progress.style.width = "100%";
        progress.style.accentColor = "var(--cyan)";
        progress.max = job.copies.length;
        progress.value = progress.max - queued - running;
        progress.setAttribute("aria-label", "Provisioning copies finished");
        const description = document.createElement("p");
        description.textContent = `${queued} queued, ${running} running, ${counts("started")} started, ${counts("failed")} failed, ${counts("cancelled")} cancelled`;
        li.append(progress, description);
        const outcomes = job.copies.flatMap((copy, index) => copy.message || copy.session ? [`Copy ${index + 1}: ${copy.message ?? copy.session}`] : []);
        if (outcomes.length) {
          const details = document.createElement("ul");
          for (const outcome of outcomes) {
            const row = document.createElement("li");
            row.textContent = outcome;
            details.append(row);
          }
          li.append(details);
        }
        if (queued) {
          const cancel = document.createElement("button");
          cancel.type = "button";
          cancel.dataset.cancel = job.id;
          cancel.textContent = "Cancel queued copies";
          li.append(cancel);
        }
        return li;
      }));
      if (focused) (list.querySelector<HTMLButtonElement>(`[data-cancel="${CSS.escape(focused)}"]`) ?? dialog.querySelector("form button"))?.focus();
    } catch (error) {
      if (dialog.open) status.textContent = `Could not load provisioning jobs — ${errText(error)}. Reopen this dialog to try again.`;
    } finally {
      pending = false;
    }
  }

  list.addEventListener("click", async (event) => {
    const button = event.target;
    if (!(button instanceof HTMLButtonElement) || !button.dataset.cancel) return;
    button.disabled = true;
    try {
      await api(`provisioning/${encodeURIComponent(button.dataset.cancel)}`, { method: "DELETE" });
      await refresh();
    } catch (error) {
      status.textContent = `Could not cancel queued copies — ${errText(error)}. Press Cancel queued copies to try again.`;
      button.disabled = false;
    }
  });
  dialog.addEventListener("close", () => {
    clearInterval(timer);
    timer = undefined;
    document.removeEventListener("visibilitychange", onVisible);
  });
  const onVisible = () => { if (!document.hidden && dialog.open) void refresh(); };
  document.addEventListener("visibilitychange", onVisible);
  return (opener?: HTMLElement | null) => {
    showDialogRestoringFocus(dialog, opener);
    if (timer === undefined) timer = setInterval(() => void refresh(), 1_000);
    void refresh();
  };
}

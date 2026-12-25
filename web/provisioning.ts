import { defined } from "../defined.ts";
import panels from "./panels.css" with { type: "text" };
import { adoptStyles, dropPeriod, showDialogRestoringFocus } from "./dom.ts";
import { everyMs, REAL_BROWSER_TIMERS, type BrowserTimers } from "./timers.ts";
adoptStyles(panels);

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

export function provisioningPanel(api: API, changed: () => void, timers: BrowserTimers = REAL_BROWSER_TIMERS): (opener?: HTMLElement | null) => void {
  document.body.insertAdjacentHTML("beforeend", markup);
  const dialog = defined(document.querySelector<HTMLDialogElement>("#provisioning"));
  const list = defined(dialog.querySelector("ol"));
  const status = defined(dialog.querySelector<HTMLElement>("[role=status]"));
  let stopPoll: (() => void) | undefined;
  let pending = false;
  let rendered = "";
  let started: number | null = null;
  // The last cancel outcome: the 1 s poll rewrites `status` on every tick, so without
  // this remembered line a successful cancel read as silence (and a failure vanished
  // at the next tick before the user could read the retry).
  let notice = "";
  let noticeBad = false;
  // The retry that replaces this line's old "Reopen this dialog": the 1 s poll stopped
  // by the dialog's close handler, so reopening alone never re-read the queue — the
  // button does, in place, like Artifacts' Retry listing.
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "mini";
  retry.textContent = "Retry loading jobs";
  retry.hidden = true;
  retry.addEventListener("click", () => void refresh());
  status.after(retry);
  const errText = (e: unknown) => dropPeriod(e instanceof Error && e.message ? e.message : String(e));

  // Rewriting the same text every second makes a screen reader repeat the live region.
  function say(text: string, bad: boolean) {
    status.classList.toggle("bad", bad);
    if (status.textContent !== text) status.textContent = text;
  }
  /** Focus fell to the page behind: a control that held it was disabled, hidden or replaced. */
  const lostFocus = () => !dialog.contains(document.activeElement);
  const closeBtn = defined(dialog.querySelector<HTMLButtonElement>("form button"));

  // A quiet refresh keeps the line on screen until its answer. The user's own open or retry says it is reading.
  async function refresh(quiet = false) {
    // Background ticks while the tab is hidden fetch nothing; the visibility
    // listener below refreshes at once on return. The open handler's own
    // refresh is unaffected (the dialog is open and the tab visible then).
    if (document.hidden) return;
    if (!quiet) say("Reading provisioning jobs…", false);
    if (pending) return;
    pending = true;
    try {
      const { jobs } = await api<{ jobs: Job[] }>("provisioning");
      if (!dialog.open) return;
      const count = jobs.reduce((total, job) => total + job.copies.filter((c) => c.state === "started").length, 0);
      if (count !== started) {
        started = count;
        changed();
      }
      const snapshot = JSON.stringify(jobs);
      say(notice || (jobs.length ? "" : "No provisioning jobs. Launch machines to fill the queue."), noticeBad);
      if (document.activeElement === retry) closeBtn.focus({ preventScroll: true });
      retry.hidden = true;
      if (snapshot === rendered || list.querySelector(":active")) return; // a pressed Cancel stays until its click; the next poll draws
      rendered = snapshot;
      const focused = (document.activeElement as HTMLElement | null)?.dataset.cancel;
      list.replaceChildren(...jobs.map((job) => {
        const li = document.createElement("li");
        li.className = "card";
        const counts = (state: Copy["state"]) => job.copies.filter((copy) => copy.state === state).length;
        const queued = counts("queued");
        const running = counts("running");
        const progress = document.createElement("progress");
        progress.className = "js-progress-skin";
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
      if (focused) (list.querySelector<HTMLButtonElement>(`[data-cancel="${CSS.escape(focused)}"]`) ?? closeBtn).focus();
    } catch (error) {
      if (dialog.open) {
        say(`Could not load provisioning jobs: ${errText(error)}. Press Retry loading jobs to try again.`, true);
        retry.hidden = false;
        // Focus the retry only while focus sits on the dialog's own chrome: stealing
        // it from the page behind (closed-dialog race) or a queue button would strand
        // the keyboard user mid-task. The list itself stays visible for reading.
        if (lostFocus() || document.activeElement === status) retry.focus({ preventScroll: true });
      }
    } finally {
      pending = false;
    }
  }

  list.addEventListener("click", async (event) => {
    const button = event.target;
    if (!(button instanceof HTMLButtonElement) || !button.dataset.cancel) return;
    const job = button.dataset.cancel;
    button.disabled = true;
    button.textContent = "Cancelling…";
    // Like every other submit (Prune, Launch): name the in-flight state on the button
    // itself, not only in the status line the next 1 s poll rewrites.
    button.setAttribute("aria-busy", "true");
    notice = "Cancelling queued copies…";
    noticeBad = false;
    status.classList.remove("bad");
    status.textContent = notice;
    try {
      const { cancelled } = await api<{ cancelled: number }>(`provisioning/${encodeURIComponent(job)}`, { method: "DELETE" });
      // Confirm here, not only via the refreshed list (whose counts still read
      // "0 queued" either way): the user who pressed cancel hears what it did.
      notice = cancelled ? `Cancelled ${cancelled} queued ${cancelled === 1 ? "copy" : "copies"}. Any copy already running can still provision a machine.`
        : "No copy was waiting any more, so nothing was cancelled. A running copy can still provision a machine.";
      status.textContent = notice;
      await refresh(true);
      if (lostFocus()) closeBtn.focus({ preventScroll: true });
    } catch (error) {
      notice = `Could not cancel queued copies: ${errText(error)}. Press Cancel queued copies to try again.`;
      noticeBad = true;
      status.classList.add("bad");
      status.textContent = notice;
      button.disabled = false;
      button.removeAttribute("aria-busy");
      button.textContent = "Cancel queued copies";
      if (lostFocus()) button.focus({ preventScroll: true });
    }
  });
  dialog.addEventListener("close", () => {
    stopPoll?.();
    stopPoll = undefined;
    document.removeEventListener("visibilitychange", onVisible);
    // A failed load's line and its retry name a state the closed dialog no longer
    // shows; the next open re-reads from "Reading provisioning jobs…".
    retry.hidden = true;
    status.textContent = "";
    status.classList.remove("bad");
    noticeBad = false;
    rendered = "";
    notice = "";
  });
  const onVisible = () => { if (!document.hidden && dialog.open) void refresh(true); };
  return (opener?: HTMLElement | null) => {
    showDialogRestoringFocus(dialog, opener);
    document.addEventListener("visibilitychange", onVisible);
    if (stopPoll === undefined) stopPoll = everyMs(timers, () => { if (!document.hidden) void refresh(true); }, 1_000);
    void refresh();
  };
}

import { defined } from "../defined.ts";
import { lamp, mountDialog, stateBar } from "./dialog.ts";
import { dropPeriod, el, showDialogRestoringFocus } from "./dom.ts";
import { everyMs, REAL_BROWSER_TIMERS, type BrowserTimers } from "./timers.ts";

const markup = `<dialog id="provisioning" aria-labelledby="provisioning-title">
  <div class="dialog-head">
    <h2 id="provisioning-title">Provisioning queue</h2>
    <form method="dialog"><button class="shut">Close</button></form>
  </div>
  <div class="dialog-body">
    <p class="status-line" role="status"></p>
    <div class="empty" hidden>
      <p>Launch several machines at once, or one without a terminal, and this list shows how far each of them is. You can close it and come back.</p>
      <button type="button" class="primary">Launch a machine</button>
    </div>
    <ol id="queue-jobs"></ol>
  </div>
</dialog>`;

type Copy = { state: "queued" | "running" | "started" | "failed" | "cancelled"; message?: string; session?: string };
type Job = { id: string; copies: Copy[] };
type API = <T>(path: string, init?: RequestInit) => Promise<T>;

/** The lamp and the word for each state of a copy, in the order a copy goes through them. */
const STATES: [Copy["state"], string][] = [["started", "running"], ["running", "busy"], ["queued", "queued"], ["failed", "failed"], ["cancelled", "idle"]];
const lampOfCopy = Object.fromEntries(STATES) as Record<Copy["state"], string>;

export function provisioningPanel(api: API, changed: () => void, timers: BrowserTimers = REAL_BROWSER_TIMERS): (opener?: HTMLElement | null) => void {
  const dialog = mountDialog("provisioning", markup);
  const list = defined(dialog.querySelector("ol"));
  const status = defined(dialog.querySelector<HTMLElement>("[role=status]"));
  const empty = defined(dialog.querySelector<HTMLElement>(".empty"));
  defined(empty.querySelector("button")).addEventListener("click", () => {
    dialog.close();
    document.getElementById("open-launch")?.click();
  });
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
      say(notice || (jobs.length ? "" : "Nothing is being set up."), noticeBad);
      empty.hidden = jobs.length > 0;
      if (document.activeElement === retry) closeBtn.focus({ preventScroll: true });
      retry.hidden = true;
      if (snapshot === rendered || list.querySelector(":active")) return; // a pressed Cancel stays until its click; the next poll draws
      rendered = snapshot;
      const focused = (document.activeElement as HTMLElement | null)?.dataset.cancel;
      list.replaceChildren(...jobs.map((job) => {
        const counts = (state: Copy["state"]) => job.copies.filter((copy) => copy.state === state).length;
        const finished = job.copies.length - counts("queued") - counts("running");
        const bar = stateBar(job.copies.map((copy) => lampOfCopy[copy.state]));
        for (const [name, value] of Object.entries({ role: "progressbar", "aria-label": "Copies finished", "aria-valuemin": "0", "aria-valuemax": String(job.copies.length), "aria-valuenow": String(finished), "aria-valuetext": `${finished} of ${job.copies.length}` })) bar.setAttribute(name, value);
        bar.removeAttribute("aria-hidden");
        const outcomes = job.copies.flatMap((copy, index) => copy.message || copy.session ? [el("li", {}, lamp(lampOfCopy[copy.state]), `Copy ${index + 1}`, el("span", { lang: "und", dir: "auto" }, copy.message ?? copy.session ?? ""))] : []);
        const li = el("li", { className: "job" },
          el("div", { className: "job-head" },
            el("p", {}, el("strong", {}, `${counts("started")} of ${job.copies.length}`), " machines started"),
            ...(counts("queued") ? [el("button", { type: "button" }, "Cancel queued copies")] : [])),
          bar,
          // A state nothing is in says nothing: the bar shows that too.
          el("p", { className: "tally" }, ...STATES.filter(([state]) => counts(state)).map(([state, mark]) => el("span", {}, lamp(mark), `${counts(state)} ${state}`))),
          ...(outcomes.length ? [el("ul", { className: "copies" }, ...outcomes)] : []),
          ...(counts("queued") ? [el("p", { className: "hint" }, "Cancelling removes the queued copies. One that is already running can still start a machine.")] : []));
        const cancel = li.querySelector("button");
        if (cancel) cancel.dataset.cancel = job.id;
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

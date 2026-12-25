import { defined } from "../defined.ts";
import { lamp, mountDialog, stateBar } from "./dialog.ts";
import { dropPeriod, el, showDialogRestoringFocus } from "./dom.ts";
import type { Copy, Job } from "./queue.ts";
import { REAL_BROWSER_TIMERS, type BrowserTimers } from "./timers.ts";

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

type API = <T>(path: string, init?: RequestInit) => Promise<T>;

/** The lamp and the word for each state of a copy, in the order a copy goes through them. */
const STATES: [Copy["state"], string][] = [["started", "running"], ["running", "busy"], ["queued", "queued"], ["failed", "failed"], ["cancelled", "idle"]];
const lampOfCopy = Object.fromEntries(STATES) as Record<Copy["state"], string>;

const ACTIVE_POLL_MS = 1_000;
const ERROR_MAX_MS = 15_000;

/** `shown` hears of the jobs each time the open queue has read them. */
export function provisioningPanel(api: API, shown: (jobs: Job[]) => void, timers: BrowserTimers = REAL_BROWSER_TIMERS): (opener?: HTMLElement | null) => void {
  const dialog = mountDialog("provisioning", markup);
  const list = defined(dialog.querySelector("ol"));
  const status = defined(dialog.querySelector<HTMLElement>("[role=status]"));
  const empty = defined(dialog.querySelector<HTMLElement>(".empty"));
  defined(empty.querySelector("button")).addEventListener("click", () => {
    dialog.close();
    document.getElementById("open-launch")?.click();
  });
  let pollTimer: ReturnType<BrowserTimers["setTimeout"]> | undefined;
  let failures = 0;
  let pending = false;
  let rendered = "";
  // The outcome of the last cancel, which every poll shows again, as it writes the status line.
  let notice = "";
  let noticeBad = false;
  const disarm = () => {
    if (pollTimer !== undefined) timers.clearTimeout(pollTimer);
    pollTimer = undefined;
  };
  const arm = (delayMs: number) => {
    disarm();
    if (!dialog.open || document.hidden) return;
    pollTimer = timers.setTimeout(() => {
      pollTimer = undefined;
      if (dialog.open && !document.hidden) void refresh(true);
    }, delayMs);
  };
  const hasActive = (jobs: Job[]) => jobs.some((job) => job.copies.some((copy) => copy.state === "queued" || copy.state === "running"));
  // Reads the queue again in place.
  const retry = el("button", { type: "button", className: "mini", hidden: true }, "Retry");
  retry.addEventListener("click", () => { failures = 0; void refresh(); });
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
    // A hidden tab reads nothing; the listener below reads at once when it returns.
    if (document.hidden) return;
    if (!quiet) say("Reading the queue…", false);
    if (pending) return;
    disarm();
    pending = true;
    try {
      const { jobs } = await api<{ jobs: Job[] }>("provisioning");
      if (!dialog.open) return;
      failures = 0;
      shown(jobs);
      const snapshot = JSON.stringify(jobs);
      say(notice || (jobs.length ? "" : "Nothing is being set up."), noticeBad);
      empty.hidden = jobs.length > 0;
      if (document.activeElement === retry) closeBtn.focus({ preventScroll: true });
      retry.hidden = true;
      if (snapshot !== rendered && !list.querySelector(":active")) { // a pressed Cancel stays until its click; the next poll draws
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
              el("p", {}, el("strong", {}, `${counts("started")} of ${job.copies.length}`), " machines from ", el("b", {}, job.from), " started"),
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
      }
      if (hasActive(jobs) || list.querySelector(":active")) arm(ACTIVE_POLL_MS);
    } catch (error) {
      if (dialog.open) {
        failures++;
        say(`Could not read the queue: ${errText(error)}. Press Retry to try again.`, true);
        retry.hidden = false;
        // Only where the focus is lost or on the status line: from a button of the queue it stays.
        if (lostFocus() || document.activeElement === status) retry.focus({ preventScroll: true });
        arm(Math.min(ERROR_MAX_MS, ACTIVE_POLL_MS * 2 ** (failures - 1)));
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
    // On the button too: the next poll rewrites the status line.
    button.setAttribute("aria-busy", "true");
    notice = "Cancelling queued copies…";
    noticeBad = false;
    status.classList.remove("bad");
    status.textContent = notice;
    try {
      const { cancelled } = await api<{ cancelled: number }>(`provisioning/${encodeURIComponent(job)}`, { method: "DELETE" });
      // The list shows no queued copy either way, so say what the press did.
      notice = cancelled ? `Cancelled ${cancelled} queued ${cancelled === 1 ? "copy" : "copies"}. One that is already running can still start a machine.`
        : "No copy was waiting any more, so nothing was cancelled. One that is already running can still start a machine.";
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
    disarm();
    failures = 0;
    document.removeEventListener("visibilitychange", onVisible);
    // A failure belongs to this showing; the next one reads the queue anew.
    retry.hidden = true;
    status.textContent = "";
    status.classList.remove("bad");
    noticeBad = false;
    rendered = "";
    notice = "";
  });
  const onVisible = () => {
    if (document.hidden) disarm();
    else if (dialog.open) { failures = 0; void refresh(true); }
  };
  return (opener?: HTMLElement | null) => {
    showDialogRestoringFocus(dialog, opener);
    document.addEventListener("visibilitychange", onVisible);
    failures = 0;
    void refresh();
  };
}

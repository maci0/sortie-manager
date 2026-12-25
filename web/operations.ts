import { defined } from "../defined.ts";
import styles from "./machine.css" with { type: "text" };
import { adoptStyles, dropPeriod, el, remoteText } from "./dom.ts";
adoptStyles(styles);

const timelineMarkup = `<ol id="job-timeline-results" class="records"></ol>
<p id="job-timeline-status" class="status-line" role="status"></p>
<button type="button" class="mini" id="job-timeline-refresh">Refresh</button>`;

// No maxlength on q/rid: the browser counts UTF-16 units while the server caps q at 256
// UTF-8 bytes of its folded form and rid at 64 ASCII chars (`logQuery` in src/log-search.ts),
// so maxlength="256" would stop a typist at 128 astral characters yet still admit 200
// two-byte characters the server then refuses wholesale. The server validation is the authority.
const logMarkup = `<form id="log-search-form">
  <label>Text <input type="search" name="q"></label>
  <label>Request ID <input type="text" name="rid"></label>
  <label>Level <select name="level"><option value="">All levels</option><option>debug</option><option>info</option><option>warn</option><option>error</option></select></label>
  <button type="submit">Search</button>
</form>
<p id="log-search-status" class="status-line" role="status"></p>
<ul id="log-search-results" class="records"></ul>`;

type Api = <T>(path: string) => Promise<T>;
const errText = (e: unknown) => e instanceof Error && e.message ? dropPeriod(e.message) : "the manager did not say why. Try again, and check the manager logs if it persists";
type LogEntry = { ts: string | null; level: string; msg: string; [key: string]: string | number | boolean | null };
type TimelineEvent = { time: string; action: string; exit_code: number | null };

/** One line of a list of events: the mark of its state, when, and what. A quiet one leaves the mark's place empty. */
function record(tone: "failed" | "caution" | "", time: string, ...what: (Node | string)[]): HTMLLIElement {
  return el("li", {}, el("span", { className: tone ? `lamp ${tone}` : "", "aria-hidden": "true" }), el("span", { className: "when" }, time), el("span", { className: "what" }, ...what));
}
const TONES: Record<string, "failed" | "caution"> = { error: "failed", warn: "caution" };

export function mountOperations(api: Api, selected: () => string | null, localTime: (iso: string) => string): void {
  const logs = defined(document.querySelector<HTMLDetailsElement>("#log-search"));
  const timeline = defined(document.querySelector<HTMLDetailsElement>("#job-timeline"));
  // Mounted once: re-opening a panel must not stack duplicate forms and listeners
  // (the app removes its own toggle listener before calling here; a retry after
  // a failed dynamic import re-calls this mount, and a second mount into live
  // markup would leave duplicate forms plus listeners per reopen).
  if (document.getElementById("log-search-form")) return;
  logs.insertAdjacentHTML("beforeend", logMarkup);
  timeline.insertAdjacentHTML("beforeend", timelineMarkup);
  const form = defined(document.querySelector<HTMLFormElement>("#log-search-form"));
  const logStatus = defined(document.getElementById("log-search-status"));
  const logResults = remoteText(defined(document.getElementById("log-search-results")) as HTMLUListElement, "Log search results");
  const timelineStatus = defined(document.getElementById("job-timeline-status"));
  const timelineResults = defined(document.getElementById("job-timeline-results"));
  let searchVersion = 0;
  let timelineVersion = 0;
  const searchBtn = defined(document.querySelector<HTMLButtonElement>("#log-search-form button[type=submit]"));
  const timelineBtn = defined(document.getElementById("job-timeline-refresh") as HTMLButtonElement);

  async function search(): Promise<void> {
    const version = ++searchVersion;
    const params = new URLSearchParams();
    for (const [field, value] of new FormData(form)) if (typeof value === "string" && value.trim()) params.set(field, value.trim());
    logResults.replaceChildren();
    logStatus.classList.remove("bad");
    logStatus.textContent = "Searching…";
    // In-flight label like Doctor/Resources: a submit that changes nothing on the
    // button left the click reading as silence for the whole round-trip.
    searchBtn.disabled = true;
    searchBtn.textContent = "Searching…";
    searchBtn.setAttribute("aria-busy", "true");
    try {
      const { items, more } = await api<{ items: LogEntry[]; more: boolean }>(`logs?${params}`);
      if (version !== searchVersion) return;
      logStatus.textContent = more ? `The newest ${items.length} matching log entries. Narrow the search for older ones.` : items.length ? `${items.length} matching log ${items.length === 1 ? "entry" : "entries"}` : "No matching log entries. Adjust the filters and search again.";
      logResults.replaceChildren(...items.map(({ ts, level, msg, ...fields }) => record(TONES[level] ?? "", localTime(ts ?? ""),
        el("span", { className: "level" }, level), " ", el("strong", {}, msg), " ",
        ...Object.entries(fields).flatMap(([name, value]) => [el("span", { className: "field" }, el("span", {}, name), ` ${value}`), " "]),
      )));
    } catch (e) {
      if (version === searchVersion) {
        logStatus.classList.add("bad");
        logStatus.textContent = `Could not search manager logs: ${errText(e)}. Adjust the filters and search again.`;
      }
    } finally {
      if (version === searchVersion) {
        searchBtn.disabled = false;
        searchBtn.textContent = "Search";
        searchBtn.removeAttribute("aria-busy");
      }
    }
  }

  async function refreshTimeline(): Promise<void> {
    const id = selected();
    timelineStatus.classList.remove("bad");
    if (!id) {
      timelineStatus.textContent = "No machine selected. Pick a machine in the fleet list, then press Refresh.";
      return;
    }
    const version = ++timelineVersion;
    const current = () => timeline.open && selected() === id && version === timelineVersion;
    timelineStatus.textContent = "Reading job timeline…";
    timelineResults.replaceChildren();
    timelineBtn.disabled = true;
    timelineBtn.textContent = "Reading…";
    timelineBtn.setAttribute("aria-busy", "true");
    try {
      const { items } = await api<{ items: TimelineEvent[] }>(`sessions/${encodeURIComponent(id)}/timeline`);
      if (!current()) return;
      timelineStatus.textContent = items.length ? "" : "No lifecycle events recorded yet. Actions on this machine (launch, exit, release) appear here.";
      timelineResults.replaceChildren(...items.map(({ time, action, exit_code }) => record(exit_code ? "failed" : "", localTime(time), remoteText(el("strong", {}, action)), ...(exit_code === null ? [] : [" ", el("span", { className: exit_code ? "bad" : "" }, `exit ${exit_code}`)]))));
    } catch (e) {
      if (current()) {
        timelineStatus.classList.add("bad");
        timelineStatus.textContent = `Could not load job timeline: ${errText(e)}. Press Refresh to try again.`;
      }
    } finally {
      if (current()) {
        timelineBtn.disabled = false;
        timelineBtn.textContent = "Refresh";
        timelineBtn.removeAttribute("aria-busy");
      }
    }
  }

  form.addEventListener("submit", (evt) => {
    evt.preventDefault();
    void search();
  });
  logs.addEventListener("toggle", () => {
    if (logs.open) void search();
  });
  timeline.addEventListener("toggle", () => {
    if (timeline.open) void refreshTimeline();
    else timelineVersion++;
  });
  defined(document.getElementById("job-timeline-refresh")).addEventListener("click", () => void refreshTimeline());
  if (logs.open) void search();
  if (timeline.open) void refreshTimeline();
}

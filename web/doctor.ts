import { adoptStyles } from "./dom.ts";
import panels from "./panels.css" with { type: "text" };
adoptStyles(panels);
let doctorRunning = false;
/** Controls already carrying the stale listener: runDoctor re-registers on every
 * Run click, and a second binding would announce the same stale line twice. */
const staleBound = new WeakSet<HTMLElement>();
/** The choices the rows on screen were checked for. */
let checked = "";

function choices($: <T extends HTMLElement = HTMLElement>(id: string) => T): string {
  const backend = $<HTMLSelectElement>("doctor-backend").value;
  const q = new URLSearchParams({
    backend,
    profile: $<HTMLSelectElement>("doctor-profile").value,
    dir: $<HTMLInputElement>("doctor-dir").value.trim(),
  });
  const hostVal = document.getElementById("doctor-host") instanceof HTMLInputElement ? (document.getElementById("doctor-host") as HTMLInputElement).value.trim() : "";
  if (backend === "ssh" && hostVal) q.set("host", hostVal);
  const providerVal = document.getElementById("doctor-provider") instanceof HTMLInputElement ? (document.getElementById("doctor-provider") as HTMLInputElement).value.trim() : "";
  if (backend === "provider" && providerVal) q.set("provider", providerVal);
  return String(q);
}

export async function runDoctor(
  $: <T extends HTMLElement = HTMLElement>(id: string) => T,
  el: <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & Record<`aria-${string}`, string>, ...kids: (Node | string)[]) => HTMLElementTagNameMap[K],
  api: <T>(path: string) => Promise<T>,
  errMessage: (e: unknown) => string,
): Promise<void> {
  if (doctorRunning) return;
  doctorRunning = true;
  const runBtn = $<HTMLButtonElement>("doctor-run");
  runBtn.disabled = true;
  runBtn.textContent = "Checking…";
  checked = choices($);
  const list = $("doctor-checks");
  const announce = $("doctor-status");
  // The selects/directory name what was checked; changing any of them makes the
  // rows on screen stale — say so, or a passing row for one backend reads as
  // checked for the next one before Run checks is pressed again.
  const markStale = () => {
    if (doctorRunning || !list.querySelector("li") || choices($) === checked) return;
    // `input` fires per keystroke: announce once until a run clears the rows, not per character.
    if (list.querySelector("li.stale")) return;
    announce.textContent = "";
    announce.textContent = "Checks are stale. Press Run checks to check the current choices.";
    for (const row of list.querySelectorAll("li")) row.classList.add("stale");
  };
  for (const id of ["doctor-backend", "doctor-profile", "doctor-dir", "doctor-host", "doctor-provider" as const]) {
    const ctl = document.getElementById(id);
    if (!ctl || staleBound.has(ctl)) continue;
    staleBound.add(ctl);
    ctl.addEventListener("change", markStale);
    // The directory is typed text: `change` fires only on blur/Enter, so rows
    // still read current while the user edits a different checkout. `input`
    // marks them stale as soon as the value diverges from what was checked.
    if (id === "doctor-dir") ctl.addEventListener("input", markStale);
    else if (id === "doctor-host" || id === "doctor-provider") ctl.addEventListener("input", markStale);
  }
  // Reopening refills the selects without a change event, then focuses the directory.
  const dialog = $("doctor");
  if (!staleBound.has(dialog)) {
    staleBound.add(dialog);
    dialog.addEventListener("focusin", markStale);
  }
  // Clear then set: an identical repeated result still announces (WCAG 4.1.3).
  announce.textContent = "";
  announce.textContent = "checking";
  list.replaceChildren(el("li", { className: "hint" }, "Checking…"));
  try {
    const r = await api<{ ok: boolean; checks: { name: string; status: string; message: string | null }[] }>(`doctor?${checked}`);
    announce.textContent = "";
    announce.textContent = r.checks.some((c) => c.status !== "ok") ? "some preflight checks need attention" : "all preflight checks passed";
    list.replaceChildren(
      ...r.checks.map((c) =>
        el(
          "li",
          {},
          el("span", { className: `lamp ${c.status === "ok" ? "running" : c.status === "fail" ? "failed" : "caution"}`, "aria-hidden": "true" }),
          el("span", {}, `${c.status}: ${c.name}`),
          ...(c.message ? [el("span", { className: "message", lang: "und", dir: "auto" }, c.message)] : []),
        ),
      ),
    );
  } catch (e) {
    announce.textContent = "";
    announce.textContent = `Could not run preflight checks: ${errMessage(e)}. Press Run checks to try again.`;
    list.replaceChildren(el("li", { className: "status-line bad" }, `Could not run preflight checks: ${errMessage(e)}. Press Run checks to try again.`));
  } finally {
    doctorRunning = false;
    runBtn.disabled = false;
    runBtn.textContent = "Run checks";
    // A choice changed during the run: these rows are for the earlier one.
    markStale();
  }
}

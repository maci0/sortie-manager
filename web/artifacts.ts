import { defined } from "../defined.ts";
import { formatBytes } from "./bytes.ts";
import { mountDialog } from "./dialog.ts";
import styles from "./machine.css" with { type: "text" };
import { adoptStyles, dropPeriod, remoteText, showDialogRestoringFocus } from "./dom.ts";
import { REAL_BROWSER_TIMERS, withDeadline, type BrowserTimers } from "./timers.ts";

adoptStyles(styles);
const markup = `<dialog id="artifacts" aria-labelledby="artifact-title">
  <div class="dialog-head">
    <h2 id="artifact-title"><svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M14 3H6v18h12V7l-4-4v4h4M9 12h6M9 16h6"/></svg>Session artifacts</h2>
    <form method="dialog"><button class="shut">Close</button></form>
  </div>
  <div class="dialog-body">
    <p class="hint" id="artifact-session"></p>
    <label>File <select id="artifact-file" disabled></select></label>
    <div hidden><pre id="artifact-preview" tabindex="0" role="region" aria-label="Artifact preview" lang="und" dir="auto"></pre></div>
  </div>
  <div class="dialog-foot">
    <p class="status-line" id="artifact-status" role="status"></p>
    <button type="button" id="artifact-retry" hidden>Retry listing</button>
    <button type="button" id="artifact-download" disabled>Download</button>
    <button type="button" class="primary" id="artifact-read" disabled>Preview text</button>
  </div>
</dialog>`;

type Artifact = { path: string; size: number };
type List = { entries: Artifact[]; truncated: boolean };
type Preview = { text: string; truncated: boolean };

export function openArtifacts(id: string, opener?: HTMLElement | null, timers: BrowserTimers = REAL_BROWSER_TIMERS, title: string = id): void {
  const dialog = mountDialog("artifacts", markup);
  if (dialog.open) return;
  const files = defined(dialog.querySelector<HTMLSelectElement>("#artifact-file"));
  const preview = remoteText(defined(dialog.querySelector<HTMLElement>("#artifact-preview")), "Artifact preview");
  const status = defined(dialog.querySelector<HTMLElement>("#artifact-status"));
  const show = defined(dialog.querySelector<HTMLButtonElement>("#artifact-read"));
  const download = defined(dialog.querySelector<HTMLButtonElement>("#artifact-download"));
  const retry = defined(dialog.querySelector<HTMLButtonElement>("#artifact-retry"));
  const closed = new AbortController();
  let busy = false;
  let listFailed = false;

  // In-flight labels like Doctor/Resources: a click that only disabled the
  // buttons read as silence for the whole round-trip (up to 65 s).
  const idleLabels = new Map([[show, "Preview text"], [download, "Download"], [retry, "Retry listing"]]);
  const busyLabel = (mode: "list" | "preview" | "download") => mode === "list" ? "Reading…" : mode === "preview" ? "Reading…" : "Downloading…";
  const controls = (mode?: "list" | "preview" | "download") => {
    defined(preview.parentElement).hidden = !preview.textContent;
    files.disabled = busy || files.length === 0;
    show.disabled = download.disabled = files.disabled;
    const active = mode === "list" ? retry : mode === "preview" ? show : mode === "download" ? download : undefined;
    for (const b of [show, download, retry]) {
      if (busy && b === active && mode !== undefined) { b.textContent = busyLabel(mode); b.setAttribute("aria-busy", "true"); }
      else { b.textContent = idleLabels.get(b) ?? b.textContent; b.removeAttribute("aria-busy"); }
    }
    // The retry is the only way onward after a failed listing (every other control
    // stays disabled with no entries): visible only then, and never while reading.
    retry.hidden = !listFailed;
    retry.disabled = busy;
  };
  async function request(mode: string, signal: AbortSignal, path?: string) {
    const query = new URLSearchParams({ mode, ...(path !== undefined ? { path } : {}) });
    const res = await fetch(`/api/sessions/${encodeURIComponent(id)}/artifacts?${query}`, { signal });
    if (!res.ok) {
      // Name the HTTP status when the error body carries no message (a proxy/
      // truncated 502 body): a bare "Artifact request failed" left the user
      // unable to tell a 502 from a 404 or a network cut.
      const body = await res.json().catch((e: unknown) => {
        console.warn("sortie-manager: artifact error body unreadable", e);
        return null;
      }) as { error?: { message?: string } } | null;
      throw Object.assign(new Error(body?.error?.message ?? `Artifact request failed (HTTP ${res.status})`), { status: res.status });
    }
    return res;
  }
  async function load(mode: "list" | "preview" | "download") {
    if (busy || closed.signal.aborted) return;
    const path = files.value;
    if (mode !== "list" && !path) return;
    const retried = document.activeElement === retry;
    busy = true;
    if (mode === "list") listFailed = false;
    controls(mode);
    status.classList.remove("bad");
    status.textContent = mode === "list" ? "Reading artifacts…" : mode === "preview" ? `Reading ${path}…` : `Downloading ${path.split("/").at(-1) ?? "artifact"}…`;
    // Until the body is read, not only the headers: an answer that stops halfway would leave the dialog busy for good.
    // On the injected queue, as a seeded replay cannot advance the real clock (same rule as `src/nomad.ts`).
    const deadline = withDeadline(timers, 65_000, closed.signal);
    try {
      const res = await request(mode, deadline.signal, mode === "list" ? undefined : path);
      if (mode === "list") {
        const result: List = await res.json();
        if (closed.signal.aborted) return;
        files.replaceChildren(...result.entries.map(file =>
          new Option(`${file.path} · ${formatBytes(file.size)}`, file.path)));
        // A list, not a drop-down: what the run left shows at once. A list picks no first entry by itself.
        files.size = Math.min(8, Math.max(2, result.entries.length));
        files.selectedIndex = 0;
        status.textContent = result.truncated ? "Not all artifacts are listed. sortie artifacts pull fetches them all." : result.entries.length ? "" : "No artifacts available for this session yet. Files appear here once the run writes them.";
      } else if (mode === "preview") {
        const result: Preview = await res.json();
        if (closed.signal.aborted) return;
        preview.textContent = result.text || "Empty file";
        status.textContent = result.truncated ? "Preview truncated. Only the start of the file is shown. Download it to see the rest." : "";
      } else {
        const blob = await res.blob();
        if (closed.signal.aborted) return;
        const url = URL.createObjectURL(blob);
        // The revoke timer is armed in `finally` (like the desktop screenshot):
        // a `link.click()` throw otherwise leaks this URL for the page's life.
        try {
          const link = document.createElement("a");
          link.href = url;
          link.download = path.split("/").at(-1) ?? "artifact";
          link.click();
        } finally {
          timers.setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
        status.textContent = `Downloaded ${path.split("/").at(-1) ?? "artifact"}. Check your downloads if the save prompt does not appear.`;
      }
    } catch (e) {
      if (mode === "list") listFailed = true;
      // A non-Error throw reads as the bare fallback below, so warn with the
      // value: nothing else on that path names what actually failed.
      if (!(e instanceof Error)) console.warn(`sortie-manager: artifact ${mode} failed (non-Error)`, e);
      if (closed.signal.aborted) return;
      const refused = (e as { status?: unknown } | null)?.status;
      // Too large, or no text: the same press gets the same answer, and the message for a large file names the way.
      const next = mode === "list" ? " Press Retry listing to try again." : refused === 415 ? " Download it instead." : refused === 413 ? "" : ` Press ${mode === "preview" ? "Preview text" : "Download"} to try again.`;
      status.classList.add("bad");
      status.textContent = `Could not ${mode === "list" ? "list artifacts" : `${mode} ${path.split("/").at(-1) ?? "it"}`}: ${dropPeriod(e instanceof Error ? e.message : "Artifact request failed")}.${next}`;
    } finally {
      deadline.disarm();
      busy = false;
      if (!closed.signal.aborted) {
        controls();
        // The retry button is hidden while it reads, which drops the focus it held.
        if (retried && (document.activeElement === document.body || document.activeElement === retry)) {
          (listFailed ? retry : files.disabled ? defined(dialog.querySelector<HTMLElement>(".shut")) : files).focus({ preventScroll: true });
        }
      }
    }
  }
  defined(dialog.querySelector<HTMLElement>("#artifact-session")).textContent = title;
  files.replaceChildren();
  preview.textContent = "";
  controls(); // before focus is placed: controls left enabled by the last machine's listing took it, then lost it to the read below
  files.onchange = () => { preview.textContent = ""; status.textContent = ""; status.classList.remove("bad"); controls(); };
  show.onclick = () => { preview.textContent = ""; void load("preview"); };
  download.onclick = () => void load("download");
  retry.onclick = () => void load("list");
  dialog.addEventListener("close", () => closed.abort(), { once: true });
  showDialogRestoringFocus(dialog, opener);
  void load("list");
}

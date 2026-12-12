import { defined } from "../defined.ts";
import { showDialogRestoringFocus } from "./dom.ts";
const markup = `<dialog id="artifacts" aria-labelledby="artifact-title">
  <form method="dialog">
    <div class="map-head"><h2 id="artifact-title">Session artifacts</h2><button>Close</button></div>
    <p class="hint" id="artifact-session"></p>
    <label>File <select id="artifact-file" disabled></select></label>
    <div class="row end">
      <button type="button" id="artifact-download" disabled>Download</button>
      <button type="button" class="primary" id="artifact-read" disabled>Preview text</button>
    </div>
    <p class="status-line" id="artifact-status" role="status"></p>
    <div class="card" hidden><pre id="artifact-preview" tabindex="0" role="region" aria-label="Artifact preview"></pre></div>
  </form>
</dialog>`;

type Artifact = { path: string; size: number };
type List = { entries: Artifact[]; truncated: boolean };
type Preview = { text: string; truncated: boolean };

export function openArtifacts(id: string, opener?: HTMLElement | null): void {
  if (!document.getElementById("artifacts")) document.body.insertAdjacentHTML("beforeend", markup);
  const dialog = defined(document.querySelector<HTMLDialogElement>("#artifacts"));
  if (dialog.open) return;
  const files = defined(dialog.querySelector<HTMLSelectElement>("#artifact-file"));
  const preview = defined(dialog.querySelector<HTMLElement>("#artifact-preview"));
  const status = defined(dialog.querySelector<HTMLElement>("#artifact-status"));
  const show = defined(dialog.querySelector<HTMLButtonElement>("#artifact-read"));
  const download = defined(dialog.querySelector<HTMLButtonElement>("#artifact-download"));
  const closed = new AbortController();
  let busy = false;

  const controls = () => {
    defined(preview.parentElement).hidden = !preview.textContent;
    files.disabled = busy || files.length === 0;
    show.disabled = download.disabled = files.disabled;
  };
  async function request(mode: string, path?: string) {
    const query = new URLSearchParams({ mode, ...(path !== undefined ? { path } : {}) });
    const res = await fetch(`/api/sessions/${encodeURIComponent(id)}/artifacts?${query}`, {
      signal: AbortSignal.any([closed.signal, AbortSignal.timeout(65_000)]),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
      throw new Error(body?.error?.message ?? "Artifact request failed");
    }
    return res;
  }
  async function load(mode: "list" | "preview" | "download") {
    if (busy || closed.signal.aborted) return;
    const path = files.value;
    if (mode !== "list" && !path) return;
    busy = true;
    controls();
    status.textContent = "Reading artifacts…";
    try {
      const res = await request(mode, mode === "list" ? undefined : path);
      if (mode === "list") {
        const result: List = await res.json();
        if (closed.signal.aborted) return;
        files.replaceChildren(...result.entries.map(file =>
          new Option(`${file.path} (${file.size.toLocaleString()} bytes)`, file.path)));
        status.textContent = result.truncated ? "Listing limit reached — only the first artifacts are shown. Download or preview one to see it." : result.entries.length ? "" : "No artifacts available for this session yet. Files appear here once the run writes them.";
      } else if (mode === "preview") {
        const result: Preview = await res.json();
        if (closed.signal.aborted) return;
        preview.textContent = result.text || "(Empty preview)";
        status.textContent = result.truncated ? "Preview truncated — download the file to see the rest. Only the start of the file is shown. Download it for the full text." : "";
      } else {
        const blob = await res.blob();
        if (closed.signal.aborted) return;
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = path.split("/").at(-1) ?? "artifact";
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        status.textContent = `Downloaded ${path.split("/").at(-1) ?? "artifact"} — check your downloads if the save prompt does not appear.`;
      }
    } catch (e) {
      if (!closed.signal.aborted) status.textContent = `Could not ${mode === "list" ? "list" : mode === "preview" ? "preview" : "download"} artifacts — ${e instanceof Error ? e.message : "Artifact request failed."} Close and reopen to try again.`;
    } finally {
      busy = false;
      if (!closed.signal.aborted) controls();
    }
  }
  defined(dialog.querySelector<HTMLElement>("#artifact-session")).textContent = id;
  files.replaceChildren();
  preview.textContent = "";
  files.onchange = () => { preview.textContent = ""; status.textContent = ""; controls(); };
  show.onclick = () => { preview.textContent = ""; void load("preview"); };
  download.onclick = () => void load("download");
  dialog.addEventListener("close", () => closed.abort(), { once: true });
  showDialogRestoringFocus(dialog, opener);
  void load("list");
}

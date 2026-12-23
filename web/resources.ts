import { codepoint } from "../codepoint.ts";
import { defined } from "../defined.ts";
import panels from "./panels.css" with { type: "text" };
import { adoptStyles, el, meter, natural, showDialogRestoringFocus } from "./dom.ts";
import { lampOf } from "./viz/model.ts";
import { formatBytes } from "./bytes.ts";
import { REAL_BROWSER_TIMERS, type BrowserTimers } from "./timers.ts";

adoptStyles(panels);

const markup = `<dialog id="resources" aria-labelledby="resources-title">
  <div class="map-head">
    <h2 id="resources-title">Fleet resources</h2>
    <form method="dialog"><button>Close</button></form>
  </div>
  <div class="row">
    <label>Sort by <select name="resource-sort">
      <option value="name">Machine</option><option value="machine">State</option><option value="cpu">CPU</option>
      <option value="gpu">GPU</option><option value="memory">Memory</option><option value="disk">Root filesystem</option><option value="read">Disk read</option><option value="write">Disk write</option>
      <option value="receive">Network receive</option><option value="send">Network send</option>
    </select></label>
    <div class="row checks"><label><input type="checkbox" name="resource-ascending" checked> Ascending</label></div>
    <button type="button" class="primary" data-refresh>Refresh samples</button>
  </div>
  <p class="status-line" role="status"></p>
  <div tabindex="0" role="region" aria-label="Resource readings for filtered machines"><table class="grid">
    <thead><tr><th scope="col">Machine</th><th scope="col">Session</th><th scope="col">State</th><th scope="col">CPU</th>
      <th scope="col">GPU</th><th scope="col">Memory</th><th scope="col">Root filesystem</th><th scope="col">Disk read</th><th scope="col">Disk write</th>
      <th scope="col">Network receive</th><th scope="col">Network send</th></tr></thead>
    <tbody></tbody>
  </table></div>
</dialog>`;

type Machine = { id: string; name: string; machine: string };
export type Measure = { cpu: number | null; gpu: number | null; memory: number | null; disk: number | null; read: number | null; write: number | null; receive: number | null; send: number | null };
type ResourceRow = Machine & Measure;
type ResourceSort = keyof ResourceRow;

const empty: Measure = { cpu: null, gpu: null, memory: null, disk: null, read: null, write: null, receive: null, send: null };

export function resourceSample(value: unknown): Measure {
  const percent = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
  if (!value || typeof value !== "object") return empty;
  const rate = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  const m = value as { diskReadBps?: unknown; diskWriteBps?: unknown; netRxBps?: unknown; netTxBps?: unknown; cpuPct?: unknown; gpuPct?: unknown; memUsedKiB?: number; memTotalKiB?: number; fs?: { mount: string; sizeKiB: number; usedKiB: number }[] };
  const root = Array.isArray(m.fs) ? m.fs.find((f) => f?.mount === "/") : undefined;
  // Both operands must be finite, like the telemetry/history shares: an infinite
  // total divides to a finite 0, which percent() would read as a real "0% used"
  // instead of missing. Missing telemetry is null end to end, never a false zero.
  const disk = root && Number.isFinite(root.sizeKiB) && root.sizeKiB > 0 && Number.isFinite(root.usedKiB) ? percent(100 * (root.usedKiB / root.sizeKiB)) : null;
  const memory = typeof m.memUsedKiB === "number" && typeof m.memTotalKiB === "number" && Number.isFinite(m.memUsedKiB) && Number.isFinite(m.memTotalKiB) && m.memTotalKiB > 0
    ? percent(100 * (m.memUsedKiB / m.memTotalKiB)) : null;
  return {
    cpu: percent(m.cpuPct), gpu: percent(m.gpuPct), memory, disk,
    read: rate(m.diskReadBps), write: rate(m.diskWriteBps), receive: rate(m.netRxBps), send: rate(m.netTxBps),
  };
}

export function sortResources(rows: ResourceRow[], field: ResourceSort, ascending: boolean): ResourceRow[] {
  const direction = ascending ? 1 : -1;
  return rows.toSorted((a, b) => {
    const av = a[field], bv = b[field];
    // A non-finite measure is missing (resourceSample never mints one, but an
    // overflowing upstream average could): last in both directions, like null.
    const am = av === null || (typeof av === "number" && !Number.isFinite(av));
    const bm = bv === null || (typeof bv === "number" && !Number.isFinite(bv));
    // Codepoint tie-break, not localeCompare: equal rows must not swap with the browser locale.
    if (am || bm) return Number(am) - Number(bm) || codepoint(a.id, b.id);
    const order = typeof av === "number" && typeof bv === "number" ? av - bv : natural(String(av), String(bv));
    return order * direction || codepoint(a.id, b.id);
  });
}

export type Snapshot = Measure & { vram?: number; temperature?: number };

export function sampleMachine(id: string, timeout: number, signal: AbortSignal, recurring = false, timers: BrowserTimers = REAL_BROWSER_TIMERS): Promise<Snapshot> {
  if (signal.aborted) return Promise.resolve(empty);
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws/stats?id=${encodeURIComponent(id)}&summary=${recurring ? "watch" : "1"}`);
    let sample: Snapshot = empty;
    let count = 0;
    let malformed = 0;
    let opened = false;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      timers.clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      ws.close();
      resolve(sample);
    };
    // A window that closes on no usable frame (stall before the server's first
    // sample, or only malformed frames) is a failure the caller must name, not
    // an all-missing machine: resolving `empty` here made a wedged stream read
    // exactly like a machine with no telemetry (n/a, no warning). Abort is the
    // caller cancelling and keeps the last-good settle above; timeout with a
    // partial sample keeps it too (a slow first frame still sampled).
    const expire = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", finish);
      ws.close();
      if (count === 0 && !signal.aborted) reject(new Error(`stats stream for ${id} timed out after ${timeout} ms with no sample`));
      else resolve(sample);
    };
    // The window deadline runs on the injected queue: a seeded harness advances
    // simulated time to expire a silent stream instead of waiting real `timeout` ms.
    const timer = timers.setTimeout(expire, timeout);
    signal.addEventListener("abort", finish, { once: true });
    ws.addEventListener("open", () => { opened = true; });
    ws.addEventListener("close", () => {
      if (settled) return;
      settled = true;
      timers.clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      // A socket that closed before it ever opened never ran a sample: resolving
      // the empty snapshot here made a refused stats stream read exactly like a
      // machine with no telemetry (n/a, no warning). Reject so callers name it.
      if (!opened && count === 0 && !signal.aborted) reject(new Error(`stats stream for ${id} closed before opening`));
      else resolve(sample);
    }, { once: true });
    ws.addEventListener("error", () => {
      if (opened) finish();
      // Pre-open error: the close event that follows rejects above; resolving an
      // empty sample here would swallow the failure into n/a.
    }, { once: true });
    ws.addEventListener("message", (event) => {
      try {
        const frame = JSON.parse(String(event.data)) as { t?: string; m?: unknown; message?: unknown } | null;
        if (frame?.t === "down") {
          // The server's `down` names why the stream failed (spawn failure,
          // stall, streaming cap). Resolving the empty snapshot here discarded
          // that cause and read as a machine with no telemetry (n/a). Reject
          // with it when no sample arrived yet; a sample already in hand stays
          // the answer (same partial rule as the timeout above). Abort wins:
          // a caller-cancelled scan settles, never rejects into its catch.
          if (!settled && count === 0 && !signal.aborted) {
            settled = true;
            timers.clearTimeout(timer);
            signal.removeEventListener("abort", finish);
            ws.close();
            const why = typeof frame.message === "string" && frame.message !== "" ? frame.message : "telemetry stream down";
            reject(new Error(`stats stream for ${id} down: ${why}`));
          } else finish();
          return;
        }
        if (frame?.t !== "m") return;
        const m = frame.m as { gpuMemoryUsedMiB?: number; gpuMemoryTotalMiB?: number; gpuTemperatureC?: number } | undefined;
        sample = { ...resourceSample(m) };
        const used = m?.gpuMemoryUsedMiB, total = m?.gpuMemoryTotalMiB;
        // Both operands finite, like resourceSample/telemetry: 8/Infinity is a
        // finite 0 here and would read as a real "0% VRAM" instead of missing.
        // Ratio first, like disk/memory above: `100 * used` overflows to Infinity for a finite
        // used past ~1.8e306 (used = total = 1e308), and Infinity/total settled vram as Infinity
        // ("Infinity%") on a fully-used GPU instead of 100.
        if (typeof used === "number" && typeof total === "number" && Number.isFinite(used) && Number.isFinite(total) && total > 0 && used >= 0 && used <= total) sample.vram = 100 * (used / total);
        if (typeof m?.gpuTemperatureC === "number" && Number.isFinite(m.gpuTemperatureC)) sample.temperature = m.gpuTemperatureC;
        if (++count >= 2 || (sample.cpu !== null && sample.read !== null && sample.write !== null && sample.receive !== null && sample.send !== null)) finish();
      } catch (e) {
        // Ignore malformed frames until the bounded sample window closes, but
        // count them: a stream sending only garbage otherwise reads as a
        // machine whose telemetry is merely missing (n/a, no warning).
        if (++malformed === 1) console.warn(`sortie-manager: malformed stats frame for ${id}`, e);
      }
    });
  });
}

export function formatRate(value: number | null): string {
  // A negative rate is missing, never a reading: the sample guards already drop
  // those, so this names only an overflowing average upstream.
  if (value === null || !Number.isFinite(value) || value < 0) return "n/a";
  // One formatter owns the promotion rule (web/bytes.ts); `/s` rides as suffix.
  return formatBytes(value, "/s");
}

export function resourceOverview(fleet: () => Machine[], interval: () => number, timers: BrowserTimers = REAL_BROWSER_TIMERS): (opener?: HTMLElement | null) => void {
  // Mounted once: a second mount would stack a duplicate dialog (and close/click
  // listeners) per call; the opener in app.ts already memoises, this guards it.
  if (!document.getElementById("resources")) document.body.insertAdjacentHTML("beforeend", markup);
  const dialog = defined(document.querySelector<HTMLDialogElement>("#resources"));
  dialog.style.width = "min(86rem, 96vw)";
  const region = defined(dialog.querySelector<HTMLElement>("[role=region]"));
  region.style.overflow = "auto";
  region.style.maxHeight = "56vh";
  // Keyboard-reachable scroller (WCAG 2.1.1): the view scrolls a wide table the keyboard can reach.
  region.tabIndex = 0;
  const header = defined(dialog.querySelector("thead"));
  header.style.position = "sticky";
  header.style.top = "0";
  header.style.background = "var(--panel)";
  header.style.zIndex = "1";
  function formatRow(row: HTMLTableRowElement) {
    for (const cell of row.cells) {
      cell.style.padding = "0.625rem";
      cell.style.whiteSpace = "nowrap";
      if (cell.cellIndex > 2) cell.style.textAlign = "right";
    }
    const first = defined(row.cells[0]);
    first.style.position = "sticky";
    first.style.left = "0";
    first.style.background = "var(--panel)";
  }
  formatRow(defined(header.rows[0]));
  const table = defined(dialog.querySelector("tbody"));
  const sort = defined(dialog.querySelector<HTMLSelectElement>("[name=resource-sort]"));
  defined(sort.parentElement).style.maxWidth = "16rem";
  const ascending = defined(dialog.querySelector<HTMLInputElement>("[name=resource-ascending]"));
  const status = defined(dialog.querySelector<HTMLElement>("[role=status]"));
  let controller: AbortController | undefined;
  let rows: ResourceRow[] = [];
  let frame = 0;

  function render() {
    table.replaceChildren(...sortResources(rows, sort.value as ResourceSort, ascending.checked).map((row) => {
      const tr = document.createElement("tr");
      const label = document.createElement("th");
      label.scope = "row";
      label.textContent = row.name;
      label.style.maxWidth = "10rem";
      label.style.overflow = "hidden";
      label.style.textOverflow = "ellipsis";
      label.title = row.name;
      label.style.font = "inherit";
      label.style.fontWeight = "700";
      label.style.textTransform = "none";
      label.style.letterSpacing = "normal";
      label.style.color = "var(--text)";
      label.style.borderColor = "var(--seam)";
      tr.append(label);
      tr.insertCell().textContent = row.id;
      tr.insertCell().append(el("span", { className: `lamp ${lampOf(row.machine)}`, "aria-hidden": "true" }), row.machine);
      for (const value of [row.cpu, row.gpu, row.memory, row.disk]) {
        const cell = tr.insertCell();
        if (value === null) cell.textContent = "n/a";
        else cell.append(meter(value / 100), `${value.toFixed(1)}%`);
      }
      for (const rate of [row.read, row.write, row.receive, row.send]) tr.insertCell().textContent = formatRate(rate);
      formatRow(tr);
      for (const cell of [...tr.cells].slice(3)) cell.classList.toggle("missing", cell.textContent === "n/a");
      return tr;
    }));
  }

  const refreshBtn = defined(dialog.querySelector<HTMLButtonElement>("[data-refresh]"));
  // Captured once at mount, never per scan: a scan that supersedes a still-settling one
  // would capture the "Sampling…" text the older scan set, and its `done()` would then
  // restore that as the permanent label.
  const refreshLabel = refreshBtn.textContent;
  // Bumped per scan: a superseded scan's `done()` settles after the newer scan started and
  // must not re-enable the button or repaint the label mid-scan.
  let scanGen = 0;
  async function scan() {
    const gen = ++scanGen;
    controller?.abort();
    cancelAnimationFrame(frame);
    frame = 0;
    const cancel = new AbortController();
    controller = cancel;
    refreshBtn.disabled = true;
    refreshBtn.setAttribute("aria-busy", "true");
    refreshBtn.textContent = "Sampling…";
    const done = () => { if (gen !== scanGen) return; refreshBtn.disabled = false; refreshBtn.removeAttribute("aria-busy"); refreshBtn.textContent = refreshLabel; };
    // A scan failure above the per-machine catch (render, fleet read) must re-enable
    // the button and name itself in the status line: the bare `void scan()` callers
    // would otherwise strand a disabled "Sampling…" button with no trace.
    const failScan = (e: unknown) => {
      done();
      if (!cancel.signal.aborted) {
        console.error("sortie-manager: resource scan failed", e);
        status.classList.add("bad");
        status.textContent = `Resource sampling failed — ${e instanceof Error ? e.message : String(e)}. Press Refresh samples to try again.`;
      }
    };
    void (async () => {
    rows = fleet().map((i) => ({ ...i, ...empty }));
    const targets = rows.filter((row) => row.machine === "running");
    let next = 0, finished = 0;
    const failedNames: string[] = [];
    const report = () => { status.classList.remove("bad"); status.textContent = targets.length ? `Resource probes finished: ${finished} of ${targets.length}` : "No running machines to sample. Start a machine, then Refresh samples."; };
    report();
    render();
    await Promise.all(Array.from({ length: Math.min(8, targets.length) }, async () => {
      while (!cancel.signal.aborted && next < targets.length) {
        const row = defined(targets[next++]);
        // A failed sample paints as missing metrics (n/a), never zero; name the
        // machine and cause so a dead probe is not indistinguishable from idle
        // machines once the dialog closes.
        const result = await sampleMachine(row.id, (interval() * 2 + 10) * 1_000, cancel.signal, false, timers).catch((e: unknown) => {
          if (!cancel.signal.aborted) {
            console.warn(`sortie-manager: resource sample failed for ${row.id}`, e);
            failedNames.push(`${row.name} (${e instanceof Error ? e.message : String(e)})`);
          }
          return empty;
        });
        if (cancel.signal.aborted) return;
        Object.assign(row, result);
        finished++;
        report();
        if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (!cancel.signal.aborted) render(); });
      }
    }));
    if (failedNames.length && !cancel.signal.aborted) {
      status.classList.add("bad");
      status.textContent = `Could not sample ${failedNames.join(", ")} — shown as n/a. Press Refresh samples to try again.`;
    }
    done();
    })().catch(failScan);
  }

  dialog.addEventListener("close", () => {
    controller?.abort();
    cancelAnimationFrame(frame);
    frame = 0;
  });
  refreshBtn.addEventListener("click", () => void scan());
  sort.addEventListener("change", render);
  ascending.addEventListener("change", render);
  return (opener?: HTMLElement | null) => {
    showDialogRestoringFocus(dialog, opener);
    void scan();
  };
}

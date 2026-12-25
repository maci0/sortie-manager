import { codepoint } from "../codepoint.ts";
import { defined } from "../defined.ts";
import { isUp } from "../machinestate.ts";
import { lamp, mountDialog, reading } from "./dialog.ts";
import { el, meter, natural, share, showDialogRestoringFocus } from "./dom.ts";
import { lampOf } from "./viz/model.ts";
import { formatBytes } from "./bytes.ts";
import { MEMORY_PRESSURE_PCT } from "../pct.ts";
import { REAL_BROWSER_TIMERS, type BrowserTimers } from "./timers.ts";

/** The readings of a machine, each a column that sorts. */
const READINGS: [keyof Measure, string][] = [
  ["cpu", "CPU"], ["gpu", "GPU"], ["memory", "Memory"], ["disk", "Root disk"],
  ["read", "Read"], ["write", "Write"], ["receive", "Net in"], ["send", "Net out"],
];
// The roles by name: a narrow dialog lays the table out in blocks, and a browser then takes it for text.
const heading = (field: ResourceSort, name: string) => `<th scope="col" role="columnheader"><button type="button" data-sort="${field}">${name}</button></th>`;

const markup = `<dialog id="resources" aria-labelledby="resources-title">
  <div class="dialog-head">
    <h2 id="resources-title">Fleet resources</h2>
    <form method="dialog"><button class="shut">Close</button></form>
  </div>
  <div class="dialog-body" tabindex="0" role="region" aria-label="Resource readings of the listed machines">
    <table class="readings" role="table">
      <thead role="rowgroup"><tr role="row">${heading("name", "Machine")}${READINGS.map(([field, name]) => heading(field, name)).join("")}</tr></thead>
      <tbody role="rowgroup"></tbody>
    </table>
  </div>
  <div class="dialog-foot">
    <p class="status-line" role="status"></p>
    <button type="button" class="primary" data-refresh>Refresh samples</button>
  </div>
</dialog>`;

type Machine = { id: string; name: string; machine: string };
export type Measure = { cpu: number | null; gpu: number | null; memory: number | null; disk: number | null; read: number | null; write: number | null; receive: number | null; send: number | null };
type ResourceRow = Machine & Measure & { pressure?: number };
type ResourceSort = keyof ResourceRow;

const empty: Measure = { cpu: null, gpu: null, memory: null, disk: null, read: null, write: null, receive: null, send: null };

export function resourceSample(value: unknown): Measure {
  const percent = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
  if (!value || typeof value !== "object") return empty;
  const rate = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  const m = value as { diskReadBps?: unknown; diskWriteBps?: unknown; netRxBps?: unknown; netTxBps?: unknown; cpuPct?: unknown; gpuPct?: unknown; memUsedKiB?: number; memTotalKiB?: number; fs?: { mount: string; sizeKiB: number; usedKiB: number }[] };
  const root = Array.isArray(m.fs) ? m.fs.find((f) => f?.mount === "/") : undefined;
  // Both figures must be finite: of an infinite total the share is 0, which would read as a measured 0%.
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
    // A measure that is not finite sorts like null: last in both directions.
    const am = av === null || (typeof av === "number" && !Number.isFinite(av));
    const bm = bv === null || (typeof bv === "number" && !Number.isFinite(bv));
    // Equal rows go by the codepoints of the ID: the browser's locale must not swap them.
    if (am || bm) return Number(am) - Number(bm) || codepoint(a.id, b.id);
    const order = typeof av === "number" && typeof bv === "number" ? av - bv : natural(String(av), String(bv));
    return order * direction || codepoint(a.id, b.id);
  });
}

/** `pressure` is the share of the last 10 seconds that tasks waited for memory, in percent. */
export type Snapshot = Measure & { vram?: number; temperature?: number; pressure?: number };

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
    // No usable frame in time (a stalled stream, or only malformed frames) is a failure for the caller to name: an
    // empty snapshot would read like a machine without telemetry. A partial sample still resolves, and so does an
    // abort, which is the caller's own.
    const expire = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", finish);
      ws.close();
      if (count === 0 && !signal.aborted) reject(new Error(`stats stream for ${id} timed out after ${timeout} ms with no sample`));
      else resolve(sample);
    };
    // On the given timers, so a seeded test can expire a silent stream without waiting.
    const timer = timers.setTimeout(expire, timeout);
    signal.addEventListener("abort", finish, { once: true });
    ws.addEventListener("open", () => { opened = true; });
    ws.addEventListener("close", (event) => {
      if (settled) return;
      settled = true;
      timers.clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      // Closed without a sample is a failure too, before it opened or after: past its cap the server opens a stream
      // only to close it with the reason. An error needs no listener, since a close event always follows it.
      if (count === 0 && !signal.aborted) reject(new Error(`stats stream for ${id} closed before ${opened ? "a sample" : "opening"}${event.reason ? `: ${event.reason}` : ""}`));
      else resolve(sample);
    }, { once: true });
    ws.addEventListener("message", (event) => {
      try {
        const frame = JSON.parse(String(event.data)) as { t?: string; m?: unknown; message?: unknown } | null;
        if (frame?.t === "down") {
          // `down` says why the stream failed (spawn failure, stall, stream cap). As at the timeout, this rejects only
          // without a sample in hand, and never after an abort.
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
        const m = frame.m as { gpuMemoryUsedMiB?: number; gpuMemoryTotalMiB?: number; gpuTemperatureC?: number; psi?: { memory?: unknown } } | undefined;
        sample = { ...resourceSample(m) };
        const used = m?.gpuMemoryUsedMiB, total = m?.gpuMemoryTotalMiB;
        // Both finite, as in `resourceSample`. The ratio first: `100 * used` is Infinity past about 1.8e306, and a full
        // GPU would read "Infinity%".
        if (typeof used === "number" && typeof total === "number" && Number.isFinite(used) && Number.isFinite(total) && total > 0 && used >= 0 && used <= total) sample.vram = 100 * (used / total);
        if (typeof m?.gpuTemperatureC === "number" && Number.isFinite(m.gpuTemperatureC)) sample.temperature = m.gpuTemperatureC;
        const pressure = m?.psi?.memory;
        if (typeof pressure === "number" && Number.isFinite(pressure)) sample.pressure = pressure;
        if (++count >= 2 || (sample.cpu !== null && sample.read !== null && sample.write !== null && sample.receive !== null && sample.send !== null)) finish();
      } catch (e) {
        // Malformed frames are skipped until the window closes. The first one is logged.
        if (++malformed === 1) console.warn(`sortie-manager: malformed stats frame for ${id}`, e);
      }
    });
  });
}

export function formatRate(value: number | null): string {
  // `resourceSample` lets none of these through, but an average over machines can overflow.
  if (value === null || !Number.isFinite(value) || value < 0) return "n/a";
  return formatBytes(value, "/s");
}

export function resourceOverview(fleet: () => Machine[], total: () => number, interval: () => number, timers: BrowserTimers = REAL_BROWSER_TIMERS): (opener?: HTMLElement | null) => void {
  const dialog = mountDialog("resources", markup);
  const table = defined(dialog.querySelector("tbody"));
  const headings = [...dialog.querySelectorAll<HTMLButtonElement>("[data-sort]")];
  const status = defined(dialog.querySelector<HTMLElement>("[role=status]"));
  let sortField: ResourceSort = "name";
  let ascending = true;
  let controller: AbortController | undefined;
  let rows: ResourceRow[] = [];
  let frame = 0;
  // A fleet without a GPU has no column of n/a for it.
  let gpus = false;

  /** A busy processor and memory in use are what a machine is for. A state color says what the alerts say: a full disk, or work that waits for memory. */
  function readingCell(row: ResourceRow, [field, name]: [keyof Measure, string]): HTMLElement {
    const v = row[field];
    const share100 = field === "cpu" || field === "gpu" || field === "memory" || field === "disk";
    const text = share100 && v !== null ? `${v.toFixed(1)}%` : formatRate(v);
    const waits = field === "memory" && row.pressure !== undefined && row.pressure >= MEMORY_PRESSURE_PCT ? row.pressure : null;
    const cell = el("td", { role: "cell", className: text === "n/a" ? "missing" : "", hidden: field === "gpu" && !gpus }, el("div", {}, ...reading(text)));
    cell.dataset.name = name;
    if (share100 && v !== null) cell.append(field === "disk" ? meter(v / 100) : share(v / 100, waits === null ? "" : "caution"));
    if (waits !== null) cell.append(el("div", { className: "waits" }, `pressure ${waits.toFixed(0)}%`));
    return cell;
  }

  function render() {
    gpus ||= rows.some((row) => row.gpu !== null);
    for (const heading of headings) {
      const cell = heading.parentElement;
      if (cell) cell.hidden = heading.dataset.sort === "gpu" && !gpus;
      if (heading.dataset.sort === sortField) cell?.setAttribute("aria-sort", ascending ? "ascending" : "descending");
      else cell?.removeAttribute("aria-sort");
    }
    table.replaceChildren(...sortResources(rows, sortField, ascending).map((row) => {
      const at = [row.machine, ...(row.name === row.id ? [] : [row.id])].join(" · ");
      return el("tr", { role: "row", className: isUp(row.machine) ? "" : "off" },
        el("th", { scope: "row", role: "rowheader" }, el("div", {}, lamp(lampOf(row.machine)), el("span", {}, row.name)), el("small", {}, at)),
        ...READINGS.map((column) => readingCell(row, column)));
    }));
  }

  const refreshBtn = defined(dialog.querySelector<HTMLButtonElement>("[data-refresh]"));
  // Read once: a scan that starts while another one ends would read "Sampling…" and put that back for good.
  const refreshLabel = refreshBtn.textContent;
  // Counts the scans: one that was overtaken still ends, and must not touch the button while the newer one runs.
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
    // For a failure outside the catch of each machine: without this the button would stay disabled at "Sampling…"
    // and nothing would say why.
    const failScan = (e: unknown) => {
      done();
      if (!cancel.signal.aborted) {
        console.error("sortie-manager: resource scan failed", e);
        status.classList.add("bad");
        status.textContent = `Resource sampling failed: ${e instanceof Error ? e.message : String(e)}. Press Refresh samples to try again.`;
      }
    };
    void (async () => {
    rows = fleet().map((i) => ({ ...i, ...empty }));
    const targets = rows.filter((row) => isUp(row.machine));
    let next = 0, finished = 0;
    const failedNames: string[] = [];
    const report = () => { status.classList.remove("bad"); status.textContent = targets.length ? finished < targets.length ? `Sampling: ${finished} of ${targets.length} machines answered` : `Sampled ${targets.length} of ${rows.length} ${rows.length < total() ? "listed " : ""}${rows.length === 1 ? "machine" : "machines"}${rows.length > targets.length ? ". The others are not running or did not answer sortie" : ""}` : rows.length < total() ? "None of the listed machines is running. Clear the filter, then press Refresh samples." : "No running machines to sample. Launch a machine, then press Refresh samples."; };
    report();
    render();
    await Promise.all(Array.from({ length: Math.min(8, targets.length) }, async () => {
      while (!cancel.signal.aborted && next < targets.length) {
        const row = defined(targets[next++]);
        // A failed sample is shown as n/a, so the machine and the cause go to the status line and the console.
        const result = await sampleMachine(row.id, (interval() * 2 + 10) * 1_000, cancel.signal, false, timers).catch((e: unknown) => {
          if (!cancel.signal.aborted) {
            console.warn(`sortie-manager: resource sample failed for ${row.id}`, e);
            failedNames.push(`${row.name}: ${e instanceof Error ? e.message : String(e)}`);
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
      status.textContent = `Could not sample ${failedNames.join("; ")}. Shown as n/a. Press Refresh samples to try again.`;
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
  for (const heading of headings) heading.addEventListener("click", () => {
    const field = heading.dataset.sort as ResourceSort;
    // Names start at A, readings at the largest.
    ascending = field === sortField ? !ascending : field === "name";
    sortField = field;
    render();
  });
  return (opener?: HTMLElement | null) => {
    showDialogRestoringFocus(dialog, opener);
    void scan();
  };
}

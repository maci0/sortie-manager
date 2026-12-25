import { isGone } from "../machinestate.ts";
import { byId } from "./dom.ts";

// One focus key for both buttons: pressing one leaves it disabled, and `keepFocus` moves focus to the other.
const markup = `<div class="row">
  <label>Local Paseo port <input id="paseo-port" type="number" min="1" max="65535" step="1" value="6767" required aria-describedby="paseo-connect-hint"></label>
  <button type="button" id="paseo-connect" data-focus-key="paseo-forward" aria-describedby="paseo-connect-hint">Start Paseo forward</button>
  <button type="button" id="paseo-disconnect" data-focus-key="paseo-forward" disabled>Stop Paseo forward</button>
</div>
<p class="hint" id="paseo-connect-hint">The forward needs a running machine and a free port on the computer that runs sortie-manager.</p>
<p id="paseo-status" class="status-line" role="status"></p>`;

type API = <T>(path: string, init?: RequestInit) => Promise<T>;

export function mountPaseo(
  api: API,
  current: () => { id: string; profile: string; machine: string } | undefined,
  invalidateProbe: () => void,
  setStatus: (id: string, message: string, tone?: "bad") => void,
  errMessage: (error: unknown) => string,
): { connection: (port?: number | null) => void; pending: (id: string) => boolean } {
  const $ = byId;
  $("paseo-controls").insertAdjacentHTML("beforeend", markup);
  const paseoPending = new Set<string>();

  /** The machine and state the status line was last written for: a poll that finds the same neither repeats it nor wipes an outcome. */
  let shown = "";
  /** `port` is undefined until the state has been read: neither button may promise anything yet. */
  function connection(port?: number | null, message = "") {
    const item = current();
    if (!item) return;
    const busy = paseoPending.has(item.id);
    const gone = isGone(item.machine);
    const canStart = !busy && port === null && !gone;
    $<HTMLInputElement>("paseo-port").disabled = !canStart;
    const connectBtn = $<HTMLButtonElement>("paseo-connect");
    connectBtn.disabled = !canStart;
    // The pressed button says what it is doing. `message` tells which of the two it is.
    const disconnectBtn = $<HTMLButtonElement>("paseo-disconnect");
    const starting = busy && message.startsWith("Starting Paseo forward");
    const stopping = busy && message.startsWith("Stopping Paseo forward");
    const markBusy = (btn: HTMLButtonElement, active: boolean, label: string) => {
      btn.textContent = label;
      if (active) btn.setAttribute("aria-busy", "true"); else btn.removeAttribute("aria-busy");
    };
    markBusy(connectBtn, starting, starting ? "Starting…" : "Start Paseo forward");
    markBusy(disconnectBtn, stopping, stopping ? "Stopping…" : "Stop Paseo forward");
    // What the forward needs stands in `#paseo-connect-hint`, not in a tip: keyboard and touch never show one, and
    // screen readers do not all read it (WCAG 4.1.2, 3.3.1).
    disconnectBtn.disabled = busy || !port;
    const line = message || (port ? `Paseo forward: 127.0.0.1:${port}` : gone ? `Paseo forward unavailable: this machine is ${item.machine}.` : "");
    if (shown === `${item.id} ${line}`) return;
    shown = `${item.id} ${line}`;
    setStatus("paseo-status", line);
  }

  function setDescribedBy(el: HTMLElement, id: string, add: boolean) {
    const ids = new Set((el.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean));
    if (add) ids.add(id); else ids.delete(id);
    if (ids.size) el.setAttribute("aria-describedby", [...ids].join(" "));
    else el.removeAttribute("aria-describedby");
  }

  async function changePaseoForward(start: boolean) {
    const i = current();
    if (i?.profile !== "paseo" || (start && isGone(i.machine)) || paseoPending.has(i.id)) return;
    const input = $<HTMLInputElement>("paseo-port");
    if (start && !input.checkValidity()) {
      // A screen reader does not get the bubble of `reportValidity()`: the status line names the field, which is
      // marked invalid and focused (WCAG 3.3.1, 3.3.3, 4.1.3) and keeps its hint.
      const why = input.validity.valueMissing ? "is required" : input.validity.rangeOverflow ? `must be at most ${input.max || "65535"}` : input.validity.rangeUnderflow ? `must be at least ${input.min || "1"}` : "needs a whole number";
      setStatus("paseo-status", `Local Paseo port ${why}. Fix it, then start the forward again.`, "bad");
      input.setAttribute("aria-invalid", "true");
      setDescribedBy(input, "paseo-status", true);
      input.focus();
      return;
    }
    input.removeAttribute("aria-invalid");
    setDescribedBy(input, "paseo-status", false);
    paseoPending.add(i.id);
    invalidateProbe();
    connection(null, start ? "Starting Paseo forward…" : "Stopping Paseo forward…");
    try {
      const result = await api<{ localPort: number | null }>(`sessions/${encodeURIComponent(i.id)}/paseo`, start
        ? { method: "POST", body: JSON.stringify({ localPort: input.valueAsNumber }) }
        : { method: "DELETE" });
      paseoPending.delete(i.id);
      if (current()?.id === i.id) {
        invalidateProbe(); // a poll that read the old state must not land over this one
        connection(result.localPort);
      }
    } catch (e) {
      paseoPending.delete(i.id);
      if (current()?.id === i.id) {
        invalidateProbe();
        // The forward may be live after all. If its state cannot be read either, both buttons stay off until a poll reads it.
        let localPort: number | null | undefined;
        let recovery: string | undefined;
        try {
          localPort = (await api<{ localPort: number | null }>(`sessions/${encodeURIComponent(i.id)}/paseo`)).localPort;
        } catch (recoveryError) {
          if (current()?.id === i.id) console.warn("sortie-manager: Paseo forward status refresh failed after a failed change", recoveryError);
          recovery = errMessage(recoveryError);
        }
        if (current()?.id === i.id && !paseoPending.has(i.id)) {
          connection(localPort);
          setStatus("paseo-status", recovery ? `Could not change the Paseo forward: ${errMessage(e)} (its state could not be read either: ${recovery}). It is read again every 30 seconds.` : `Could not change the Paseo forward: ${errMessage(e)}. Press ${localPort ? "Stop" : "Start"} Paseo forward to try again.`, "bad");
        }
      }
    }
  }
  $("paseo-connect").addEventListener("click", () => void changePaseoForward(true));
  $("paseo-disconnect").addEventListener("click", () => void changePaseoForward(false));
  return { connection, pending: (id) => paseoPending.has(id) };
}

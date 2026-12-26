/** What the dialogs share: their styles, the way they are added to the page, state bars, choice lists, the Enter key and the yes/no question. */
import panels from "./panels.css" with { type: "text" };
import { adoptStyles, byId, el, withRestoredFocus } from "./dom.ts";

adoptStyles(panels);

/** Adds dialog `id` to the page once. Its heading takes the icon of the button that opens it. */
export function mountDialog(id: string, markup: string, opener = `open-${id}`): HTMLDialogElement {
  if (!document.getElementById(id)) {
    document.body.insertAdjacentHTML("beforeend", markup);
    const mark = document.querySelector(`#${opener} .icon`)?.cloneNode(true);
    if (mark) byId(id).querySelector("h2")?.prepend(mark);
  }
  return byId<HTMLDialogElement>(id);
}

/** A bar with one cell for each of `states`, which are lamp classes. The figures beside it carry the values. */
export function stateBar(states: string[]): HTMLElement {
  return el("div", { className: "state-bar", "aria-hidden": "true" }, ...states.map((state) => el("span", { className: state })));
}
export const lamp = (state: string): HTMLElement => el("span", { className: `lamp ${state}`, "aria-hidden": "true" });

/** A reading with its unit set apart: "5.1 MiB/s", "45.3%". Anything else stays as it is. */
export function reading(text: string): (Node | string)[] {
  const [, value, unit] = /^([\d.,]+)(\D+)$/.exec(text) ?? [];
  return value && unit ? [value, el("span", { className: "unit" }, unit)] : [text];
}

export function fillSelect(sel: HTMLSelectElement, values: [string, string][], chosen?: string): void {
  // Reuse existing options when identical so reopening dialogs skips DOM churn and layout invalidation.
  const existing = sel.options;
  if (existing && existing.length === values.length) {
    let same = true;
    for (let i = 0; i < values.length; i++) {
      const opt = existing[i];
      const pair = values[i];
      if (!opt || !pair || opt.value !== pair[0] || opt.textContent !== pair[1]) { same = false; break; }
    }
    if (same) {
      if (chosen !== undefined) sel.value = chosen;
      return;
    }
  }
  // Names of backends, hosts and presets are remote text in an unknown language (WCAG 3.1.2).
  sel.replaceChildren(...values.map(([v, label]) => el("option", { value: v, selected: v === chosen, lang: "und", dir: "auto" }, label)));
}

/** The value to select first: the saved one while sortie still offers it, else the preferred one, else the first. An older sortie may have offered a backend that is gone, and the form must not name a value its select does not hold. Names compare in NFC, as stored and imported text can be NFD; the offered spelling comes back. */
export function pickOption(values: readonly string[], saved: string | undefined, preferred?: string): string {
  const folded = (want: string | undefined): string | undefined => (want === undefined ? undefined : values.find((v) => v.normalize("NFC") === want.normalize("NFC")));
  return folded(saved) ?? folded(preferred) ?? values[0] ?? "";
}

// Adds the status line to what describes the field, keeping a hint such as #profile-name-hint (WCAG 1.3.1, 3.3.1).
export function describeByStatus(field: HTMLElement, statusId: string): void {
  const ids = new Set((field.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean));
  ids.add(statusId);
  field.setAttribute("aria-describedby", [...ids].join(" "));
}

export function bindDialogKey(dialog: HTMLDialogElement, primaryId: string): void {
  dialog.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.defaultPrevented || e.isComposing) return;
    const t = e.target as HTMLElement;
    // Button activation already handles Enter; a textarea, a select and a fold keep their native meaning.
    if (t.closest("textarea, select, button, summary")) return;
    e.preventDefault();
    const primary = byId<HTMLButtonElement>(primaryId);
    if (!primary.disabled) primary.click();
  });
}

const question = `<dialog id="confirm" aria-labelledby="confirm-title">
  <form method="dialog">
    <div class="dialog-body">
      <h2 id="confirm-title">Confirm</h2>
      <p id="confirm-text"></p>
    </div>
    <div class="dialog-foot">
      <button type="submit" value="cancel" id="confirm-cancel">Cancel</button>
      <button type="submit" value="ok" id="confirm-ok" class="primary">Confirm</button>
    </div>
  </form>
</dialog>`;

/** The yes/no question. The caller's verb (Release, Discard edits) is on the submit button, "Confirm" if it is empty: "OK" would not say what the button does. */
export function ask(title: string, text: string, okLabel: string, danger = false, opener?: HTMLElement | null): Promise<boolean> {
  const $ = byId;
  const d = mountDialog("confirm", question);
  if (d.open) return Promise.resolve(false);
  $("confirm-title").textContent = title;
  // Session ids stay on one line: they would otherwise break at their hyphen.
  $("confirm-text").replaceChildren(...text.split(/(\d+-\d{6})/).map((part, n) => {
    const span = el("span", {}, part);
    if (n % 2) span.style.whiteSpace = "nowrap";
    return span;
  }));
  const ok = $("confirm-ok");
  ok.textContent = okLabel || "Confirm";
  ok.className = danger ? "danger" : "primary";
  d.returnValue = "";
  // Return focus after close: confirm usually opens after an await (WCAG 2.4.3).
  return withRestoredFocus(d, () => {
    d.showModal();
    // Safe default first: Enter/Space must not confirm a destructive action by accident (WCAG 3.2.1).
    (danger ? $("confirm-cancel") : ok).focus();
    return new Promise<boolean>((resolve) => d.addEventListener("close", () => resolve(d.returnValue === "ok"), { once: true }));
  }, opener);
}

const promptMarkup = `<dialog id="prompt" aria-labelledby="prompt-title">
  <form method="dialog" id="prompt-form">
    <div class="dialog-head">
      <h2 id="prompt-title">Enter value</h2>
      <button type="button" class="shut" id="prompt-close">Close</button>
    </div>
    <div class="dialog-body">
      <label for="prompt-input" id="prompt-label">Value</label>
      <input id="prompt-input" autocomplete="off" spellcheck="false" aria-describedby="prompt-hint">
      <p class="hint" id="prompt-hint"></p>
      <p class="status-line" id="prompt-status" role="status"></p>
    </div>
    <div class="dialog-foot">
      <button type="button" id="prompt-cancel">Cancel</button>
      <button type="submit" value="ok" id="prompt-ok" class="primary">Save</button>
    </div>
  </form>
</dialog>`;

/** Single-field modal prompt (replaces window.prompt). Returns trimmed value or null on cancel. */
export function promptText(options: {
  title: string;
  label: string;
  initial?: string;
  placeholder?: string;
  hint?: string;
  okLabel?: string;
  validate?: (value: string) => string | null;
  opener?: HTMLElement | null | undefined;
}): Promise<string | null> {
  const $ = byId;
  const d = mountDialog("prompt", promptMarkup);
  if (d.open) return Promise.resolve(null);
  $("prompt-title").textContent = options.title;
  $("prompt-label").textContent = options.label;
  const input = $<HTMLInputElement>("prompt-input");
  const hint = $("prompt-hint");
  const status = $("prompt-status");
  input.value = options.initial ?? "";
  input.placeholder = options.placeholder ?? "";
  input.removeAttribute("aria-invalid");
  hint.textContent = options.hint ?? "";
  hint.hidden = !options.hint;
  status.textContent = "";
  status.className = "status-line";
  $("prompt-ok").textContent = options.okLabel || "Save";
  d.returnValue = "";
  let accepted: string | null = null;
  const form = $<HTMLFormElement>("prompt-form");
  const onSubmit = (e: SubmitEvent) => {
    e.preventDefault();
    const value = input.value.trim();
    const error = options.validate?.(value) ?? null;
    if (error) {
      status.textContent = "";
      status.className = "status-line bad";
      status.textContent = error;
      input.setAttribute("aria-invalid", "true");
      describeByStatus(input, "prompt-status");
      input.focus();
      return;
    }
    accepted = value;
    d.close("ok");
  };
  const onCancel = () => d.close("cancel");
  const onInput = () => {
    if (!input.hasAttribute("aria-invalid")) return;
    input.removeAttribute("aria-invalid");
    status.textContent = "";
    status.className = "status-line";
  };
  form.addEventListener("submit", onSubmit);
  $("prompt-cancel").addEventListener("click", onCancel);
  $("prompt-close").addEventListener("click", onCancel);
  input.addEventListener("input", onInput);
  return withRestoredFocus(d, () => {
    d.showModal();
    input.focus();
    input.select();
    return new Promise<string | null>((resolve) => d.addEventListener("close", () => {
      form.removeEventListener("submit", onSubmit);
      $("prompt-cancel").removeEventListener("click", onCancel);
      $("prompt-close").removeEventListener("click", onCancel);
      input.removeEventListener("input", onInput);
      resolve(d.returnValue === "ok" ? accepted : null);
    }, { once: true }));
  }, options.opener);
}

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
  // Option labels from sortie/preset names are remote text of unknown language
  // (WCAG 3.1.2): mark undetermined + auto direction, as profile output does.
  sel.replaceChildren(...values.map(([v, label]) => el("option", { value: v, selected: v === chosen, lang: "und", dir: "auto" }, label)));
}

/** The schema value to pre-select: the saved choice when sortie still offers it, else the preferred one, else the first offered. A remembered choice from an older sortie (a removed backend) must not leave the spec naming a value the select does not hold. Saved/preferred match NFC-folded (stored choices and presets are hand/imported text, possibly NFD, while option values come from `sortie ls` NFC) and the offered spelling is returned, so the select actually holds it. */
export function pickOption(values: readonly string[], saved: string | undefined, preferred?: string): string {
  const folded = (want: string | undefined): string | undefined => (want === undefined ? undefined : values.find((v) => v.normalize("NFC") === want.normalize("NFC")));
  return folded(saved) ?? folded(preferred) ?? values[0] ?? "";
}

// Point a field at its status line without dropping a static hint it already carries
// (WCAG 3.3.1/1.3.1): a plain set would overwrite e.g. #profile-name-hint.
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

/** Styled yes/no replacement for browser confirm. The submit button always carries the
 *  caller's verb (Release, Discard edits, …): a bare "OK" here would be the one control
 *  in the cockpit that does not name what it does, so an empty label falls back to
 *  "Confirm", never to the library default. */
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

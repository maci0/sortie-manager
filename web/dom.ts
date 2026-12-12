type ElProps<K extends keyof HTMLElementTagNameMap> = Partial<HTMLElementTagNameMap[K]> & Record<`aria-${string}`, string>;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: ElProps<K> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e: HTMLElementTagNameMap[K] = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("aria-")) e.setAttribute(k, String(v));
    else Object.assign(e, { [k]: v });
  }
  e.append(...kids);
  return e;
}

/**
 * Runs `fn` (which opens `dialog` via showModal) and restores focus to the opener on
 * close (WCAG 2.4.3). Native showModal only auto-restores when opened synchronously
 * from the opener's handler; lazy-loaded panels open after awaits, stranding focus.
 * Restores only when focus is inside the closing dialog or nowhere; focus moved
 * deliberately elsewhere while open stays put.
 */
export async function withRestoredFocus<T>(dialog: HTMLDialogElement, fn: () => T | Promise<T>, openerArg?: HTMLElement | null): Promise<T> {
  const opener = openerArg instanceof HTMLElement ? openerArg : document.activeElement instanceof HTMLElement ? document.activeElement : null;
  // Register before fn runs: fn may await the close itself (ask), so a listener added
  // after the await would miss the close event entirely.
  const restore = () => {
    const active = document.activeElement;
    if (opener?.isConnected && (!active || active === document.body || dialog.contains(active))) opener.focus({ preventScroll: true });
  };
  dialog.addEventListener("close", restore, { once: true });
  try {
    return await fn();
  } catch (e) {
    dialog.removeEventListener("close", restore);
    throw e;
  }
}

/** Guarded showModal: captures the opener before opening, restores it on close (WCAG 2.4.3). */
export function showDialogRestoringFocus(dialog: HTMLDialogElement, openerArg?: HTMLElement | null): void {
  if (dialog.open) return;
  const opener = openerArg instanceof HTMLElement ? openerArg : document.activeElement instanceof HTMLElement ? document.activeElement : null;
  dialog.showModal();
  dialog.addEventListener("close", () => {
    const active = document.activeElement;
    if (opener?.isConnected && (!active || active === document.body || dialog.contains(active))) opener.focus({ preventScroll: true });
  }, { once: true });
}

export function svg(tag: string, attrs: Record<string, string | number>): SVGElement {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

let doctorRunning = false;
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
  const q = new URLSearchParams({
    backend: $<HTMLSelectElement>("doctor-backend").value,
    profile: $<HTMLSelectElement>("doctor-profile").value,
    dir: $<HTMLInputElement>("doctor-dir").value.trim(),
  });
  const list = $("doctor-checks");
  const announce = $("doctor-status");
  // Clear then set: an identical repeated result still announces (WCAG 4.1.3).
  announce.textContent = "";
  announce.textContent = "checking";
  list.replaceChildren(el("li", { className: "hint" }, "Checking…"));
  try {
    const r = await api<{ ok: boolean; checks: { name: string; status: string; message: string | null }[] }>(`doctor?${q}`);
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
    announce.textContent = `Could not run preflight checks — ${errMessage(e)}. Press Run checks to try again.`;
    list.replaceChildren(el("li", { className: "status-line bad" }, `Could not run preflight checks — ${errMessage(e)}. Press Run checks to try again.`));
  } finally {
    doctorRunning = false;
    runBtn.disabled = false;
    runBtn.textContent = "Run checks";
  }
}

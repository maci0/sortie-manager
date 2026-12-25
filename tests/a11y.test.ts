import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { LOGIN_PAGE } from "../src/loginpage.ts";

// Guard WCAG 2.2 AA fixes against regressions with static source checks like viz.test.ts /
// alerts.test.ts. The harness lacks a DOM.

/** The page with the markup of the dialogs, which their modules add on first use. */
const html = ["web/index.html", "web/launch.ts", "web/profiles.ts", "web/doctor.ts", "web/dialog.ts"].map((f) => readFileSync(f, "utf8")).join("\n");
const css = readFileSync("web/style.css", "utf8");
const panelsCss = readFileSync("web/panels.css", "utf8");
const insightsCss = readFileSync("web/insights.css", "utf8");
/** The page: `app.ts`, and the preset row of its launch form, which loads with that form. */
/** The page script with what loads on demand for the launch form and the shared dialogs, whose functions sit one level deeper. */
const app = readFileSync("web/app.ts", "utf8") + ["launch-presets", "launch", "dialog"].map((m) => readFileSync(`web/${m}.ts`, "utf8").replace(/^ {2}/gm, "")).join("");
const insights = readFileSync("web/insights.ts", "utf8");
const dashboard = readFileSync("web/dashboard.ts", "utf8");
const disclosure = readFileSync("web/disclosure.ts", "utf8");
const alerts = readFileSync("web/alerts.ts", "utf8");
const term = readFileSync("web/term.ts", "utf8");
const desktop = readFileSync("web/desktop.ts", "utf8");
const panes = readFileSync("web/panes.ts", "utf8");
const shell = readFileSync("web/shell.css", "utf8");
const doctor = readFileSync("web/doctor.ts", "utf8");
const profiles = readFileSync("web/profiles.ts", "utf8");
const profileViews = readFileSync("web/profile-views.ts", "utf8");
const nomad = readFileSync("web/nomad.ts", "utf8");
const dom = readFileSync("web/dom.ts", "utf8");
const operations = readFileSync("web/operations.ts", "utf8");
const machine = readFileSync("web/machine.ts", "utf8");
const machineCss = readFileSync("web/machine.css", "utf8");
const telemetry = readFileSync("web/telemetry.ts", "utf8");
const artifacts = readFileSync("web/artifacts.ts", "utf8");
const lanes = readFileSync("web/lanes.ts", "utf8");
const potato = readFileSync("web/viz/potato.ts", "utf8");

test("every id the page script dereferences exists in index.html (launch dialog opened)", () => {
  expect(html).toContain('id="launch-attach-hint"');
  expect(app).toContain('syncLaunchCount');
  // syncLaunchCount throws when the hint is absent; openLaunch calls it before showModal.
  const open = app.slice(app.indexOf("async function openLaunch"), app.indexOf("function launchSpec"));
  expect(open).toContain("syncLaunchCount()");
  // showDialogRestoringFocus is the guarded showModal; the count sync must still precede it.
  expect(open.indexOf("syncLaunchCount()")).toBeLessThan(open.indexOf("showDialogRestoringFocus(dialog, opener)"));
});

test("every id a page module asks for is in index.html or made by a module", () => {
  const files = [...new Bun.Glob("web/**/*.ts").scanSync(".")].map((f) => [f, readFileSync(f, "utf8")] as const);
  const known = new Set([html, ...files.map(([, s]) => s)].flatMap((s) => [...s.matchAll(/\bid(?:="|: "|", "|\s*=\s*")([\w-]+)"/g)].map((m) => m[1])));
  let asked = 0;
  for (const [file, source] of files) for (const [, id] of source.matchAll(/(?:\$(?:<\w+>)?|\bbyId(?:<\w+>)?|\.getElementById)\("([\w-]+)"\)/g)) {
    asked++;
    expect(known.has(id), `${file} asks for #${id}`).toBe(true);
  }
  expect(asked).toBeGreaterThan(150);
});

test("attach checkbox is described by its hint only when several machines disable it", () => {
  // Static aria-describedby would narrate the hidden hint at count=1; syncLaunchCount
  // adds it when the hint shows, so a disabled control is never unexplained (WCAG 3.3.1).
  expect(html).toContain('id="launch-attach" checked>');
  expect(app).toContain('attach.setAttribute("aria-describedby", "launch-attach-hint")');
});

test("doctor results announce once via the status region, not a nested live list", () => {
  expect(html).not.toContain('id="doctor-checks" class="checks-list" aria-live=');
  expect(html).toContain('id="doctor-status" role="status"');
  expect(doctor).toContain('say(verdict(checks), "verdict", sorted.map(markOf));');
  // The bar repeats what the verdict says, so it stays silent.
  expect(readFileSync("web/dialog.ts", "utf8")).toContain('el("div", { className: "state-bar", "aria-hidden": "true" }');
  expect(doctor).not.toContain('"aria-hidden": "true" }, "checking"');
});

test("topology tip is display:none while hidden; the live region carries it", () => {
  expect(html).toContain('id="topo-tip" hidden>');
  expect(html).not.toContain('id="topo-tip" hidden aria-hidden');
  expect(css).toContain(".topo-tip[hidden] { display: none; }");
  expect(html).toContain('id="topo-live" role="status"');
});

test("topology keyboard: arrows, Home/End, Enter and Space select", () => {
  // The machines on the map are buttons, in both renderers: Enter and Space are the browser's. The keys run in tests/map.test.ts.
  expect(lanes).toContain('e.key === "Home"');
  expect(lanes).toContain('el("button", { type: "button", className: `spot ${m.lamp}`');
  expect(html).toContain("Home and End");
  expect(html).toContain("Enter or Space");
  expect(html).toContain("Enter or Space to select.\"");
  expect(lanes).toContain('e.key === "Escape"');
});

test("a11y round 2: dashboard headings, canvas hides, bulk busy, terminal exit", () => {
  // Card headings live in the one card owner (`web/disclosure.ts`); dashboard.ts no longer builds cards.
  expect(disclosure).toContain('el("h3", {}, title)');
  expect(disclosure).not.toContain('el("h4", {}, title)');
  expect(dashboard).not.toContain('el("h3", {}, title)');
  expect(app).toContain("hideCanvases");
  expect(app).toContain('setAttribute("aria-hidden", "true")');
  expect(app).toContain('aria-busy');
  expect(term).toContain("attachCustomKeyEventHandler");
  expect(html).toContain('id="fleet-live"');
  expect(html).toContain('aria-describedby="bulk-hint"');
  expect(app).toContain("setAttribute(\"aria-label\"");
});

test("rebuilt panels restore detached focus by data-focus-key", () => {
  expect(telemetry).toContain("refocus(held, processes)");
  expect(machine).toContain("refocus(focus, box)");
  expect(app).toContain("refocus(dashFocus");
  expect(app).toContain(`b.dataset.focusKey = \`end-\${pid}\``);
  expect(machine).toContain(`open.dataset.focusKey = \`commit-\${sha}\``);
});

test("cores expose meter value/text; missing stays n/a, never zero", () => {
  expect(telemetry).toContain('role: "meter"');
  expect(telemetry).toContain('"aria-valuemin": "0"');
  expect(telemetry).toContain('"aria-valuemax": "100"');
  // `formatPct(null)` is n/a, and no number stays from the sample before.
  expect(telemetry).toContain('core.setAttribute("aria-valuetext", formatPct(known))');
  expect(telemetry).toContain('if (known === null) core.removeAttribute("aria-valuenow");');
  expect(telemetry).not.toContain(`aria-label", \`core \${i}: \${pct(c)}\``);
});

test("filesystem bar has a text percent beside the decorative bar", () => {
  expect(telemetry).toContain("pctText(f.sizeKiB");
  expect(telemetry).toContain("visually-hidden");
});

test("dashboard state stack is one labelled image, not colour alone", () => {
  // Behavior in dashboard.test.ts: "a state bar holds one part for each state present".
  const instrument = readFileSync("web/instrument.ts", "utf8");
  expect(instrument).toContain('bar.setAttribute("role", "img")');
  expect(instrument).toContain("LAMP_NAME[l]");
});

test("commit buttons name the commit they show", () => {
  expect(machine).toContain(`\`Show commit \${sha}:`);
});

test("toasts have a dismiss button, and evicting a focused toast moves focus", () => {
  // A toast can offer the machine it is about, so dismissing has its own button.
  expect(alerts).toContain('const dismiss = el("button", { type: "button", className: "shut", "aria-label": "Dismiss notification" }, "Dismiss");');
  expect(alerts).not.toContain("t.tabIndex = -1;");
  expect(alerts).toContain("gone.contains(document.activeElement)");
});

test("tab arrows move focus only; activation stays on Enter/Space/click", () => {
  expect(term).toContain("Roving tabindex follows focus; activation stays");
  const keydown = term.slice(term.indexOf('tablist.addEventListener("keydown"'), term.indexOf("private fold"));
  expect(keydown).not.toContain("activate(next)");
  expect(keydown).toContain("sel.focus()");
  // Step from the focused tab, not the selected one, so repeated arrows keep moving.
  expect(keydown).toContain("closest<HTMLElement>(\"[id^='tab-']\")");
});

test("confirm dialog defaults to Cancel for destructive actions", () => {
  expect(html).toContain('id="confirm-cancel"');
  expect(app).toContain('(danger ? $("confirm-cancel") : ok).focus()');
});

test("doctor and profile errors re-announce and mark the field invalid", () => {
  expect(doctor).toMatch(/status\.textContent = "";\n\s*status\.className = tone;\n\s*status\.textContent = text;/);
  expect(profiles).toContain('nameEl.setAttribute("aria-invalid", "true")');
  expect(profiles).toContain('describeByStatus(nameEl, "profile-status")');
  // A refused preset name ties the status text to the field without clobbering an existing hint (WCAG 3.3.1).
  expect(app).toContain('describeByStatus(nameEl, "preset-status")');
});

test("pane splitters expose value text and large-step keys (WCAG 4.1.2)", () => {
  expect(panes).toContain('grip.setAttribute("aria-valuetext"');
  expect(panes).toContain('aria-valuetext');
  expect(panes).toContain('"PageDown"');
  expect(panes).toContain('"PageUp"');
});

test("desktop tools enable only while connected", () => {
  expect(desktop).toContain("setToolsEnabled(false)");
  expect(desktop).toContain("setToolsEnabled(true)");
});

test("dialogs and card grids reflow at 200% zoom", () => {
  expect(panelsCss).toContain("max-height: calc(100dvh - var(--top) - 1rem); overflow: hidden;");
  expect(panelsCss).toMatch(/\n\.dialog-body \{[^}]*overflow: auto;/);
  // With large text the heading and the actions would leave no room between them: the dialog scrolls whole.
  expect(panelsCss).toMatch(/@media \(max-height: 30rem\) \{\n {2}dialog\[open\] \{ display: block; overflow: auto; \}/);
  for (const width of ["12.5rem", "17.5rem", "30rem"]) expect(machineCss).toContain(`repeat(auto-fit, minmax(min(${width}, 100%), 1fr))`);
  // With large text a tile's 15rem were wider than the card, and the desktops wall widened the page.
  expect(readFileSync("web/insights.css", "utf8")).toMatch(/\n:where\(\.dashboard\) \.wall \{[^}]*minmax\(min\(15rem, 100%\), 1fr\)/);
  expect(css).not.toContain("box-shadow: inset 2px 0 0 Highlight");
});

test("wall toggle exposes expanded state", () => {
  const wall = readFileSync("web/wall.ts", "utf8");
  expect(wall).toContain('toggle.setAttribute("aria-expanded", "false")');
  expect(wall).toContain('b.setAttribute("aria-expanded", "false")');
});

test("bulk prerequisites are visible text, not title-only on disabled buttons", () => {
  expect(html).toContain('id="bulk-hint"');
  expect(html).toContain("Pull, Check and Update work on gauntlet machines");
  expect(html).toContain("Release works on any ticked machine");
});

test("desktop connect does not steal focus; failures use alert role", () => {
  expect(desktop).not.toContain("client.focus()");
  expect(desktop).toContain('refused.setAttribute("role", "alert")');
});

test("sign-in page announces through a live region without replacing body", () => {
  const loginpage = readFileSync("src/loginpage.ts", "utf8");
  expect(loginpage).toContain('role="status" aria-live="polite"');
  expect(loginpage).not.toContain("document.body.textContent");
});

test("contrast tokens clear 4.5:1 for text and 3:1 for UI (dim/idle/rule)", () => {
  const lum = (hex: string) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * defined(c[0]) + 0.7152 * defined(c[1]) + 0.0722 * defined(c[2]);
  };
  const cr = (a: string, b: string) => {
    const x = lum(a);
    const y = lum(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  const vars = new Map<string, string>();
  for (const m of css.matchAll(/(--[\w-]+):\s*(#[0-9a-fA-F]{6})/g)) vars.set(defined(m[1]), defined(m[2]).toLowerCase());
  for (const fg of ["--dim", "--text", "--cyan", "--green", "--amber", "--red", "--route"]) {
    for (const bg of ["--night", "--panel", "--panel-raised", "--selection"]) {
      expect(cr(defined(vars.get(fg)), defined(vars.get(bg))), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  }
  // idle/rule were below 4.5 for text and below 3:1 borders on raised surfaces.
  expect(cr(defined(vars.get("--idle")), defined(vars.get("--panel-raised")))).toBeGreaterThanOrEqual(4.5);
  expect(cr(defined(vars.get("--rule")), defined(vars.get("--panel-raised")))).toBeGreaterThanOrEqual(3);
  expect(cr(defined(vars.get("--rule")), defined(vars.get("--night")))).toBeGreaterThanOrEqual(4.5);
});

test("targets, disabled legibility, reflow and forced-colors rules are present", () => {
  expect(css).toContain("min-height: 1.5rem; min-width: 1.5rem;");
  expect(css).toContain("width: 1.5rem; height: 1.5rem; margin: 0 0 0 -0.25rem; flex: none; cursor: pointer;");
  expect(css).toContain('input[type="checkbox"]:is(:checked, :indeterminate)::before { background: var(--route); border-color: var(--route); }');
  expect(css).toContain('input[type="checkbox"]:indeterminate::after { width: 0.5rem; border-top: 2px solid var(--night); }'); // mixed is told by its dash
  expect(css).toContain('input[type="checkbox"]:is(:checked, :indeterminate)::after { border-color: HighlightText; }');
  expect(css).not.toContain("accent-color");
  expect(panelsCss).toContain(".xterm-accessibility {");
  // Disabled text must stay >=4.5:1: 0.55 opacity blends --dim to 2.90:1 on --panel (WCAG 1.4.3).
  expect(css).not.toContain("opacity: 0.55");
  expect(css).toContain(":is(button, input, select, textarea):disabled { cursor: not-allowed; color: var(--dim); border-color: var(--seam); background-color: var(--night); }");
  expect(panelsCss).toContain(".tab .close { width: 1.75rem; height: 1.75rem;");
  // The cross of every close button is drawn in the text color of dim labels, 8.3:1 on a dialog.
  expect(css).toMatch(/\.shut \{[^}]*width: 2\.25rem; height: 2\.25rem;[^}]*color: var\(--dim\);/);
  expect(css).toMatch(/\.shut::before, \.shut::after \{[^}]*border-top: 1\.75px solid;/);
  // The End button has no frame: its cross is a control mark, 28px to press and 44px on touch.
  expect(machineCss).toContain(".grid .close { border: 0; background: transparent; padding: 0; min-width: 1.75rem; min-height: 1.75rem; color: var(--dim); }");
  expect(machineCss).toContain(".grid .close { min-width: 2.75rem; min-height: 2.75rem; }");
  // Control borders must clear 3:1 on their surfaces (WCAG 1.4.11).
  expect(css).not.toContain("#536378");
  expect(css).toContain("@media (prefers-reduced-motion: reduce)");
  expect(css).toContain("@media (forced-colors: active)");
  expect(css).toContain("@media (max-width: 30rem)");
  // Focus in a terminal shows as a line along its top edge, which keeps a system color.
  expect(panelsCss).toContain(".dock:has(.pane:focus-within) .dock-bar { border-bottom-color: var(--amber); }");
  expect(panelsCss).toContain(".dock:has(.pane:focus-within) .dock-bar { border-bottom-color: Highlight; }");
});

test("a11y round 3: separator, slash guard, sort, meters, status, thumbnail, chart list", () => {
  expect(shell).toContain('.deck [aria-orientation="vertical"] { inset: 0 auto 0 100%; width: 1.5rem;');
  expect(shell).toContain('.deck [aria-orientation="horizontal"] { inset: 100% 0 auto; height: 1.5rem;');
  expect(panes).toContain("aria-valuenow");
  expect(panes).toContain("e.ctrlKey || e.metaKey");
  expect(profileViews).not.toContain('"none")');
  expect(profileViews).toContain("removeAttribute");
  expect(app).toContain("s.textContent === text");
  expect(desktop).toContain("screen.inert = true");
  // The dashboard's lists fold and grow in place; the one box that scrolls is a tab stop.
  expect(profileViews).toContain('{ className: reviews ? "board counts" : "board", tabIndex: 0, role: "region"');
  expect(css).not.toContain("#536378");
  expect(html).toContain('aria-describedby="bulk-hint">Release');
});

test("a11y round 4: no native confirm, sort names at creation, nomad poll silent, chart keyboard cursor", () => {
  // Native prompts cannot run inside a modal dialog without trapping focus behind it.
  expect(app).not.toMatch(/\bconfirm\(/);
  expect(profiles).not.toMatch(/\bconfirm\(/);
  expect(profiles).toContain('ask("Discard unsaved profile edits?"');
  // Sort buttons carry their accessible name before any click, not only after (WCAG 4.1.2).
  expect(profileViews).toContain('"aria-label": `Sort by ${label}`');
  // The 5s Nomad poll never writes the status region or identical rows (WCAG 4.1.3, 2.4.3).
  expect(nomad).toContain("if (!action && !polling) status.textContent");
  expect(nomad).toContain("if (next === shown) return;");
  expect(nomad).toContain("taskFocused");
  // Timeline chart: keyboard cursor with a focus-scoped live detail (WCAG 2.1.1).
  expect(insights).toContain("chart.tabIndex = 0");
  expect(insights).toContain('chart.addEventListener("keydown"');
  expect(insights).toContain('detail.setAttribute("role", "status")');
});

test("a11y round 5: GPU labels hidden, login viewport, no title-only state/render help", () => {
  // The figures of a scale repeat what the machines and the readouts say: they stay out of the reading order (WCAG 1.1.1).
  expect(lanes).toContain('el("span", { className: "scale", "aria-hidden": "true" }');
  expect(readFileSync("web/viz/trace.ts", "utf8")).toContain('axis.setAttribute("aria-hidden", "true")');
  // The sign-in page reflows and zooms like the app (WCAG 1.4.4/1.4.10).
  expect(LOGIN_PAGE).toContain("width=device-width, initial-scale=1");
  // State-chip and render-mode help is describedby text, not title-only hover (WCAG 1.3.1/4.1.2):
  // title never reaches keyboard or touch users, and screen readers inconsistently expose it.
  expect(html).not.toContain('title="The agent finished its turn');
  expect(html).not.toContain('title="Failed, or the provider refused');
  expect(html).not.toContain('title="3D map and charts');
  expect(html).not.toContain('title="Plain 2D map and charts');
  expect(html).toContain('aria-describedby="state-chip-hint"');
  expect(html).toContain('id="state-chip-hint"');
  expect(html).toContain('aria-describedby="render-mode-hint"');
  expect(html).toContain('id="render-mode-hint"');
  // Decorative lamps stay out of the tree; separator values carry units (WCAG 4.1.2).
  expect(readFileSync("web/lanes.ts", "utf8")).toContain('"aria-hidden": "true"');
  expect(readFileSync("web/profile-views.ts", "utf8")).toContain('"aria-hidden": "true"');
  // Exact valuetext, not the bare word "pixels" (a comment satisfies that):
  // the separator announces "… panel N pixels wide|tall" (WCAG 4.1.2).
  expect(readFileSync("web/panes.ts", "utf8")).toContain('`${name} panel ${now} pixels ${side ? "wide" : "tall"}`');
});

test("a11y round 6: dialog focus return, sort glyph hidden, separator dimension, login focus, steady lamps", () => {
  const dom = readFileSync("web/dom.ts", "utf8");
  // Every dialog opens through the guarded helpers, never a bare showModal after an await (WCAG 2.4.3).
  expect(dom).toContain("showDialogRestoringFocus");
  expect(dom).toContain("withRestoredFocus");
  for (const f of ["web/artifacts.ts", "web/history.ts", "web/resources.ts", "web/provisioning.ts", "web/nomad.ts"]) {
    expect(readFileSync(f, "utf8")).toContain("showDialogRestoringFocus");
    expect(readFileSync(f, "utf8")).not.toContain(".showModal()");
  }
  expect(app).toContain("withRestoredFocus(d, () =>");
  // The style sheet draws the sort direction from aria-sort: no glyph can join the name (WCAG 4.1.2).
  expect(profileViews).not.toMatch(/[↑↓↕]/);
  for (const way of ["ascending", "descending"]) expect(readFileSync("web/insights.css", "utf8")).toMatch(new RegExp(`th\\[aria-sort="${way}"\\] button::after \\{ clip-path:`));
  // Separator value text names its dimension, not a bare pixel count (WCAG 4.1.2).
  expect(panes).toContain('side ? "wide" : "tall"');
  // Sign-in Retry/link focus is visible, including forced colors (WCAG 2.4.7).
  expect(LOGIN_PAGE).toContain("a:focus-visible, button:focus-visible");
  expect(LOGIN_PAGE).toContain("forced-colors: active");
  // A state is told by the lamp's shape: nothing blinks (WCAG 1.4.1, 2.2.2).
  expect(css).not.toMatch(/\.lamp[^{]*\{[^}]*animation|@keyframes/);
  expect(css).toContain("@media (prefers-reduced-motion: reduce)");
});

test("a11y round 11: profile scan status, visible checking reason, single import stop, spelled-out shares", () => {
  // Profile-panel scan progress is a live status, not a bare span a screen reader
  // never announces (WCAG 4.1.3): the k0s/blender worker check landing is heard.
  expect(profileViews).toContain('{ className: "hint", role: "status" }');
  // The disabled worker-path filter names its reason in visible text tied by
  // describedby, not a hover-only title (WCAG 3.3.1/4.1.2): keyboard/touch users
  // landing on the disabled select hears why paths are not yet offered.
  expect(profileViews).not.toContain("filters.title");
  expect(profileViews).toContain('id: "worker-paths-checking"');
  expect(profileViews).toContain('aria-describedby", "worker-paths-checking"');
  expect(profileViews).toContain("Checking workers. Paths appear here when the check finishes.");
  // Import presets is one keyboard stop (the visible button), not the button plus an
  // invisible 1px stop with no ring (WCAG 2.1.1/2.4.7): the input leaves tab order.
  expect(app).toContain("presetImport.tabIndex = -1");
  expect(css).not.toContain("#preset-import:focus-visible");
  // Breakdown shares are names, not hover-only titles (WCAG 4.1.2): the button's
  // own aria-label already spells the percent for AT.
  expect(insights).not.toContain("button.title");
  // Worker row buttons carry no title duplicating the identity cell beside them.
  expect(profileViews).not.toContain("title: i.id");
});

test("a11y round 6: selection announced, scroll regions focusable, bulk gates reachable, headings unskipped", () => {
  expect(html).toContain('id="machine-hint" role="status"');
  expect(app).toContain('if (focusDetail) $("machine-title").focus()');
  expect(machine).toContain('"aria-label": "Machine output"');
  // Every machine fits on the map at any size of it: it has no scroll region to reach by keyboard.
  expect(readFileSync("web/branches.css", "utf8")).not.toMatch(/(?:#lanes|\.lane|\.topology)[^{}]*\{[^}]*overflow[^:]*:\s*(?:auto|scroll)/);
  expect(readFileSync("web/resources.ts", "utf8")).toContain('tabindex="0" role="region" aria-label="Resource readings for filtered machines"');
  expect(profileViews).toContain('"aria-label": "k0s network diagram"');
  expect(html).toContain('id="bulk-pull" aria-disabled="true"');
  expect(app).toContain('btn.setAttribute("aria-disabled", String(off))');
  expect(css).not.toContain("opacity: 0.55");
  expect(app).not.toContain('el("h4"');
  // The lanes panel reads the one lamp-name table (capitalized there): "Finished or unknown", not "Finished / unknown".
  expect(dashboard).toContain("Finished or unknown".toLowerCase());
  expect(dashboard).not.toContain("Finished / unknown");
  expect(readFileSync("web/lanes.ts", "utf8")).toContain("LAMP_NAME");
  expect(css).toContain("\n:focus-visible { outline: 2px solid var(--amber); outline-offset: 1px; }");
  expect(css + insightsCss).not.toMatch(/outline: (?:none|0)/);
});

test("a11y round 7: preset import button, wall inert, separator name, paseo hint, artifact region, summary target", () => {
  // Hidden file input behind a visible button: keyboard/touch users get a focusable
  // 24px+ control (WCAG 2.1.1, 2.5.8); the input keeps the same name via labelledby.
  expect(html).toContain('id="preset-import-button">Import<span class="visually-hidden"> presets</span></button>');
  expect(html).toContain('id="preset-import" class="visually-hidden"');
  expect(html).toContain('aria-labelledby="preset-import-button"');
  expect(html).not.toContain('id="preset-import" accept=".json,application/json" hidden>');
  expect(app).toContain("preset-import-button");
  // Wall thumbnails: inert alone removes noVNC's focusable canvas from tab order
  // and the AT tree; aria-hidden on top hid focusable content (WCAG 4.1.2).
  expect(readFileSync("web/wall.ts", "utf8")).toContain('{ className: "wall-screen", tabIndex: -1, inert: true }');
  // Separator name reads as a control, not a verb fragment (WCAG 4.1.2).
  expect(panes).toContain("panel resize");
  expect(panes).not.toContain("Resize " + "${" + "name}");
  // Paseo disabled reason is visible text tied by describedby, never title-only
  // (WCAG 4.1.2, 3.3.1): title is invisible to keyboard/touch and inconsistent in AT.
  const paseo = readFileSync("web/paseo.ts", "utf8");
  expect(paseo).toContain('id="paseo-connect-hint"');
  expect(paseo).toContain("The forward needs a running machine");
  expect(paseo).toContain('aria-describedby="paseo-connect-hint"');
  expect(paseo).not.toContain("connectBtn.title");
  // Artifact preview is a focusable labelled scroll region (WCAG 2.1.1).
  const artifacts = readFileSync("web/artifacts.ts", "utf8");
  expect(artifacts).toContain('id="artifact-preview" tabindex="0" role="region" aria-label="Artifact preview"');
  // Disclosure summaries meet the 24px target floor (WCAG 2.2 SC 2.5.8).
  expect(css).toContain("summary { cursor: pointer; min-height: 1.5rem;");
});

test("a11y round 8: dock initial state, coarse targets, text resize, splitter keys, selected name", () => {
  // Dock starts closed: aria-expanded and label match the pane it first opens (WCAG 4.1.2).
  expect(html).toContain('id="dock-toggle" aria-expanded="false" aria-controls="panes">Show terminals');
  // Coarse pointers get 44px targets at any viewport, not only narrow ones (WCAG 2.5.8/2.5.5).
  expect(css).toContain("@media (pointer: coarse)");
  expect(css).toContain(".fleet input[type=\"checkbox\"] { width: 2.75rem; min-width: 2.75rem; height: 2.75rem; min-height: 2.75rem; }");
  expect(LOGIN_PAGE).toContain("@media (pointer: coarse)");
  // Text-resize: fixed heights become minimums and clipped one-liners wrap (WCAG 1.4.4/1.4.12).
  expect(css).toContain(".fleet-list .row { display: flex; align-items: center; min-height: var(--row);");
  expect(css).toContain("position: relative; flex: 1; min-height: 4.75rem;");
  expect(machineCss).toContain("position: relative; min-height: 9.5rem;");
  expect(css).not.toContain("position: relative; height: 4.75rem;");
  // Links are not color-alone (WCAG 1.4.1).
  expect(css).toContain("a { text-decoration: underline;");
  // Splitter grips name their keys in the accessible name, not only in a hover title.
  expect(panes).toContain("Arrow keys resize, Home resets, End maximizes.");
  // Selected fleet card and filter-count announcement (WCAG 4.1.2/4.1.3).
  expect(app).toContain('if (i.id === selected) b.setAttribute("aria-current", "true")');
  expect(app).not.toContain("currently selected"); // in the name it would stay until the next poll
  expect(app).toContain("live.textContent !== countText");
});

test("a11y: stopped reason, bulk gates, group state, shortcut, desktop tools, sign-in retry", () => {
  const insights = readFileSync(new URL("../web/insights.ts", import.meta.url), "utf8");
  // What a stopped machine refuses says so (aria-disabled, still focusable) and carries its reason via the visible
  // list of troubles, not title alone (WCAG 3.3.1), and names the machine in the accessible name (WCAG 4.1.2),
  // never a title swap via dataset. The heading keeps saying which machine it is.
  expect(app).toContain('b.setAttribute("aria-describedby", refused ? "troubles machine-action-hint" : "machine-action-hint")');
  expect(app).toContain('b.ariaDisabled = refused ? "true" : null;');
  expect(app).toContain("const hintText = [i.repo, i.repo && i.branch, hubOf(i), i.id]");
  expect(app).toContain("ACTION_VERB");
  expect(app).not.toContain("dataset.liveTitle");
  // Bulk gates name the exact missing step in the hint the aria-disabled buttons describe.
  expect(app).toContain('"Tick machines first, then Pull."');
  expect(app).toContain('"Pull needs a ticked gauntlet machine."');
  expect(app).toContain('"Select all visible machines"');
  expect(app).toContain("visible selected");
  // Group glyph is visual; the state word is in the button name in every color mode (WCAG 4.1.2).
  expect(app).toContain('collapsed.has(name) ? "Collapsed: " : "Expanded: "');
  expect(css).not.toContain('content: "Collapsed: "');
  // Single-character shortcut is discoverable and never hijacks modified keystrokes (WCAG 2.1.4).
  expect(html).toContain('aria-keyshortcuts="/"');
  expect(app).toContain("if (e.altKey || e.ctrlKey || e.metaKey) return;");
  expect(panes).not.toContain('closest("input,textarea,select,dialog,.dock,button');
  // Pane toggles name their state; breakdown shares are names, not hover titles (WCAG 1.4.1/4.1.2).
  expect(panes).toContain("Hide");
  expect(panes).toContain(" panel");
  expect(insights).toContain("percent`");
  // Desktop disabled tools describe via the live note; connect clears its stale text (WCAG 4.1.2).
  expect(desktop).toContain('b.setAttribute("aria-describedby", note.id)');
  expect(desktop).toContain('note.textContent = "";');
  // Failed sign-in offers a labeled, focused Try again without scrolling its message away; the text is
  // larger than the app's body (WCAG 2.1.1/2.4.7).
  expect(LOGIN_PAGE).toContain('id="signin-retry" hidden>Try again');
  expect(LOGIN_PAGE).toContain("retryBtn.hidden = false; retryBtn.focus({ preventScroll: true });");
  expect(LOGIN_PAGE).toMatch(/body \{[^}]*font: 1\.0625rem\/1\.55 /);
  expect(LOGIN_PAGE).not.toMatch(/(?:^|\n)(?:p|#signin-status) \{[^}]*font-size/);
  // Headline and message are one announcement; the drawing is named once and nothing moves on request.
  expect(LOGIN_PAGE).toMatch(/role="status" aria-live="polite">\n<h1 id="signin-title">/);
  expect(LOGIN_PAGE).toContain('<svg role="img" aria-label="Sortie Manager"');
  expect(LOGIN_PAGE).toMatch(/prefers-reduced-motion: reduce\) \{ \.route \.pulse \{ display: none; \}/);
});

test("a11y round 9: machine action names, tab name, bulk hint, toast hold, desktop alt, remote lang", () => {
  expect(app).toContain("ACTION_VERB");
  expect(app).not.toContain("b.dataset.liveTitle");
  expect(term).not.toContain('select.setAttribute("aria-labelledby", `tab-${n}`)');
  expect(term).toContain('pane.setAttribute("aria-labelledby", `tab-${n}`)');
  expect(app).toContain('$("bulk-hint").textContent = `Pull, Check and Update work on gauntlet machines');
  expect(alerts).toContain("toastHold()");
  expect(alerts).toContain("prefers-reduced-motion");
  expect(desktop).toContain("no text alternative and are not announced");
  expect(app).toContain('lang: "und", dir: "auto"');
  expect(html).toContain('id="dock-title" class="dock-title">Terminals');
});

test("a11y round 10: bulk meter valuetext, history reflow, topology focus inside clipped host", () => {
  // Native <progress> stays native (WCAG 4.1.2): min/max/now/text kept in step by
  // app.ts so a bar-only reader hears "3 of 12", not a bare percent.
  expect(html).toContain('aria-valuetext="0 of 0"');
  expect(app).toContain('meter.setAttribute("aria-valuemax", String(targets.length))');
  // The history lanes are sized in rem: they grow with the text of the browser (WCAG 1.4.4).
  const historyCss = readFileSync("web/history.css", "utf8");
  expect(historyCss.match(/\.history-graph \{[^}]*\}/g)?.map((rule) => /(?<!-)height: ([^;]+);/.exec(rule)?.[1])).toEqual([expect.stringMatching(/rem$/), expect.stringMatching(/rem$/), expect.stringMatching(/rem$/)]);
  // The machines on the map stand edge to edge and the map clips: an outward ring would be cut off (WCAG 2.4.7).
  expect(readFileSync("web/branches.css", "utf8")).toContain("#lanes .spot:focus-visible { outline-offset: -2px; }");
  // Toasts pause on keyboard focus as well as hover (WCAG 2.1.1, 2.2.1).
  // Run in tests/alerts.test.ts.
  expect(alerts).toContain("hovered || focused");
});

test("a11y round 10: title help to describedby, select-all step, scroll rings, terminal exit", () => {
  expect(html).toContain('id="machine-action-hint"');
  expect(app).toContain('"troubles machine-action-hint"');
  expect(html).not.toContain('title="Open a terminal attached to the run"');
  expect(html).not.toContain('title="Stop the run, release the machine');
  expect(html).toContain('id="check-all" aria-describedby="bulk-selection-hint"');
  expect(html).toContain("Tick machines first, then use the bulk actions below the list.");
  expect(html).toContain('aria-describedby="profile-name-hint"');
  expect(html).toContain('id="terminal-hint"');
  expect(html).toContain("Shift plus Tab in a terminal to leave it");
});

test("a11y round 12: remote lang, no hover-only help, canvas hidden", () => {
  // Remote/log text carries lang und + dir auto via the shared helper (WCAG 3.1.2, 1.3.2).
  expect(dom).toContain('e.setAttribute("lang", "und")');
  expect(dom).toContain('e.setAttribute("dir", "auto")');
  expect(operations).toContain('remoteText(defined(document.getElementById("log-search-results")) as HTMLUListElement, "Log search results")');
  expect(operations).toContain('remoteText(el("strong", {}, action))');
  expect(operations).toContain("log-search-results");
  expect(artifacts).toContain('id="artifact-preview" tabindex="0" role="region" aria-label="Artifact preview" lang="und" dir="auto"');
  expect(nomad).toContain('remoteText($("nomad-rows"), "Nomad jobs")');
  expect(nomad).toContain('remoteText($<HTMLPreElement>("nomad-log-text"), "Allocation log")');
  expect(doctor).toContain('lang: "und", dir: "auto"');
  expect(lanes).toContain('el("strong", { lang: "und", dir: "auto" }, apart(name,');
  // Hover-only help removed: disabled reasons ride describedby, state rides the name (WCAG 3.3.1, 4.1.2).
  expect(desktop).not.toContain("b.title");
  expect(panes).not.toContain("Drag or use arrow keys");
  expect(app).not.toContain("pull.title =");
  expect(app).not.toContain("check.title =");
  expect(app).not.toContain("update.title =");
  expect(app).not.toContain("release.title =");
  // Potato canvases hidden from AT at creation (WCAG 1.1.1).
  expect(potato).toContain('c.setAttribute("aria-hidden", "true")');
});

test("a11y round 13: hidden grip leaves tab order, toast has no title", () => {
  // Hidden/compact separator: out of tab order and AT tree with its panel (WCAG 2.4.3/4.1.2).
  expect(panes).toContain("grip.tabIndex = gripHidden ? -1 : 0;");
  expect(panes).toContain('grip.setAttribute("aria-hidden", "true")');
  // Toast dismiss name rides aria-label only; a title tooltip duplicated it on hover (WCAG 4.1.2).
  expect(alerts).not.toMatch(/title[:=] ?"Dismiss/);
  expect(alerts).toContain('"aria-label": "Dismiss notification"');
});

test("a11y round 13: required marked in text, invalid marked on the field, progress valuetext, pulses pause", () => {
  // Required fields carry a named required word and a visible * (WCAG 3.3.2/1.4.1): native required
  // alone is announced by some AT but never shown, so required read as optional.
  expect(html).toContain('<label for="launch-dir">Checkout <span class="required-marker" aria-hidden="true">*</span><span class="visually-hidden">required</span>');
  expect(html).toContain('id="launch-dir-hint">Absolute path on this computer');
  expect(html).toContain('name="dir" id="launch-dir" required aria-describedby="launch-dir-hint"');
  expect(html).toContain('Required. Machines: 1 to 20.');
  // Invalid fields carry a structural mark (WCAG 1.4.1/3.3.1), not colour alone: the
  // save handlers already set aria-invalid + describedby; the ring makes it visible.
  expect(css).toContain('[aria-invalid="true"] { border-color: var(--red);');
  expect(panelsCss).toContain(".required-marker { color: var(--red);");
  // Profile progress bars spell "done of total" like the bulk meter (WCAG 4.1.2).
  expect(machine).toContain('bar.setAttribute("aria-valuetext", `${bar.getAttribute("aria-valuenow")} of ${bar.getAttribute("aria-valuemax")}`)');
  // The injected TTL hint is tied to its input (WCAG 3.3.2/4.1.2).
  const presets = readFileSync("web/presets.ts", "utf8");
  expect(presets).toContain('id="launch-ttl-hint"');
  expect(presets).toContain('aria-describedby="launch-ttl-hint"');
  // GPU route pulses pause on hover/focus, reduced-motion still (WCAG 2.2.2/2.3.3).
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("function pulsesPaused(host: HTMLElement)");
  expect(gpu).toContain("host.matches(\":hover\")");
  expect(gpu).toContain("const paused = still || pulsesPaused(host);");
  // Overflow buttons name what they control (WCAG 4.1.2).
  expect(insights).toContain("aria-controls");
  // The map folds nothing away; focus on a machine that leaves goes to the heading of its panel (WCAG 2.4.3, tests/map.test.ts).
  expect(lanes).toContain('refocus(inside, panel, document.getElementById("machine-title") ?? undefined);');
});

test("print turns every text and state token dark enough for white paper", () => {
  const print = /@media print \{\s*:root \{([^}]*)\}/.exec(readFileSync("web/shell.css", "utf8"))?.[1] ?? "";
  const lum = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * defined([0.2126, 0.7152, 0.0722][i]), 0);
  for (const [names, least] of [[["text", "dim", "cyan", "route", "amber", "red", "green", "idle"], 4.5], [["seam", "hair", "rule", "grid"], 3]] as const) {
    for (const name of names) expect(1.05 / (lum(new RegExp(`--${name}: (#[0-9a-f]{6});`).exec(print)?.[1] ?? "#ffffff") + 0.05), name).toBeGreaterThanOrEqual(least);
  }
});

test("a11y round 14: hair/grid 3:1, forced-colors progress edge, GPU canvas hidden at mount, terminal named, dialog first control", () => {
  const lum = (hex: string) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * defined(c[0]) + 0.7152 * defined(c[1]) + 0.0722 * defined(c[2]);
  };
  const cr = (a: string, b: string) => {
    const x = lum(a);
    const y = lum(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  const vars = new Map<string, string>();
  for (const m of css.matchAll(/(--[\w-]+):\s*(#[0-9a-fA-F]{6})/g)) if (!vars.has(defined(m[1]))) vars.set(defined(m[1]), defined(m[2]).toLowerCase());
  // Meaningful hairlines and chart gridlines clear the 3:1 non-text floor on
  // every plate they sit on (WCAG 1.4.11); the old #2c3830/#2a332a read ~1.4:1.
  for (const fg of ["--hair", "--grid", "--faint"]) {
    for (const bg of ["--night", "--panel", "--panel-raised", "--selection"]) {
      expect(cr(defined(vars.get(fg)), defined(vars.get(bg))), `${fg} on ${bg}`).toBeGreaterThanOrEqual(3);
    }
  }
  expect(vars.get("--hair")).toBe("#7c879f");
  expect(vars.get("--grid")).toBe("#808ba4");
  expect(css).toContain("@media (prefers-contrast: more)");
  expect(css).toContain("--hair: #929db5; --grid: #929db5;");
  // Forced-colors keeps the progress track edge (WCAG 1.4.11).
  expect(css).toContain(".js-progress-skin { border: 1px solid CanvasText; }");
  expect(css).toContain("  .stack, .progress, progress, .bar-meter { border: 1px solid CanvasText; }");
  expect(machineCss).toContain(".core::before { border: 1px solid CanvasText; }");
  const loginpage = readFileSync("src/loginpage.ts", "utf8");
  // The unlit route is the hair line, and the failed and waiting stops differ by shape, not color alone.
  expect(loginpage).toContain("stroke: #7c879f");
  expect(loginpage).toContain('<path class="bad-stop" fill="#ff8896"');
  expect(loginpage).toContain('<circle class="ask-stop"');
  expect(loginpage).not.toContain("#62766a");
  expect(loginpage).not.toContain("#2c3830");
  // The GPU bitmap is visual-only from mount, not only after publishViews sweeps (WCAG 1.1.1/4.1.2).
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain('r.domElement.setAttribute("aria-hidden", "true");');
  expect(gpu).toContain("r.domElement.tabIndex = -1;");
  // xterm's helper textarea names its machine (WCAG 4.1.2).
  expect(term).toContain("Terminal input for");
  expect(term).toContain(".xterm-helper-textarea");
  // Dialogs land initial focus on the first useful control (WCAG 2.4.3).
  expect(dom).toContain("export function focusDialogFirstControl");
  expect(dom).toContain("focusDialogFirstControl(dialog);");
});

test("a11y round 15: topology position, select-all count, search clear, lanes forced-colors", () => {
  // The focused button says which machine; its place in the map goes along ("3 of 12"):
  // without it AT could not tell a wrap from the end of the map (WCAG 4.1.3).
  expect(lanes).toMatch(/placed\.indexOf\(.*\) \+ 1\} of \$\{placed\.length\}/);
  // The select-all box is named with its count, not only the wrapping label text:
  // "mixed" alone carried no number and no total (WCAG 4.1.2).
  expect(app).toContain("Select all visible machines, ");
  // The search box's custom clear glyph is a bare pseudo-element with no name of
  // its own; its describedby hint names what it does (WCAG 4.1.2).
  expect(html).toContain("The clear button inside the search box only clears the text.");
  expect(css).toContain('#lanes button[aria-pressed="true"]');
  // The machines on the map carry aria-pressed; the forced-colors ring must
  // ride it too, not only the ring on the canvas (WCAG 1.4.11).
  expect(lanes).toContain('"aria-pressed": String(graph.selected === m.id)');
});

test("a11y round 16: scroll regions focusable, actions skip link, hint kept on error, 24px clear", () => {
  // Unfocusable scroll regions strand keyboard users (WCAG 2.1.1); the actions
  // skip link lands on a focusable section (2.4.1); overwriting aria-describedby
  // would drop the static field hint when an error is described (1.3.1).
  expect(html).toContain('href="#machine">Skip to machine actions');
  expect(html).toContain('id="machine" tabindex="-1"');
  expect(html).toContain('id="fleet" class="fleet-list" tabindex="0" aria-label="');
  expect(html).toContain('id="activity-list" class="activity-list" tabindex="0" aria-label="');
  // A role on a list replaces its list semantics, so its items are not counted or announced as a list (1.3.1).
  expect(html).not.toMatch(/<[uo]l\b[^>]*\srole=/);
  expect(html).toContain('class="hint" id="profile-name-hint"');
  expect(css).toContain("width: 1.5rem; height: 1.5rem; margin-left: 0.25rem;");
  expect(machine).toContain('el("ul", { className: "commits", tabIndex: 0, "aria-label": "Recent commits. Scrollable."');
  expect(app).not.toContain('title: "Show this commit');
});

test("a11y round 17: preset name error clears with other hints kept, paseo error announced, end-process title removed", () => {
  const paseo = readFileSync("web/paseo.ts", "utf8");
  expect(paseo).not.toContain("input.reportValidity()");
  expect(paseo).toContain('input.setAttribute("aria-invalid", "true")');
  expect(paseo).toContain('ids.add("paseo-status")');
  expect(paseo).toContain("input.focus()");
  expect(app).toContain('id !== "preset-status"');
  expect(app).not.toContain("with SIGTERM");
  expect(app).toContain('End ${comm}, pid ${pid}');
});

test("a11y round 17b: worker-row button names its destination", () => {
  expect(profileViews).toContain("Open machine");
  expect(profileViews).toContain("aria-label");
});

test("a11y round 18: profile name validated on click, end-process status names its control", () => {
  // Save/Delete are button clicks: the profile-name pattern never ran
  // natively, so a bad name round-tripped a server reject (marked only on save).
  expect(profiles).toContain("!nameEl.checkValidity()");
  expect(profiles).toContain("nameEl.validity.patternMismatch");
  expect(profiles).toContain("Profile name");
  expect(profiles).toContain("nameEl.focus();");
  // The end-process status names the control by its accessible name, never its
  // multiplication glyph, which AT never announces (4.1.2).
  expect(app).toContain("to end it.");
  expect(app).not.toContain("Press its ×");
});

test("a11y round 18: no interactive title duplicating its aria-label", () => {
  // title on a named control duplicates the accessible name on hover and is unavailable to keyboard/touch (WCAG 4.1.2).
  expect(app).not.toContain("b.title =");
  expect(lanes).not.toContain('className: "mini", title,');
  expect(lanes).toContain('"aria-label": `${title}');
  expect(profileViews).not.toContain('title: `Sort by');
  expect(profileViews).toContain('"aria-label":');
});

test("a long status line keeps its own lines and width", () => {
  // Squeezed to one line in the sidebar's column, its text covered the first machine.
  expect(css).toContain(".fleet > .status-line { flex: none; }");
  // One path or ref in an error made the whole page scroll sideways on a phone.
  expect(css).toMatch(/\n\.status-line \{[^}]*overflow-wrap: anywhere;/);
});

test("in forced colors a focused control that is also pressed or checked looks focused", () => {
  // Its state mark is an outline too and outranks the focus ring, so the two looked the same (WCAG 2.4.7).
  expect(css).toContain(':is(.state-chips, #lanes) button[aria-pressed="true"]:focus-visible { outline-width: 4px;');
  expect(readFileSync("web/branches.css", "utf8")).toContain(".render-mode label:has(:checked:focus-visible) { outline-width: 3px; }");
});

test("terminal tabs do not widen the page, nor a long name its confirm dialog", () => {
  // An auto column grew to the width of all the tabs, and the page cut off what lay right of the window.
  expect(css).toMatch(/\nbody \{[^}]*grid-template-columns: minmax\(0, 1fr\);/);
  // xterm sets the width of its screen reader copy inline and keeps the old one when only the columns change.
  expect(panelsCss).toMatch(/\n\.xterm-accessibility \{[^}]*max-width: 100%;/);
  // Machine names hold underscores, where a line does not break.
  expect(panelsCss).toMatch(/\n#confirm p \{[^}]*overflow-wrap: anywhere;/);
  expect(panelsCss).toMatch(/\ndialog h2 \{[^}]*overflow-wrap: anywhere;/);
});

test("keyboard focus in the machine panel is not under its sticky header, and the panel keeps some height", () => {
  // Tabbing scrolls a control into view, and without the padding the header counts as view (WCAG 2.4.11).
  // Up to 16rem of it: three rows of actions beside a wide sidebar and a long name. The rest is room for the control.
  expect(css).toMatch(/\n\.machine \{[^}]*scroll-padding-top: min\(16rem, 100% - 2\.5rem\);/);
  expect(css).toContain(".machine:has(#machine-body[hidden]) { scroll-padding-top: 3rem; }");
  // With a terminal open in a window at most 768 pixels high, a map of at least 18.75rem left the fleet summary nothing.
  expect(css).toContain("clamp(min(16rem, (100% - var(--dock, 0px)) * 0.5), (100% - var(--dock, 0px)) * 0.43, 26rem)");
  // A map someone has resized keeps 170px, and then the header alone was as tall as the machine's panel.
  const branches = readFileSync("web/branches.css", "utf8");
  const beside = ".deck:has(> .dock.open:not(.folded))";
  expect(branches).toContain(`@media (max-height: 48rem) {\n  ${beside} .machine { scroll-padding-top: 0; }\n  ${beside} .machine-head { position: static; }\n}`);
});

test("a text that names many machines or files does not push what is below it out of view", () => {
  // One warning per unreadable session file: ten took 565px. The machines Check updates names: 41 took 415px.
  // Machines out of reach in Resources and in a profile view: 41 took 565px and 791px.
  // The texts scroll instead; those above the machine list by keyboard in every browser (WCAG 2.1.1).
  expect(readFileSync("web/branches.css", "utf8")).toContain('#fleet-warnings, #bulk-status, #resources > .status-line, .readings > [role="status"] { max-height: 6rem; overflow: auto; }');
  expect(readFileSync("web/resources.ts", "utf8")).toContain('<p class="status-line" role="status"></p>');
  expect(readFileSync("web/profile-views.ts", "utf8")).toContain('className: "row readings" }, status, refresh)');
  expect(html).toContain('id="fleet-warnings" role="status" tabindex="0"');
  expect(html).toContain('id="bulk-status" role="status" tabindex="0"');
  // Without text a line is no tab stop and leaves no gap above the list.
  expect(css).toMatch(/\n\.fleet > \.status-line:empty, [^{]*\{ display: none; \}/);
});

test("a release of many machines shows its question, not only the end of the session list", () => {
  // The dialog opens on Cancel, below the text: with 120 sessions that scrolled the title and the warning out of view.
  expect(html).toContain('<p id="confirm-text"></p>');
  expect(readFileSync("web/branches.css", "utf8")).toContain("#confirm-text { max-height: 40dvh; overflow: auto; }");
});

test("focus rings are whole at the edges of what scrolls", () => {
  // A ring reaches 3px past its control. The machine panel cut the side off its name and buttons, and its sticky
  // header must cover the added strip. The list and its full-width entries have no room, so theirs lies inside.
  const branches = readFileSync("web/branches.css", "utf8");
  expect(branches).toContain("\n.machine, .machine-head { padding-inline: 3px; margin-inline: -3px; }");
  expect(branches).toContain("\n.machine, .fleet-list, #lanes { scroll-padding-bottom: 3px; }");
  // Sticky headings: what the keyboard scrolls to stops below them, not under them.
  expect(branches).toContain("\n.fleet-list .group ~ .row > * { scroll-margin-top: 2.25rem; }");
  expect(insightsCss).toContain("\n.dashboard .grid tbody button { scroll-margin-top: 2.25rem; }");
  expect(branches).toContain("\n.fleet-list:focus-visible, .activity-list button:focus-visible, .commits .sha:focus-visible { outline-offset: -2px; }");
});

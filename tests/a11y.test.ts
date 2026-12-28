import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { LOGIN_PAGE } from "../src/loginpage.ts";

// What the page needs for WCAG 2.2 AA, checked against its sources: these tests have no browser.

/** The page with the markup of the dialogs, which their modules add on first use. */
const html = ["web/index.html", "web/launch.ts", "web/profiles.ts", "web/doctor.ts", "web/dialog.ts"].map((f) => readFileSync(f, "utf8")).join("\n");
const css = readFileSync("web/style.css", "utf8");
const panelsCss = readFileSync("web/panels.css", "utf8");
const insightsCss = readFileSync("web/insights.css", "utf8");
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
const modules = [...new Bun.Glob("web/**/*.ts").scanSync(".")].map((f) => [f, readFileSync(f, "utf8")] as const);

const lum = (hex: string) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * defined(c[0]) + 0.7152 * defined(c[1]) + 0.0722 * defined(c[2]);
};
const cr = (a: string, b: string) => {
  const x = lum(a);
  const y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
/** The colors of `:root`: the first value of each, because `prefers-contrast` sets some of them again. */
const vars = new Map<string, string>();
for (const m of css.matchAll(/(--[\w-]+):\s*(#[0-9a-fA-F]{6})/g)) if (!vars.has(defined(m[1]))) vars.set(defined(m[1]), defined(m[2]).toLowerCase());

test("the launch form counts its machines before its dialog opens", () => {
  expect(html).toContain('id="launch-attach-hint"');
  // `syncLaunchCount` throws when the hint is missing.
  const open = app.slice(app.indexOf("async function openLaunch"), app.indexOf("function launchSpec"));
  expect(open).toContain("syncLaunchCount()");
  expect(open.indexOf("syncLaunchCount()")).toBeLessThan(open.indexOf("showDialogRestoringFocus(dialog, opener)"));
});

test("every id a page module asks for is in index.html or made by a module", () => {
  const known = new Set([html, ...modules.map(([, s]) => s)].flatMap((s) => [...s.matchAll(/\bid(?:="|: "|", "|\s*=\s*")([\w-]+)"/g)].map((m) => m[1])));
  let asked = 0;
  for (const [file, source] of modules) for (const [, id] of source.matchAll(/(?:\$(?:<\w+>)?|\bbyId(?:<\w+>)?|\.getElementById)\("([\w-]+)"\)/g)) {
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

test("the preflight verdict is announced once, by the status line and not by the list of checks", () => {
  expect(html).toContain('id="doctor-status" role="status"');
  expect(html).toContain('<ul id="doctor-checks" class="checks-list"></ul>');
  expect(doctor).toContain('say(verdict(checks), "verdict", sorted.map(markOf));');
  // The bar repeats what the verdict says, so it stays silent.
  expect(readFileSync("web/dialog.ts", "utf8")).toContain('el("div", { className: "state-bar", "aria-hidden": "true" }');
});

test("a hidden map tip is not drawn, and the map has a status line for screen readers", () => {
  expect(html).toContain('id="topo-tip" hidden>');
  expect(css).toContain(".topo-tip[hidden] { display: none; }");
  expect(html).toContain('id="topo-live" role="status"');
});

test("the machines on the map are buttons, and the map's label names its keys", () => {
  // Enter and Space are the browser's on a button. The other keys run in tests/map.test.ts.
  expect(lanes).toContain('el("button", { type: "button", className: `spot ${m.lamp}`');
  expect(lanes).toContain('e.key === "Home"');
  expect(lanes).toContain('e.key === "Escape"');
  expect(html).toContain("Home and End");
  expect(html).toContain("Enter or Space to select.\"");
});

test("the headings of the page and of each dialog skip no level", () => {
  for (const file of ["index.html", "launch.ts", "profiles.ts", "doctor.ts", "dialog.ts", "artifacts.ts", "history.ts", "resources.ts", "provisioning.ts", "nomad.ts"]) {
    // A dialog stands beside the page's h1, so its first heading is an h2.
    let last = file === "index.html" ? 0 : 1;
    const levels = [...readFileSync(`web/${file}`, "utf8").matchAll(/<h([1-6])\b/g)].map((m) => Number(m[1]));
    expect(levels.length, file).toBeGreaterThan(0);
    for (const level of levels) {
      expect(level, file).toBeLessThanOrEqual(last + 1);
      last = level;
    }
  }
  // A card of the dashboard stands under the h2 of the machine panel.
  expect(disclosure).toContain('el("h3", {}, title)');
});

test("the canvases are hidden from assistive technology and take no focus", () => {
  expect(app).toContain("  hideCanvases(topoHost);\n  hideCanvases(scopeHost);");
  // Both renderers hide theirs when they make it, before the page gets to it (WCAG 1.1.1, 4.1.2).
  expect(potato).toContain('el("canvas", { "aria-hidden": "true", tabIndex: -1 })');
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain('r.domElement.setAttribute("aria-hidden", "true");');
  expect(gpu).toContain("r.domElement.tabIndex = -1;");
});

test("a button whose action runs is marked busy", () => {
  expect(app).toContain('b.setAttribute("aria-busy", String(on))');
});

test("Shift+Tab leaves a terminal, and a hint says so", () => {
  expect(term).toMatch(/e\.key === "Tab" && e\.shiftKey\) \{\s+pane\.focus\(\);/);
  expect(html).toContain('id="terminal-hint"');
  expect(html).toContain("Shift plus Tab in a terminal to leave it");
});

test("a terminal, its tab and its panel have names", () => {
  // xterm's helper textarea names its machine (WCAG 4.1.2).
  expect(term).toContain("Terminal input for");
  expect(term).toContain(".xterm-helper-textarea");
  expect(term).toContain('"aria-labelledby": `tab-${n}`');
  // The tab's text is its name: some screen readers lose the name of an element that is labelled by itself.
  expect(term).not.toContain('select.setAttribute("aria-labelledby"');
  // The dock starts closed: its button says what the first press opens (WCAG 4.1.2).
  expect(html).toContain('id="dock-toggle" aria-expanded="false" aria-controls="panes">Show terminals');
  expect(html).toContain('id="dock-title" class="dock-title">Terminals');
});

test("a rebuilt panel gives the focus back by data-focus-key", () => {
  expect(telemetry).toContain("refocus(held, processes)");
  expect(machine).toContain("refocus(focus, box)");
  expect(app).toContain("refocus(dashFocus");
  expect(app).toContain(`b.dataset.focusKey = \`end-\${pid}\``);
  expect(machine).toContain(`open.dataset.focusKey = \`commit-\${sha}\``);
  // The map folds nothing away; focus on a machine that leaves goes to the heading of its panel (WCAG 2.4.3, tests/map.test.ts).
  expect(lanes).toContain('refocus(inside, panel, document.getElementById("machine-title") ?? undefined);');
});

test("each core is a meter, and one without a reading says n/a and has no value", () => {
  expect(telemetry).toContain('role: "meter"');
  expect(telemetry).toContain('"aria-valuemin": "0"');
  expect(telemetry).toContain('"aria-valuemax": "100"');
  // `formatPct(null)` is n/a, and no number stays from the sample before.
  expect(telemetry).toContain('core.setAttribute("aria-valuetext", formatPct(known))');
  expect(telemetry).toContain('if (known === null) core.removeAttribute("aria-valuenow");');
});

test("filesystem bar has a text percent beside the decorative bar", () => {
  expect(telemetry).toContain("const ratio = f.sizeKiB ? f.usedKiB / f.sizeKiB : Number.NaN;");
  expect(telemetry).toContain('el("span", { className: "visually-hidden" }, `${pctText(ratio)} `)');
});

test("dashboard state stack is one labelled image, not colour alone", () => {
  // Behavior in dashboard.test.ts: "a state bar holds one part for each state present".
  const instrument = readFileSync("web/instrument.ts", "utf8");
  expect(instrument).toContain('bar.setAttribute("role", "img")');
  expect(instrument).toContain("LAMP_NAME[l]");
});

test("a button that repeats on the page names what it acts on", () => {
  expect(machine).toContain(`\`Show commit \${sha}:`);
  expect(profileViews).toContain('"aria-label": `Open machine ${nameAndId(i)}`');
  expect(app).toContain('b.setAttribute("aria-label", `End ${comm}, pid ${pid}`)');
  // The status names the End button as a screen reader does, not by the cross drawn on it (WCAG 4.1.2).
  expect(app).toContain("Press End ${comm}, pid ${pid} to end it.");
  expect(app).toContain("const verb = ACTION_VERB[actName];");
  expect(lanes).toContain('"aria-label": `${title}');
  expect(insights).toContain("percent`");
  expect(insights).toContain("aria-controls");
});

test("toasts have a dismiss button, and evicting a focused toast moves focus", () => {
  // A toast can offer the machine it is about, so dismissing has its own button.
  expect(alerts).toContain('const dismiss = el("button", { type: "button", className: "shut", "aria-label": "Dismiss notification" }, "Dismiss");');
  expect(alerts).toContain("gone.contains(document.activeElement)");
});

test("a toast stays while it has the pointer or the focus, and for good under reduced motion", () => {
  // WCAG 2.1.1, 2.2.1. Run in tests/alerts.test.ts.
  expect(alerts).toContain("hovered || focused");
  expect(alerts).toContain("toastHold()");
  expect(alerts).toContain("prefers-reduced-motion");
});

test("arrow keys move the focus between terminal tabs and open none", () => {
  const keydown = term.slice(term.indexOf('tablist.addEventListener("keydown"'), term.indexOf("private fold"));
  expect(keydown).toContain("sel.focus()");
  expect(keydown).not.toContain("activate(");
  // Step from the focused tab, not the selected one, so repeated arrows keep moving.
  expect(keydown).toContain("closest<HTMLElement>(\"[id^='tab-']\")");
});

test("confirm dialog defaults to Cancel for destructive actions", () => {
  expect(html).toContain('id="confirm-cancel"');
  expect(app).toContain('(danger ? $("confirm-cancel") : ok).focus()');
});

test("the page asks in its own dialog, never with the browser's prompts", () => {
  // Native prompts cannot run inside a modal dialog without trapping focus behind it.
  for (const [file, source] of modules) expect(source, file).not.toMatch(/(?<![.\w])(?:confirm|alert|prompt)\(/);
  expect(profiles).toContain('ask("Discard unsaved profile edits?"');
});

test("doctor and profile errors re-announce and mark the field invalid", () => {
  expect(doctor).toMatch(/status\.textContent = "";\n\s*status\.className = tone;\n\s*status\.textContent = text;/);
  expect(profiles).toContain('nameEl.setAttribute("aria-invalid", "true")');
  expect(profiles).toContain('describeByStatus(nameEl, "profile-status")');
  // A refused preset name ties the status text to the field without clobbering an existing hint (WCAG 3.3.1).
  expect(app).toContain('describeByStatus(nameEl, "preset-status")');
  expect(app).toContain('id !== "preset-status"');
  // The same words twice are a change for a live region only when it was empty in between.
  expect(app).toContain('if (s.textContent === text) s.textContent = "";');
});

test("a refused profile name and Paseo port are named in the page and get the focus", () => {
  // Save and Delete are plain buttons, so the browser never runs the pattern of the name field by itself.
  expect(profiles).toContain("!nameEl.checkValidity()");
  expect(profiles).toContain("nameEl.validity.patternMismatch");
  expect(profiles).toContain("Profile name");
  expect(profiles).toContain("nameEl.focus();");
  // The bubble of reportValidity() is drawn by the browser and not read out.
  const paseo = readFileSync("web/paseo.ts", "utf8");
  expect(paseo).not.toMatch(/\w\.reportValidity\(\)/);
  expect(paseo).toContain('input.setAttribute("aria-invalid", "true")');
  expect(paseo).toContain('setDescribedBy(input, "paseo-status", true)');
  expect(paseo).toContain("input.focus()");
});

test("a splitter names its panel and keys, and says its size with the dimension", () => {
  expect(panes).toContain("panel resize. Arrow keys resize, Home resets, End maximizes.");
  expect(panes).toContain('grip.setAttribute("aria-valuenow", now)');
  expect(panes).toContain('grip.setAttribute("aria-valuetext", `${name} panel ${now} pixels ${side ? "wide" : "tall"}`)');
  expect(panes).toContain('"PageDown"');
  expect(panes).toContain('"PageUp"');
});

test("a splitter is 1.5rem wide to press, and leaves the tab order with its panel", () => {
  expect(shell).toContain('.deck [aria-orientation="vertical"] { inset: 0 auto 0 100%; width: 1.5rem;');
  expect(shell).toContain('.deck [aria-orientation="horizontal"] { inset: 100% 0 auto; height: 1.5rem;');
  // WCAG 2.4.3, 4.1.2.
  expect(panes).toContain("grip.tabIndex = gripHidden ? -1 : 0;");
  expect(panes).toContain('if (gripHidden) grip.setAttribute("aria-hidden", "true");');
});

test("the shortcut / is told, and leaves other key combinations and text fields alone", () => {
  // WCAG 2.1.4.
  expect(html).toContain('aria-keyshortcuts="/"');
  expect(app).toContain("if (e.altKey || e.ctrlKey || e.metaKey) return;");
  expect(panes).toContain("if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;");
  // With the focus on a button it still works.
  expect(panes).toContain('!e.target.closest("input,textarea,select,dialog,.dock,[contenteditable]")');
});

test("desktop tools enable only while connected", () => {
  expect(desktop).toContain("setToolsEnabled(false)");
  expect(desktop).toContain("setToolsEnabled(true)");
  // A disabled tool is described by the note about the connection, which is emptied once it stands (WCAG 4.1.2).
  expect(desktop).toContain('el("button", { type: "button", "aria-describedby": note.id, disabled: needsClient }, label)');
  expect(desktop).toContain('note.textContent = "";');
});

test("a desktop that connects takes no focus, and its failures are alerts", () => {
  const connected = desktop.slice(desktop.indexOf('client.addEventListener("connect"'), desktop.indexOf('client.addEventListener("credentialsrequired"'));
  expect(connected).toContain("setToolsEnabled(true)");
  expect(connected).not.toContain(".focus(");
  expect(desktop).toContain('const refused = el("span", { className: "hint", role: "alert" });');
});

test("a desktop says that its picture is not read out, and a preview takes no focus", () => {
  expect(desktop).toContain("no text alternative and are not announced");
  // inert alone takes noVNC's focusable canvas out of the tab order and the accessibility tree.
  // aria-hidden on top would hide focusable content (WCAG 4.1.2).
  expect(desktop).toContain("screen.inert = true");
  expect(readFileSync("web/wall.ts", "utf8")).toContain('{ className: "wall-screen", tabIndex: -1, inert: true }');
});

test("dialogs and card grids reflow at 200% zoom", () => {
  expect(panelsCss).toContain("max-height: calc(100dvh - var(--top) - 1rem); overflow: hidden;");
  expect(panelsCss).toMatch(/\n\.dialog-body \{[^}]*overflow: auto;/);
  // With large text the heading and the actions would leave no room between them: the dialog scrolls whole.
  expect(panelsCss).toMatch(/@media \(max-height: 30rem\) \{\n {2}dialog\[open\] \{ display: block; overflow: auto; \}/);
  for (const width of ["12.5rem", "17.5rem", "30rem"]) expect(machineCss).toContain(`repeat(auto-fit, minmax(min(${width}, 100%), 1fr))`);
  // With large text, 15rem can be wider than the card: a tile that wide would widen the page.
  expect(insightsCss).toMatch(/\n:where\(\.dashboard\) \.wall \{[^}]*minmax\(min\(15rem, 100%\), 1fr\)/);
});

test("rows, charts and panels grow with the text of the browser", () => {
  // Heights are minimums, or in rem (WCAG 1.4.4, 1.4.12).
  expect(css).toContain(".fleet-list .row { display: flex; align-items: center; min-height: var(--row);");
  expect(css).toContain("position: relative; flex: 1; min-height: 4.75rem;");
  expect(machineCss).toContain("position: relative; min-height: 9.5rem;");
  const historyCss = readFileSync("web/history.css", "utf8");
  expect(historyCss.match(/\.history-graph \{[^}]*\}/g)?.map((rule) => /(?<!-)height: ([^;]+);/.exec(rule)?.[1])).toEqual([expect.stringMatching(/rem$/), expect.stringMatching(/rem$/), expect.stringMatching(/rem$/)]);
});

test("wall toggle exposes expanded state", () => {
  const wall = readFileSync("web/wall.ts", "utf8");
  expect(wall).toContain('toggle.setAttribute("aria-expanded", "false")');
  expect(wall).toContain('b.setAttribute("aria-expanded", "false")');
});

test("a bulk action that cannot run stays reachable and says in text what it needs", () => {
  expect(html).toContain('id="bulk-pull" aria-disabled="true"');
  expect(app).toContain('btn.setAttribute("aria-disabled", String(off))');
  expect(html).toContain('aria-describedby="bulk-hint">Release');
  expect(html).toContain('id="bulk-hint"');
  expect(html).toContain("Pull, Check and Update work on gauntlet machines");
  expect(html).toContain("Release works on any ticked machine");
  expect(app).toContain('$("bulk-hint").textContent = `Pull, Check and Update work on gauntlet machines');
  expect(app).toContain('"Tick machines first, then Pull."');
  expect(app).toContain('"Pull needs a ticked gauntlet machine."');
});

test("the box that ticks every visible machine says how many are ticked", () => {
  // "mixed" alone has no number and no total (WCAG 4.1.2).
  expect(app).toContain("`Select all visible machines, ${selection}`");
  expect(app).toContain('"Select all visible machines"');
  expect(app).toContain("visible selected");
  expect(html).toContain('id="check-all" aria-describedby="bulk-selection-hint"');
  expect(html).toContain("Tick machines first, then use the bulk actions below the list.");
});

test("a progress bar says how many of how many are done, not only a percentage", () => {
  // The native <progress> gets the values as attributes too (WCAG 4.1.2).
  expect(html).toContain('aria-valuetext="0 of 0"');
  expect(app).toContain('meter.setAttribute("aria-valuemax", String(targets.length))');
  expect(machine).toContain('bar.setAttribute("aria-valuetext", `${bar.getAttribute("aria-valuenow")} of ${bar.getAttribute("aria-valuemax")}`)');
});

test("sign-in page announces through a live region without replacing body", () => {
  expect(LOGIN_PAGE).toContain('role="status" aria-live="polite"');
  expect(LOGIN_PAGE).not.toMatch(/document\.(?:body|write)/);
  // Headline and message are one announcement.
  expect(LOGIN_PAGE).toMatch(/role="status" aria-live="polite">\n<h1 id="signin-title">/);
});

test("a failed sign-in offers a focused Try again and leaves its message in view", () => {
  // WCAG 2.1.1, 2.4.7.
  expect(LOGIN_PAGE).toContain('id="signin-retry" hidden>Try again');
  expect(LOGIN_PAGE).toContain("retryBtn.hidden = false; retryBtn.focus({ preventScroll: true });");
  expect(LOGIN_PAGE).toContain("a:focus-visible, button:focus-visible");
  expect(LOGIN_PAGE).toContain("forced-colors: active");
});

test("the sign-in page zooms, and its text is larger than the page's", () => {
  // WCAG 1.4.4, 1.4.10.
  expect(LOGIN_PAGE).toContain("width=device-width, initial-scale=1");
  expect(LOGIN_PAGE).toMatch(/body \{[^}]*font: 1\.0625rem\/1\.55 /);
  expect(LOGIN_PAGE).not.toMatch(/(?:^|\n)(?:p|#signin-status) \{[^}]*font-size/);
  expect(LOGIN_PAGE).toContain("@media (pointer: coarse)");
});

test("the drawing of the sign-in page has one name, tells its states by shape and stands still on request", () => {
  expect(LOGIN_PAGE).toContain('<svg role="img" aria-label="Sortie Manager"');
  expect(LOGIN_PAGE).toMatch(/prefers-reduced-motion: reduce\) \{ \.route \.pulse \{ display: none; \}/);
  // The unlit route has the color of the hair lines. The failed and the waiting stop differ by shape, not by color alone.
  expect(LOGIN_PAGE).toContain("stroke: #7c879f");
  expect(LOGIN_PAGE).toContain('<path class="bad-stop" fill="#ff8896"');
  expect(LOGIN_PAGE).toContain('<circle class="ask-stop"');
});

test("text colors reach 4.5:1 and control borders 3:1 on every surface", () => {
  for (const fg of ["--dim", "--text", "--cyan", "--green", "--amber", "--red", "--route"]) {
    for (const bg of ["--night", "--panel", "--panel-raised", "--selection"]) {
      expect(cr(defined(vars.get(fg)), defined(vars.get(bg))), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  }
  // Selected text takes one of these pairs instead of the browser's own colors.
  expect(css).toContain("::selection { background: var(--selection); color: var(--text); }");
  expect(cr(defined(vars.get("--idle")), defined(vars.get("--panel-raised")))).toBeGreaterThanOrEqual(4.5);
  expect(cr(defined(vars.get("--rule")), defined(vars.get("--panel-raised")))).toBeGreaterThanOrEqual(3);
  expect(cr(defined(vars.get("--rule")), defined(vars.get("--night")))).toBeGreaterThanOrEqual(4.5);
});

test("hair lines and chart grid lines reach 3:1 on every surface, and more with prefers-contrast", () => {
  // WCAG 1.4.11.
  for (const fg of ["--hair", "--grid", "--faint"]) {
    for (const bg of ["--night", "--panel", "--panel-raised", "--selection"]) {
      expect(cr(defined(vars.get(fg)), defined(vars.get(bg))), `${fg} on ${bg}`).toBeGreaterThanOrEqual(3);
    }
  }
  expect(vars.get("--hair")).toBe("#7c879f");
  expect(vars.get("--grid")).toBe("#808ba4");
  expect(css).toContain("@media (prefers-contrast: more)");
  expect(css).toContain("--hair: #929db5; --grid: #929db5;");
});

test("a tick box is 1.5rem to press, and its marks are drawn in system colors too", () => {
  expect(css).toContain("width: 1.5rem; height: 1.5rem; margin: 0 0 0 -0.25rem; flex: none; cursor: pointer;");
  expect(css).toContain('input[type="checkbox"]:is(:checked, :indeterminate)::before { background: var(--route); border-color: var(--route); }');
  expect(css).toContain('input[type="checkbox"]:indeterminate::after { width: 0.5rem; border-top: 2px solid var(--night); }'); // mixed is told by its dash
  expect(css).toContain('input[type="checkbox"]:is(:checked, :indeterminate)::after { border-color: HighlightText; }');
});

test("the text of a disabled control stays readable", () => {
  // --dim at 0.55 opacity is 2.90:1 on --panel (WCAG 1.4.3).
  expect(css).toContain(":is(button, input, select, textarea):disabled { cursor: not-allowed; color: var(--dim); border-color: var(--seam); background-color: var(--night); }");
  expect(css).not.toMatch(/:disabled[^{]*\{[^}]*opacity/);
});

test("buttons, close buttons and summaries are large enough to press, and larger on touch", () => {
  // WCAG 2.5.8, 2.5.5.
  expect(css).toContain("min-height: 1.5rem; min-width: 1.5rem;");
  expect(css).toContain("summary { cursor: pointer; min-height: 1.5rem;");
  expect(css).toContain("width: 1.5rem; height: 1.5rem; margin-left: 0.25rem;"); // the cross of the search box
  expect(panelsCss).toContain(".tab .close { width: 1.75rem; height: 1.75rem;");
  // The cross of every close button is drawn in the text color of dim labels, 8.3:1 on a dialog.
  expect(css).toMatch(/\.shut \{[^}]*width: 2\.25rem; height: 2\.25rem;[^}]*color: var\(--dim\);/);
  expect(css).toMatch(/\.shut::before, \.shut::after \{[^}]*border-top: 1\.75px solid;/);
  // The End button has no frame: its cross is a control mark, 28px to press and 44px on touch.
  expect(machineCss).toContain(".grid .close { border: 0; margin: 0 -0.5625rem 0 0; background: transparent; padding: 0; min-width: 1.75rem; min-height: 1.75rem; display: inline-grid; place-items: center; vertical-align: top; color: var(--dim); }");
  expect(machineCss).toContain(".grid .close { min-width: 2.75rem; min-height: 2.75rem; margin-inline: -0.5rem -1.0625rem; }");
  // Footer buttons and the sort buttons of a dialog have heights of their own, which the plain rule for its buttons does not reach.
  expect(panelsCss).toContain("dialog button, dialog :is(.dialog-foot > button, .empty button), dialog .readings thead button, dialog .presets > label > select { min-height: var(--field); }");
  expect(machineCss).toContain("#paseo-controls :is(input, button), #log-search-form :is(input, select, button) { min-height: 2.75rem; }");
  // The Windows 2000 theme sets narrower buttons, so it needs the touch sizes once more.
  const win2k = readFileSync("web/win2k.css", "utf8");
  expect(win2k).toContain('.bar [aria-label="Layout"] button { min-width: 2.75rem; }');
  expect(win2k).toContain(".dialog-head .shut { width: 2.75rem; height: 2.75rem; }");
  expect(win2k).toContain("#processes .close { min-width: 2.75rem; min-height: 2.75rem;");
  // 44px on a coarse pointer at any width of the window, not only on narrow ones.
  expect(css).toContain("@media (pointer: coarse)");
  expect(css).toContain(".fleet input[type=\"checkbox\"] { width: 2.75rem; min-width: 2.75rem; height: 2.75rem; min-height: 2.75rem;");
});

test("the page has rules for reduced motion, forced colors and narrow windows", () => {
  expect(css).toContain("@media (prefers-reduced-motion: reduce)");
  expect(css).toContain("@media (forced-colors: active)");
  expect(css).toContain("@media (max-width: 30rem)");
});

test("forced colors keep the edge of a bar and draw no mark as a shadow", () => {
  // WCAG 1.4.11.
  expect(css).toContain(".js-progress-skin { border: 1px solid CanvasText; }");
  expect(css).toContain("  .stack, .progress, progress, .bar-meter { border: 1px solid CanvasText; }");
  expect(machineCss).toContain(".core::before { border: 1px solid CanvasText; }");
  // The browser drops every box-shadow there.
  for (const sheet of new Bun.Glob("web/*.css").scanSync(".")) expect(readFileSync(sheet, "utf8"), sheet).not.toMatch(/box-shadow:[^;}]*Highlight/);
});

test("focus is always drawn, with a line along the top edge of a terminal", () => {
  expect(css).toContain("\n:focus-visible { outline: 2px solid var(--amber); outline-offset: 1px; }");
  expect(css + insightsCss).not.toMatch(/outline: (?:none|0)/);
  expect(panelsCss).toContain(".xterm-accessibility {");
  expect(panelsCss).toContain(".dock:has(.pane:focus-within) .dock-bar { border-bottom-color: var(--amber); }");
  expect(panelsCss).toContain(".dock:has(.pane:focus-within) .dock-bar { border-bottom-color: Highlight; }");
  // A machine button is as tall as its row, and the list clips at the first one: the row draws the ring, inside itself.
  expect(readFileSync("web/branches.css", "utf8")).toContain(".fleet-list .pick:focus-visible { outline: 0; }\n.fleet-list .row:has(.pick:focus-visible) { outline: 2px solid var(--amber); outline-offset: -2px; }");
  expect(readFileSync("web/branches.css", "utf8")).toContain(".fleet-list .row:has(.pick:focus-visible) { outline: 4px solid Highlight; outline-offset: -4px; }");
  // A resize handle is an unseen strip across both panels: the seam lights up instead, except where a background shows no color.
  expect(shell).toMatch(/@media \(forced-colors: none\) \{\s*\.deck \[role="separator"\]:focus-visible \{ outline: 0; color: var\(--amber\); \}/);
  // The 44px target of a tick box starts at the edge of its panel.
  expect(shell).toContain(".fleet input[type=\"checkbox\"] { border-radius: 0.75rem; outline-offset: -0.5rem; }");
  // Scrolled content of a dialog clips a ring outside it, and so do the session picks of History without room beside them.
  expect(panelsCss).toContain("dialog [role=\"region\"]:focus-visible { outline-offset: -2px; }");
  expect(readFileSync("web/history.css", "utf8")).toContain("margin: 0.125rem 0 0 -0.4375rem; padding: 0.125rem 0 0.125rem 0.4375rem;");
  // The machines on the map stand edge to edge, and their marks and names start at the edge: the ring stands off them and stops short of the next mark (WCAG 2.4.7).
  expect(readFileSync("web/branches.css", "utf8")).toContain("#lanes .spot:focus-visible { outline: 0; overflow: visible; }\n#lanes .spot:focus-visible::before { content: \"\"; position: absolute; inset: 1px 6px -2px -5px; border: 2px solid var(--amber);");
  // Column headings and commit hashes have room between their words and a ring inside them.
  expect(panelsCss).toMatch(/dialog \.readings thead button \{[^}]*margin-inline: -0\.375rem; padding: 0 0\.375rem;/);
  expect(insightsCss).toMatch(/\.grid th button \{[^}]*margin-inline: -0\.375rem; padding: 0 0\.375rem;/);
  expect(machineCss).toMatch(/\.commits \.sha \{[^}]*margin-inline: -0\.375rem; padding: 0\.25rem 0\.375rem;/);
  // Windows 2000 hides focus marks until the keyboard is used; the native sheet of the theme draws them after a click too.
  const win2k = readFileSync("web/win2k.css", "utf8");
  expect(win2k).toContain(':where([data-theme="win2k"] button:focus:not(:focus-visible)) { outline: 0; }');
  expect(win2k).toContain('[data-theme="win2k"] label:has(> input:focus-visible)::after { content: none; }');
});

test("what scrolls is a tab stop with a name", () => {
  // Without one, the keyboard cannot reach what lies below the edge (WCAG 2.1.1).
  expect(profileViews).toContain('{ className: reviews ? "board counts" : "board", tabIndex: 0, role: "region"');
  expect(readFileSync("web/resources.ts", "utf8")).toContain('tabindex="0" role="region" aria-label="Resource readings of the listed machines"');
  expect(machine).toContain('{ tabIndex: 0, role: "region", "aria-label": "Machine output"');
  expect(machine).toContain('el("ul", { className: "commits", tabIndex: 0, "aria-label": "Recent commits. Scrollable."');
  expect(html).toContain('id="fleet" class="fleet-list" tabindex="0" aria-label="');
  expect(html).toContain('id="activity-list" class="activity-list" tabindex="0" aria-label="');
  // A role on a list replaces its list semantics, so its items are not counted or announced as a list (1.3.1).
  expect(html).not.toMatch(/<[uo]l\b[^>]*\srole=/);
  // Every machine fits on the map at any size of it: it has no scroll region to reach by keyboard.
  expect(readFileSync("web/branches.css", "utf8")).not.toMatch(/(?:#lanes|\.lane|\.topology)[^{}]*\{[^}]*overflow[^:]*:\s*(?:auto|scroll)/);
});

test("a sort heading says what it sorts by, and its arrow is drawn by the style sheet", () => {
  // The name is there before the first click (WCAG 4.1.2). A glyph in the text would join it.
  expect(profileViews).toContain('"aria-label": `Sort by ${label}`');
  expect(profileViews).toContain('else h.cell.removeAttribute("aria-sort");');
  expect(profileViews).not.toMatch(/[↑↓↕]/);
  for (const way of ["ascending", "descending"]) expect(insightsCss).toMatch(new RegExp(`th\\[aria-sort="${way}"\\] button::after \\{ clip-path:`));
});

test("a Nomad poll writes neither the status line nor rows that did not change", () => {
  // The poll runs every 5 s (WCAG 4.1.3, 2.4.3).
  expect(nomad).toContain("if (!action && !polling) status.textContent");
  expect(nomad).toContain("if (next === shown) return;");
  expect(nomad).toContain("taskFocused");
});

test("the keyboard moves the cursor of the chart of session starts, and the line beside it is read out", () => {
  // WCAG 2.1.1.
  expect(insights).toContain("chart.tabIndex = 0");
  expect(insights).toContain("bindSliderKeys(chart,");
  expect(readFileSync("web/instrument.ts", "utf8")).toContain('target.addEventListener("keydown"');
  expect(insights).toContain('detail.setAttribute("role", "status")');
});

test("the scales of the charts and the lamps are not read out", () => {
  // They repeat what the machines and the readouts say (WCAG 1.1.1).
  expect(lanes).toContain('el("span", { className: "scale", "aria-hidden": "true" }');
  expect(readFileSync("web/viz/trace.ts", "utf8")).toContain('el("div", { className: "scope-axis", "aria-hidden": "true" }');
  expect(profileViews).toContain('el("span", { className: `lamp ${lamp}`, "aria-hidden": "true" })');
});

test("help for a control is text it is described by, not only a hover title", () => {
  // A title never reaches keyboard or touch users, and screen readers differ on it (WCAG 1.3.1, 3.3.1, 4.1.2).
  // The one title in the markup repeats the name of a button that has only an icon.
  expect([...html.matchAll(/ title="([^"]*)"/g)].map((m) => m[1])).toEqual(["Refresh fleet"]);
  for (const [file, source] of modules) {
    expect(source, file).not.toMatch(/el\("(?:button|select|input|a|summary)", \{[^\n]*?\btitle\s*[,:}]/);
    expect(source, file).not.toMatch(/\b(?:b|btn|button|\w+Btn|filters|pull|check|update|release)\.title\b/);
  }
  expect(html).toContain('aria-describedby="state-chip-hint"');
  expect(html).toContain('id="state-chip-hint"');
  expect(html).toContain('aria-describedby="render-mode-hint"');
  expect(html).toContain('id="render-mode-hint"');
  expect(profileViews).toContain('id: "worker-paths-checking"');
  expect(profileViews).toContain('aria-describedby", "worker-paths-checking"');
  expect(profileViews).toContain("Checking workers. This filter opens when the check finishes.");
  const paseo = readFileSync("web/paseo.ts", "utf8");
  expect(paseo).toContain('id="paseo-connect-hint"');
  expect(paseo).toContain("The forward needs a running machine");
  expect(paseo).toContain('aria-describedby="paseo-connect-hint"');
  // The cross that clears the search box is a pseudo-element without a name.
  expect(html).toContain("The clear button inside the search box only clears the text.");
});

test("every dialog opens through the helpers that give the focus back", () => {
  // They also put the first focus on the first useful control (WCAG 2.4.3).
  expect(dom).toContain("export function focusDialogFirstControl");
  expect(dom).toContain("focusDialogFirstControl(dialog);");
  for (const [file, source] of modules) if (!/web\/(?:dom|dialog)\.ts$/.test(file)) expect(source, file).not.toContain(".showModal(");
  for (const f of ["artifacts", "history", "resources", "provisioning", "nomad", "doctor", "launch", "profiles"]) {
    expect(readFileSync(`web/${f}.ts`, "utf8"), f).toContain("showDialogRestoringFocus(dialog, opener)");
  }
  expect(app).toContain("withRestoredFocus(d, () =>");
});

test("a state is told by the lamp's shape and its name, and nothing blinks", () => {
  // WCAG 1.4.1, 2.2.2.
  expect(css).not.toMatch(/\.lamp[^{]*\{[^}]*animation|@keyframes/);
  // The map takes the names from the one table and capitalizes them.
  expect(dashboard).toContain('caution: "finished or unknown"');
  expect(lanes).toContain("LAMP_NAME");
  // A folded group says so in the name of its button, in every color mode (WCAG 4.1.2).
  expect(app).toContain('collapsed.has(name) ? "Collapsed: " : "Expanded: "');
});

test("the progress of a profile scan is a status line", () => {
  // Otherwise nobody hears that the check of the k0s and blender workers has ended (WCAG 4.1.3).
  expect(profileViews).toContain('{ className: "hint", role: "status" }');
});

test("importing presets is one tab stop, a visible button", () => {
  // The file input behind it has the button's name and leaves the tab order: it would be a stop without a ring (WCAG 2.1.1, 2.4.7, 2.5.8).
  expect(html).toContain('id="preset-import-button">Import<span class="visually-hidden"> presets</span></button>');
  expect(html).toContain('id="preset-import" class="visually-hidden"');
  expect(html).toContain('aria-labelledby="preset-import-button"');
  expect(app).toContain('$("preset-import-button").addEventListener("click"');
  expect(app).toContain("presetImport.tabIndex = -1");
});

test("the open machine is announced, and the focus goes to its heading when the pick asks for it", () => {
  expect(html).toContain('id="machine-hint" role="status"');
  expect(app).toContain('if (focusDetail) $("machine-title").focus()');
  // WCAG 4.1.2, 4.1.3.
  expect(app).toContain('if (i.id === selected) b.setAttribute("aria-current", "true")');
  expect(html).toContain('id="fleet-live"');
  expect(app).toContain("live.textContent !== countText");
});

test("a link is underlined, not told by its color alone", () => {
  // WCAG 1.4.1.
  expect(css).toContain("a { text-decoration: underline;");
});

test("what a stopped machine refuses stays focusable and is described by the reason", () => {
  // The visible list of troubles has the reason, and the heading keeps saying which machine it is (WCAG 3.3.1, 4.1.2).
  expect(app).toContain('b.setAttribute("aria-describedby", refused ? "troubles machine-action-hint" : "machine-action-hint")');
  expect(html).toContain('id="machine-action-hint"');
  expect(app).toContain('b.ariaDisabled = refused ? "true" : null;');
  expect(app).toContain("const hintText = [i.repo, i.repo && i.branch, hubOf(i), i.id]");
});

test("text from a machine is marked as of unknown language and direction", () => {
  // WCAG 3.1.2, 1.3.2.
  expect(dom).toContain('e.setAttribute("lang", "und")');
  expect(dom).toContain('e.setAttribute("dir", "auto")');
  expect(operations).toContain('remoteText(defined(document.getElementById("log-search-results")) as HTMLUListElement, "Log search results")');
  expect(operations).toContain('remoteText(el("strong", {}, action))');
  expect(artifacts).toContain('id="artifact-preview" tabindex="0" role="region" aria-label="Artifact preview" lang="und" dir="auto"');
  expect(nomad).toContain('remoteText($("nomad-rows"), "Nomad jobs")');
  expect(nomad).toContain('remoteText($<HTMLPreElement>("nomad-log-text"), "Allocation log")');
  expect(doctor).toContain('lang: "und", dir: "auto"');
  expect(app).toContain('lang: "und", dir: "auto"');
  expect(lanes).toContain('el("strong", { lang: "und", dir: "auto" }, apart(name,');
});

test("the launch form marks what is required and what is invalid, and ties each hint to its field", () => {
  // The word for screen readers and the star for the eye: native required is not shown (WCAG 3.3.2, 1.4.1).
  expect(html).toContain('<label for="launch-dir">Checkout <span class="required-marker" aria-hidden="true">*</span><span class="visually-hidden">required</span>');
  expect(html).toContain('id="launch-dir-hint">Absolute path on this computer');
  expect(html).toContain('name="dir" id="launch-dir" required aria-describedby="launch-dir-hint"');
  expect(html).toContain('Required. Machines: 1 to 20.');
  expect(panelsCss).toContain(".required-marker { color: var(--red);");
  // An invalid field gets a second line along its edge, not only another color (WCAG 1.4.1, 3.3.1).
  expect(css).toContain('[aria-invalid="true"] { border-color: var(--red); box-shadow: inset 0 0 0 1px var(--red); }');
  const presets = readFileSync("web/presets.ts", "utf8");
  expect(presets).toContain('id="launch-ttl-hint"');
  expect(presets).toContain('aria-describedby="launch-ttl-hint"');
  expect(html).toContain('class="hint" id="profile-name-hint"');
  expect(html).toContain('aria-describedby="profile-name-hint"');
});

test("the pulses on the map stand still under the pointer, the focus and reduced motion", () => {
  // WCAG 2.2.2, 2.3.3.
  const gpu = readFileSync("web/viz/gpu.ts", "utf8");
  expect(gpu).toContain("function pulsesPaused(host: HTMLElement)");
  expect(gpu).toContain("host.matches(\":hover\")");
  expect(gpu).toContain("const paused = still || pulsesPaused(host);");
});

test("print turns every text and state token dark enough for white paper", () => {
  const print = /@media print \{\s*:root \{([^}]*)\}/.exec(shell)?.[1] ?? "";
  for (const [names, least] of [[["text", "dim", "cyan", "route", "amber", "red", "green", "idle"], 4.5], [["seam", "hair", "rule", "grid"], 3]] as const) {
    for (const name of names) expect(cr("#ffffff", new RegExp(`--${name}: (#[0-9a-f]{6});`).exec(print)?.[1] ?? "#ffffff"), name).toBeGreaterThanOrEqual(least);
  }
});

test("a machine on the map says its place, and is marked when it is the open one", () => {
  // "3 of 12" tells a wrap from the end of the map (WCAG 4.1.3).
  expect(lanes).toMatch(/placed\.indexOf\(.*\) \+ 1\} of \$\{placed\.length\}/);
  // The ring of forced colors goes by aria-pressed (WCAG 1.4.11).
  expect(lanes).toContain('"aria-pressed": String(graph.selected === m.id)');
  expect(css).toContain('#lanes button[aria-pressed="true"]');
});

test("a skip link leads to the machine's actions", () => {
  // WCAG 2.4.1.
  expect(html).toContain('href="#machine">Skip to machine actions');
  expect(html).toContain('id="machine" tabindex="-1"');
});

test("a long status line keeps its own lines and width", () => {
  // Without this, the sidebar's column squeezes it to one line and its text covers the first machine.
  expect(css).toContain(".fleet > .status-line { flex: none; }");
  // One path or ref in an error would make the whole page scroll sideways on a phone.
  expect(css).toMatch(/\n\.status-line \{[^}]*overflow-wrap: anywhere;/);
});

test("in forced colors a focused control that is also pressed or checked looks focused", () => {
  // Its state mark is an outline too and outranks the focus ring, so the ring is wider (WCAG 2.4.7).
  expect(css).toContain(':is(.state-chips, #lanes) button[aria-pressed="true"]:focus-visible { outline-width: 4px;');
  expect(readFileSync("web/branches.css", "utf8")).toContain(".render-mode label:has(:checked:focus-visible) { outline-width: 3px; }");
});

test("terminal tabs do not widen the page, nor a long name its confirm dialog", () => {
  // An auto column grows to the width of all the tabs, and the page cuts off what lies right of the window.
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
  // With a terminal open in a window at most 768 pixels high, a map of 18.75rem or more leaves the fleet summary nothing.
  expect(css).toContain("clamp(min(16rem, (100% - var(--dock, 0px)) * 0.5), (100% - var(--dock, 0px)) * 0.43, 26rem)");
  // A map someone has resized keeps 170px, and then the header alone can be as tall as the machine's panel.
  const branches = readFileSync("web/branches.css", "utf8");
  const beside = ".deck:has(> .dock.open:not(.folded))";
  expect(branches).toContain(`@media (max-height: 48rem) {\n  ${beside} .machine { scroll-padding-top: 0; }\n  ${beside} .machine-head { position: static; }\n}`);
});

test("a text that names many machines or files does not push what is below it out of view", () => {
  // At full height, ten warnings about unreadable session files take 565px, 41 machines named by Check updates 415px,
  // and 41 machines out of reach 565px in Resources and 791px in a profile view. So the texts scroll,
  // those above the machine list by keyboard in every browser (WCAG 2.1.1).
  expect(readFileSync("web/branches.css", "utf8")).toContain('#fleet-warnings, #bulk-status, #resources .status-line, .readings > [role="status"] { max-height: 6rem; overflow: auto; }');
  expect(readFileSync("web/resources.ts", "utf8")).toContain('<p class="status-line" role="status"></p>');
  expect(readFileSync("web/profile-views.ts", "utf8")).toContain('className: "row readings" }, status, refresh)');
  expect(html).toContain('id="fleet-warnings" role="status" tabindex="0"');
  expect(html).toContain('id="bulk-status" role="status" tabindex="0"');
  // Without text a line is no tab stop and leaves no gap above the list.
  expect(css).toMatch(/\n\.fleet > \.status-line:empty, [^{]*\{ display: none; \}/);
});

test("a release of many machines shows its question, not only the end of the session list", () => {
  // The dialog opens on Cancel, below the text: 120 sessions at full height would scroll the title and the warning out of view.
  expect(html).toContain('<p id="confirm-text"></p>');
  expect(readFileSync("web/branches.css", "utf8")).toContain("#confirm-text { max-height: 40dvh; overflow: auto; }");
});

test("focus rings are whole at the edges of what scrolls", () => {
  // A ring reaches 3px past its control. The machine panel has room for it at the sides, and its sticky
  // header covers the added strip. The list and its full-width entries have no room, so theirs lies inside.
  const branches = readFileSync("web/branches.css", "utf8");
  expect(branches).toContain("\n.machine { padding-inline: 0.5rem; margin-inline: -0.5rem; }");
  // The rest of the strip is a shadow: a header that wide would take the pointer from the handle between the panels.
  expect(branches).toContain("\n.machine-head { padding-inline: 3px; margin-inline: -3px; box-shadow: calc(3px - 0.5rem) 0 var(--night), calc(0.5rem - 3px) 0 var(--night); }");
  expect(branches).toContain("\n.machine, .fleet-list, #lanes { scroll-padding-bottom: 3px; }");
  // What the keyboard scrolls to stops below the sticky headings.
  expect(branches).toContain("\n.fleet-list .group ~ .row > * { scroll-margin-top: 2.25rem; }");
  expect(insightsCss).toContain("\n.dashboard .grid tbody button { scroll-margin-top: 2.25rem; }");
  expect(branches).toContain("\n.fleet-list:focus-visible, .activity-list button:focus-visible, .commits .sha:focus-visible { outline-offset: -2px; }");
});

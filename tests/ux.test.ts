import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { defined } from "../defined.ts";
import { dd, dropPeriod, errMessage, fillRows, isProcessList, num } from "../web/dom.ts";
import { formatKiB } from "../web/bytes.ts";

// Goal: pin the friction fixes from the UX pass so a rebuild cannot silently
// reintroduce them. Static source pins (the harness has no DOM), in the style
// of a11y.test.ts / alerts.test.ts.

/** The page script with what loads on demand for the launch form and the shared dialogs, whose functions sit one level deeper. */
const app = readFileSync("web/app.ts", "utf8") + ["launch-presets", "launch", "dialog"].map((m) => readFileSync(`web/${m}.ts`, "utf8").replace(/^ {2}/gm, "")).join("");
/** The page with the markup of the dialogs, which their modules add on first use. */
const html = ["web/index.html", "web/launch.ts", "web/profiles.ts", "web/doctor.ts", "web/dialog.ts"].map((f) => readFileSync(f, "utf8")).join("\n");
const doctorSrc = readFileSync("web/doctor.ts", "utf8");
const panels = readFileSync("web/panels.css", "utf8");
const ops = readFileSync("web/operations.ts", "utf8");
const prov = readFileSync("web/provisioning.ts", "utf8");
const profiles = readFileSync("web/profiles.ts", "utf8");
const paseoWeb = readFileSync("web/paseo.ts", "utf8");
const artifacts = readFileSync("web/artifacts.ts", "utf8");
const machine = readFileSync("web/machine.ts", "utf8");
const machineCss = readFileSync("web/machine.css", "utf8");
const telemetry = readFileSync("web/telemetry.ts", "utf8");
const wall = readFileSync("web/wall.ts", "utf8");

test("byte sizes name PiB past TiB and huge KiB counters never overflow through v * 1024", () => {
  // The formatter lives in web/bytes.ts (shared with resources `formatRate`);
  // telemetry.ts calls it directly, so the PiB unit and the KiB-start call pin there.
  const bytesSrc = readFileSync("web/bytes.ts", "utf8");
  expect(bytesSrc).toContain('"PiB"');
  expect(telemetry).toContain("formatBytes");
  expect(formatKiB(1e308)).toEndWith(" EiB");
  expect([formatKiB(0), formatKiB(1), formatKiB(null)]).toEqual(["0 B", "1.0 KiB", "n/a"]);
  for (const src of [app, telemetry]) expect(src).not.toContain("formatBytes(v * 1024)");
  expect(bytesSrc).not.toContain("value * 1024");
});

test("a failed boot offers a retry instead of a dead end", () => {
  const boot = app.slice(app.indexOf("async function boot"), app.indexOf("syncModeRadios();", app.indexOf("async function boot")));
  expect(boot).toContain("location.reload()");
  expect(boot).toContain('fleetWarn(errMessage(e), true);\n      bootFailed = true;');
  expect(boot).toContain('replaceChildren("Startup failed ", retry)');
});

test("boot fetches meta in parallel with the first fleet paint, not before it", () => {
  const boot = app.slice(app.indexOf("async function boot"));
  // The meta fetch is claimed (bootMeta) without awaiting it; the first fleet poll runs
  // before `await metaReady` gates timer installation, so the fleet no longer waterfalls
  // behind a response only dialogs and the version suffix need.
  expect(boot).toContain("const metaReady = (async");
  expect(boot.indexOf("bootMeta = metaReady")).toBeGreaterThan(boot.indexOf("const metaReady = (async"));
  const firstRead = boot.indexOf("const fleetReady = refreshFleet();");
  expect(firstRead).toBeGreaterThan(-1);
  expect(firstRead).toBeLessThan(boot.indexOf("await metaReady"));
  expect(app).toContain('${meta ? `\\u00a0· v${meta.version}` : ""}`');
});

test("the fleet count gains its version whichever of meta and the first fleet read lands last", () => {
  // One writer. Before a fleet has loaded it leaves "Reading the fleet" alone, and after a failed boot the startup-failed line.
  expect(app).toContain('function showFleetCount() {\n  if (!fleetLoaded) return;');
  expect(app.split("showFleetCount();")).toHaveLength(3);
  // Meta first: the fleet read writes the line, after it marks the fleet loaded.
  const read = app.slice(app.indexOf("async function refreshFleet"), app.indexOf("let lastTicked"));
  expect(read.indexOf("fleetLoaded = true;")).toBeGreaterThan(-1);
  expect(read.indexOf("showFleetCount();")).toBeGreaterThan(read.indexOf("fleetLoaded = true;"));
  // Fleet first: meta repaints it on arrival.
  expect(app).toContain('meta = await api<Meta>("meta");\n      showFleetCount();');
});

test("api joins a caller signal with its timeout instead of letting the caller signal replace it", () => {
  // Spreading `init` (with its own `signal`) after the timeout signal would
  // drop the timeout: any caller passing a signal could hang forever.
  expect(app).toContain("AbortSignal.any([init.signal, timeout.signal])");
  expect(app).not.toContain("{ signal: timeout.signal, ...init");
  // A timeout abort is named as one, not as a generic network failure.
  expect(app).toContain("timed out after");
});

test("the fleet poll refuses a sessions body with no items array instead of adopting an empty fleet", () => {
  // `?? []` on a missing items would blank the fleet, prune checked/submit
  // state, and announce "0 machines" for a garbage answer. The not.toContain
  // below uses a split literal: the needle itself must not appear verbatim
  // in this test file, or the assertion would match its own source.
  expect(app).toContain('if (!Array.isArray(body.items)) throw new ApiError("sessions: response has no items array", "protocol")');
  expect(app).not.toContain(".items " + "?? []");
});

test("the fleet list loads before it claims the fleet is empty", () => {
  expect(app).toContain("let fleetLoaded = false");
  expect(app).toContain("fleetLoaded = true");
  expect(app).toContain('"Reading the fleet…"');
  expect(app).toContain("Launch a machine");
});

test("a second bulk click during a run says why nothing happened", () => {
  expect(app).toContain("a bulk action is already running; wait for it to finish");
  const bulkFn = app.slice(app.indexOf("async function bulk(verb"), app.indexOf("async function bulkOnce"));
  expect(bulkFn).toContain("syncBulk()");
});

test("bulk button titles track the live disabled reason", () => {
  // The live reason now rides the aria-describedby hint (AT + touch), not title alone.
  expect(app).toContain('bulking ? "Wait for the running bulk action to finish." : ""');
  expect(app).toContain('$("bulk-hint").textContent');
});

test("dialog-open failures reach the fleet status line, not a closed dialog", () => {
  expect(app).toContain('guard(profiles.then((open) => open(opener), (err: unknown) => { profiles = undefined; throw err; }), "action-status")');
  expect(app).toContain('guard(openLaunch(e.currentTarget as HTMLElement), "action-status")');
});

test("check and update are offered only on a running gauntlet machine", () => {
  expect(app).toContain("function syncGauntletActions(");
  expect(app).toContain('i.profile === "gauntlet" && !isGone(i.machine)');
  expect(app).toContain("syncGauntletActions(i)");
});

test("act blocks check and update on a machine that is not running", () => {
  // Hiding the buttons is not a gate: a machine that stops after selection keeps a
  // clickable action until the next poll re-renders, so act() must refuse it here
  // like every other ssh-backed kind (attach/logs/shell/desktop/dmesg). The closed
  // action set lives once in MACHINE_ACTIONS: act() gates on LIVE_ACTIONS derived
  // from it (no per-function copy to drift), and every verb/live flag there covers
  // a switch arm below — exhaustiveness by construction, not a second list.
  const actFn = app.slice(app.indexOf("async function act("), app.indexOf("async function act(", app.indexOf("async function act(") + 1));
  expect(actFn).toContain("LIVE_ACTIONS.has(what)");
  expect(actFn).toContain("isGone(i.machine)");
  expect(actFn).not.toContain("liveKinds");
  const table = app.slice(app.indexOf("const MACHINE_ACTIONS"), app.indexOf("type MachineAction"));
  for (const k of ["attach", "logs", "shell", "session-shell", "artifacts", "desktop", "dmesg", "check", "update"]) {
    expect(table).toContain(`${k === "session-shell" ? '"session-shell"' : k}: { verb:`);
    expect(actFn).toContain(`case "${k}"`);
  }
  for (const k of ["pull", "release", "check", "update", "clone"]) expect(actFn).toContain(`case "${k}"`);
});

test("closing the launch dialog keeps the half-typed spec", () => {
  expect(app).toContain("LAUNCH_DRAFT_KEY");
  expect(app).toContain("storeSet(LAUNCH_DRAFT_KEY, launchDraft())");
  expect(app).toContain('addEventListener("close", storeLaunchDraft)');
});

test("action failures land outside the hidden machine body, so they are visible with no machine picked", () => {
  // #action-status serves early/post-deselection failures (manager settings still loading,
  // a dialog that never opened, the terminal chunk): inside #machine-body[hidden]
  // those writes were invisible dead ends.
  const status = html.indexOf('id="action-status"');
  const body = html.indexOf('id="machine-body"');
  expect(status).toBeGreaterThan(-1);
  expect(body).toBeGreaterThan(status);
  expect(app).toContain('setStatus("action-status", bootFailed ? META_LOAD_FAILED : otherwise, "bad");');
  expect(doctorSrc).toContain('needMeta("Preflight options did not load. Press Preflight again.")');
  expect(app).toContain('needMeta("Launch options did not load. Press Launch again.")');
  // The launch dialog never opened, so its own status line inside it would be invisible.
  const openLaunch = app.slice(app.indexOf("async function openLaunch"), app.indexOf("function launchSpec"));
  expect(openLaunch).not.toContain('setStatus("launch-status", bootFailed');
});

test("a closed telemetry socket says how to reopen even after an SSH retry", () => {
  const close = app.slice(app.indexOf('ws.addEventListener("close"'));
  expect(close).toContain("if (ws !== statsWS) return;");
  expect(close).not.toContain('startsWith("Stream lost")');
  // Picking the open machine again closes it, so the way back is two steps, and the first is a button with that name.
  expect(close).toContain("Telemetry stream closed. Press Back to summary, then open the machine again");
  expect(html).toContain(">Back to summary</button>");
  expect(app).not.toMatch(/pick (the|this) machine again/i);
});

test("selecting a machine scrolls its detail into view only on the stacked small-viewport layout", () => {
  expect(app).toContain('matchMedia("(max-width: 60rem), (max-height: 42rem)")');
  // Reduced motion gets an instant jump, never the smooth scroll (WCAG 2.3.3).
  expect(app).toContain('behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth"');
});

test("a typed value in a now-hidden launch field warns at typing time", () => {
  expect(app).toContain("const syncLaunchStale");
  expect(app).toContain('addEventListener("input", syncLaunchStale)');
  expect(app).toContain("Switch back to send them."); // the fields are hidden, so there is nothing to clear
});

test("editing a profile names its unsaved state", () => {
  expect(html).toContain('id="profile-unsaved-row"');
  expect(profiles).toContain("$(\"profile-unsaved-row\").hidden = !dirty;");
  expect(profiles).toContain('for (const kind of ["input", "change"]) field.addEventListener(kind, syncUnsaved)');
});

test("disabled bulk buttons and stopped-machine actions carry the live reason", () => {
  expect(app).toContain("Tick machines first, then Pull.");
  expect(app).toContain("this needs a running machine");
  // Stopped-machine reason now rides the accessible name, not a title swap.
  expect(app).toContain("ACTION_VERB");
  expect(app).not.toContain("dataset.liveTitle");
});

test("preflight seeds from the launch choice and the selected machine", () => {
  expect(html).toContain('id="doctor-close-top"');
  expect(doctorSrc).toContain('prefill(dirEl, picked?.dir ?? "");');
  for (const id of ["launch-backend", "launch-profile"]) expect(doctorSrc).toContain(`chosen("${id}")`);
});

test("api() timeout covers the body read, not only the headers", () => {
  const fn = app.slice(app.indexOf("async function api"), app.indexOf("function storeGet"));
  // Clearing the timer at headers would let a body stalled mid-transfer hang the
  // poll forever; the arm must survive `await res.json()` and clear after it.
  // Ordering alone passed with the arm dead (a setTimeout whose callback was
  // emptied) or with the success-path clear deleted (only the error-path clears
  // remained, after the read): pin the live arm and exactly one clear per exit.
  expect(fn).toContain("const timer = browserTimers.setTimeout(() => timeout.abort(), timeoutMs);");
  expect(fn).toContain("const timeoutMs = init?.method ? ACTION_TIMEOUT_MS : API_TIMEOUT_MS;");
  expect(fn.indexOf("await res.json()")).toBeGreaterThan(fn.indexOf("await fetch"));
  expect(fn.lastIndexOf("browserTimers.clearTimeout(timer)")).toBeGreaterThan(fn.indexOf("await res.json()"));
  expect(fn.split("browserTimers.clearTimeout(timer)").length - 1).toBe(3);
  expect(fn).toContain("const timedOut = timeout.signal.aborted && init?.signal?.aborted !== true;");
  expect(fn).toContain("AbortSignal.any([init.signal, timeout.signal])");
});

test("manager-log and timeline failures carry the server reason and the next step", () => {
  expect(ops).toContain("Could not search manager logs:");
  expect(ops).toContain("Adjust the filters and search again");
  expect(ops).toContain("Could not load job timeline:");
  expect(ops).toContain("Press Refresh to try again");
  expect(ops).not.toContain('logStatus.textContent = "Could not search manager logs"');
  expect(ops).not.toContain('timelineStatus.textContent = "Could not load job timeline"');
});

test("provisioning names its loading state and never shows a bare Error:", () => {
  expect(prov).toContain("Reading provisioning jobs…");
  expect(prov).toContain("Could not load provisioning jobs:");
  expect(prov).toContain("Could not cancel queued copies:");
  expect(prov).not.toContain("status.textContent = String(error)");
  expect(prov).toContain("Nothing is being set up.");
  // The empty queue offers the next step as a button.
  expect(prov).toContain("Launch a machine</button>");
  // The 1 s poll skips hidden tabs at the timer site like the fleet polls: waking
  // every second only to hit refresh()'s own hidden guard is main-thread waste.
  expect(prov).toContain('everyMs(timers, () => { if (!document.hidden) void refresh(true); }, 1_000)');
  // No bare stock "Loading…" left in any status region: each names what it reads.
  for (const src of [artifacts, ops, nomad]) expect(src).not.toContain('"Loading…"');
});

test("a stopped Paseo machine names why the forward is unavailable", () => {
  expect(paseoWeb).toContain("Paseo forward unavailable: this machine is ${item.machine}.");
  // The reason lives in visible hint text, not a hover-only title (WCAG 4.1.2):
  // keyboard and touch users never see title.
  expect(paseoWeb).toContain("The forward needs a running machine and a free port on this host.");
  expect(paseoWeb).not.toContain("connectBtn.title");
});

test("the browser itself stops a launch with an invalid field, on the field", () => {
  // It never fires `submit` for one, so a check in the submit handler is dead code. Behaviour: `races` in tests/browser/run.py.
  expect(html).toContain('<form method="dialog" id="launch-form">');
  expect(html).toContain('<button type="submit" value="launch" class="primary" id="launch-go" aria-describedby="launch-plan">');
  const submit = app.slice(app.indexOf('form.addEventListener("submit"'), app.indexOf('$("launch-close").addEventListener'));
  expect(submit).toContain('launch(f)');
  // It cannot point at a field in a closed fold.
  expect(app).toContain('form.addEventListener("invalid", (e) => { (e.target as HTMLElement).closest("details")?.setAttribute("open", ""); }, true);');
  expect(submit).not.toContain("checkValidity");
  expect(app).not.toContain("Check “" + "$" + "{id}” before launching");
});

test("artifact download confirms, and the empty list says what happens next", () => {
  expect(artifacts).toContain("Downloaded ");
  expect(artifacts).toContain("Files appear here once the run writes them");
});

const nomad = readFileSync("web/nomad.ts", "utf8");
const history = readFileSync("web/history.ts", "utf8");
const doctor = readFileSync("web/doctor.ts", "utf8");
const resources = readFileSync("web/resources.ts", "utf8");

test("a cancelled bulk confirm leaves with the selection; results and progress stay", () => {
  const sync = app.slice(app.indexOf("function syncBulk()"), app.indexOf("const BULK_BTN"));
  const source = /if \(!checked\.size && \/(.+)\/\.test\(\$\("bulk-status"\)\.textContent\)\) setStatus\("bulk-status", ""\);/.exec(sync)?.[1];
  expect(source).toBeDefined();
  const cleared = new RegExp(source ?? "");
  expect("Release cancelled. 6 machines are kept. Press Release to release them.").toMatch(cleared);
  expect("Update cancelled. Nothing sent to 6 machines.").toMatch(cleared);
  for (const kept of ["Released 6 of 6", "Released 2 of 6. Cancelled with 4 not started", "releasing: 2 of 6", "Stopping after active requests: 2 of 6"]) expect(kept).not.toMatch(cleared);
  // The KPI sub text goes through the same item rule; on the machine page every outcome holds together by itself.
  expect(app).toContain("return keepItems(parts.filter(");
  expect(machine).toContain("el(\"span\", { className: `whole ${tone}` }");
  expect(machineCss).toContain(".whole { white-space: nowrap; }");
});

test("boot failure and refused attach launches name the recovery instead of reading forever", () => {
  // A boot failure stops the polls that would retry: the fleet list must stop
  // claiming "Reading…" and name Retry/reload, and the attached-launch failure
  // must name itself on the fleet page once the dialog has closed.
  expect(app).toContain("let fleetFailed = false");
  expect(app).toContain('fleetFailed = bootFailed || !fleetLoaded');
  expect(app).toContain('"Could not read the fleet because startup failed. Press Retry in the header or reload the page."');
  expect(app).toContain('`Launch outcome unknown: the terminal closed without reporting.');
  expect(app).toContain('`Launch failed (exit ${code}). See the terminal output, fix the problem, then press Launch to try again.');
  // Declining the process-kill confirm names what did not happen, like Prune and Nomad.
  expect(app).toContain('`End cancelled. ${comm} (pid ${pid}) keeps running on ${shortName(i)}');
  // Every other confirm-decline names what was kept and the button that still acts: bulk and
  // single release/update, prune, preset/profile delete, and the discard-edits doors.
  expect(app).toContain("`Release cancelled. ${targets.length} machine");
  expect(app).toContain("Update cancelled. Nothing sent to");
  expect(app).toContain("`Release cancelled. ${shortName(i)} is kept.");
  expect(app).toContain("Prune cancelled. Nothing pruned.");
  expect(app).toContain("`Delete cancelled. Preset ${name} is still listed.");
  expect(profiles).toContain("`Delete cancelled. The profile ${name} is kept.");
  expect(profiles).toContain("Close cancelled. The unsaved profile edits are kept.");
  expect(profiles).toContain("`Load cancelled. The unsaved profile edits are kept.");
  // A launch terminal that throws before any socket existed names itself on the fleet page
  // instead of vanishing into the submit caller's generic catch.
  expect(app).toContain('`Could not launch: ${errMessage(e)}. Press Launch to try again.`');
  // Changing a preflight choice after a run marks the rows stale, not silently current.
  expect(doctor).toContain('"Checks are stale. Press Run checks to check the current choices."');
  expect(doctor).toContain('row.classList.add("stale")');
});

test("typing a new doctor directory, a deselected timeline and a failed wall thumbnail name the next step", () => {
  // change on the doctor directory fires only on blur/Enter: typing a different
  // checkout left rows reading current. input marks stale once (not per keystroke).
  expect(doctor).toContain('for (const field of [backendEl, profileEl, dirEl, hostEl, providerEl]) for (const kind of ["input", "change"]) field.addEventListener(kind, markStale);');
  expect(doctor).toContain('if (list.querySelector("li.stale")) return;');
  // Refresh on the job timeline with nothing selected was a silent no-op.
  expect(ops).toContain("No machine selected. Pick a machine in the fleet list, then press Refresh.");
  // A wall tile whose thumbnail stream failed stayed a black box; it now says so and names the open button.
  expect(wall).toContain("Desktop preview unavailable. Press");
  expect(wall).toContain('screen.replaceChildren(el("p", { className: "hint" }');
});

test("Nomad busy disables every action and failures name the retry", () => {
  expect(nomad).toContain('runBtn.disabled = stopBtn.disabled = refreshBtn.disabled = true');
  expect(nomad).toContain("Reading Nomad jobs…");
  expect(nomad).toContain("Could not load Nomad jobs:");
  expect(nomad).toContain("Press Refresh to try again");
  expect(nomad).toContain("Could not read this allocation log:");
  expect(nomad).not.toContain("rows.textContent = errMessage(e);");
});

test("a failed history load clears the stale chart and names the recovery", () => {
  expect(history).toContain("Could not load history:");
  expect(history).toContain("Press Refresh to try again");
  expect(history).toMatch(/if \(generation !== revision\) return;\n\s+clear\(\);/);
  expect(history).toContain("graph.hidden = legend.hidden = alerts.hidden = true;");
  expect(history).toContain("Pick another session, metric or range");
  expect(history).toContain("Launch a machine and wait for it to report");
});

test("loading, closing or failing in Doctor and Resources names the next step", () => {
  expect(doctor).toContain("Could not run preflight checks:");
  expect(doctor).toContain("Press Run checks to try again");
  expect(resources).toContain("No running machines to sample. Start a machine, then press Refresh samples.");
  expect(artifacts).toContain("Press Retry listing to try again");
});

test("discarding profile edits asks first, on switch and on close, on the shared confirm dialog", () => {
  // Styled ask(), never a native confirm prompt: those cannot run inside the modal
  // Profiles dialog without trapping focus behind it (WCAG 2.1.1, 2.4.3); same styled
  // ask() as every other destructive confirm (#confirm vs a browser chrome prompt).
  expect(app + profiles).not.toMatch(/\bconfirm\(/);
  expect(profiles).toContain('ask("Discard unsaved profile edits and load this profile?"');
  expect(profiles).toContain('ask("Discard unsaved profile edits?"');
  expect(profiles).toContain('"Discard edits", true');
  expect(profiles).toContain("return dirty;");
});

test("the fleet empty state clears the profile-view scope as well as the text/state filters", () => {
  // queried() scopes by the profile view; clearing only the text/state filters
  // re-rendered the same empty list the remedy promised to fix.
  expect(app).toContain('view.value = "";');
  expect(app).toContain('"Clear filters"');
  expect(app).not.toContain('"Clear filter"');
});

test("the profile view folds NFC: one option and one scope per profile, not per spelling", () => {
  // queried() scopes by the profile view and refreshFleet rebuilds its options each
  // poll: an NFD spelling (a macOS-written sortie config) beside the NFC one must be
  // the same profile (like groupOf and the custom-profile match), never two identical
  // options each hiding the other spelling's machines.
  expect(app).toContain('i.profile.normalize("NFC") === view.value.normalize("NFC")');
  expect(app).toContain('new Set(items.map((i) => i.profile.normalize("NFC")))');
  expect(app).not.toContain("items.filter((i) => i.profile === view.value)");
});

test("action failures name the action and the retry, never a bare error line", () => {
  expect(app).toContain("Could not complete the bulk action:");
  expect(app).toContain("Could not open artifacts:");
  expect(app).toContain("Could not open Nomad:");
  expect(app).toContain("Could not save the preset:");
  expect(app).toContain("Press Save preset to try again");
  expect(app).toContain("Could not open manager logs or job timeline:");
  expect(app).toContain("Could not open History:");
  expect(app).toContain("Could not complete the action:");
  // The header states the fact in a few words; the cause, of any length, goes above the list.
  expect(app).toContain('fleetNote(signedOut ? "Signed out" : fleetLoaded ? `Not updated since ${fleetRead}` : "Fleet unavailable", true);');
  expect(app).toContain('fleetWarn(`${errMessage(e)}${signedOut || !fleetLoaded ? "" : ". Retrying automatically."}`, true);');
  expect(app).not.toContain('errMessage(e), "bad")');
  expect(app).not.toContain("toast(errMessage(error)");
});

test("the wall toggle names desktops visibly and a blank ssh host or provider means sortie's own default", () => {
  // The wall lives in its lazy chunk (web/wall.ts), out of the entry's first-paint bytes.
  const wall = readFileSync("web/wall.ts", "utf8");
  expect(wall).toContain('el("button", { type: "button" }, "Show desktops")');
  expect(wall).toContain('textContent = "Hide desktops"');
  expect(wall).not.toContain('el("button", { type: "button" }, "Show")');
  expect(wall).not.toContain('textContent = "Hide"');
  // sortie takes the host from SORTIE_HOST or its config.yaml when the flag is absent.
  expect(app).not.toContain('.required = backend === "ssh"');
  for (const label of ["SSH host", "Provider"]) expect(html.match(new RegExp(`${label} <input [^>]*> <span class="hint">Blank takes sortie's default\\.</span>`, "g")), label).toHaveLength(2);
});

test("the Nomad dialog names its actions and closes by id like the other dialogs", () => {
  const nomad = readFileSync("web/nomad.ts", "utf8");
  expect(nomad).toContain('id="nomad-run">Submit job</button>');
  expect(nomad).toContain('id="nomad-close"');
  expect(nomad).toContain('$("nomad-close").onclick = () => dialog.close()');
});

test("profile probe failure and stats-frame parse failure name their cause, not silence", () => {
  const pv = readFileSync("web/profile-views.ts", "utf8");
  const idPin = ["console.warn(", "{backtick}sortie-manager: probe failed for ", "$" + "{i.id}{backtick}, e)"].join("");
  const fixed = idPin.replaceAll("{backtick}", "`");
  expect(pv).toContain(fixed);
  // A failed stats sample also reaches the status line (not console-only):
  // cells reading n/a must not pass for an idle machine.
  const samplePin = ["failedSamples.push(", "{backtick}$" + "{i.id} ($" + "{e instanceof Error ? e.message : String(e)}){backtick})"].join("");
  expect(pv).toContain(samplePin.replaceAll("{backtick}", "`"));
  const statusPin = "Could not sample " + "$" + "{failedSamples.join(\", \")}. Shown as n/a. Press Refresh readings to try again.";
  expect(pv).toContain(statusPin);
  expect(app).toContain('console.warn("sortie-manager: bad telemetry frame", err)');
});

test("profile panel stamps its Checked time on the server-anchored clock, not the browser wall clock", () => {
  const pv = readFileSync("web/profile-views.ts", "utf8");
  // The browser wall clock (`new Date()`) would stamp the scan by the device's skew/step, hours away from the ages `since` computes on the same panel; `context.nowMs` is `ServerClock` (HTTP Date + monotonic elapsed) from app.ts, evaluated at report time.
  expect(pv).toContain("dateOf(context.nowMs())");
  expect(pv).not.toContain("new Date(context.nowMs())");
  expect(pv).not.toContain("Checked ${new Date()");
  expect(app).toContain("nowMs: () => serverClock.now(browserClocks.wall(), browserClocks.mono())");
  expect(app).toContain("monoMs: browserClocks.mono");
  expect(pv).not.toMatch(/\bperformance\.now\(\) \+/);
  expect(pv).toContain("context.monoMs()");
});

test("empty results, a busy single-machine action, and the Nomad submit name the next step", () => {
  const lanes = readFileSync("web/lanes.ts", "utf8");
  expect(ops).toContain("No matching log entries. Adjust the filters and search again.");
  expect(ops).toContain("matching log entries. Narrow the search for older ones.");
  expect(lanes).toContain('emptyFleet || "No machine matches. Clear the filters to see the fleet."');
  expect(app).toContain('"Could not read the fleet. Retrying automatically…"');
  expect(prov).toContain("Press Retry loading jobs to try again.");
  expect(prov).not.toContain("Reopen this dialog to try again.");
  // Pull and Release are both disabled while either runs.
  expect(app).toContain('[data-act="pull"], [data-act="release"]');
  expect(nomad).toContain('id="nomad-run">Submit job<');
  expect(nomad).not.toContain('id="nomad-run">Submit<');
});

test("lane titles capitalize the first code point and Nomad id prefixes take whole graphemes", () => {
  const lanes = readFileSync("web/lanes.ts", "utf8");
  expect(lanes).toContain("String.fromCodePoint(defined(name.codePointAt(0)))");
  expect(lanes).not.toContain("name.charAt(0)");
  expect(nomad).toContain("const head8");
  // head8 takes whole graphemes: a code-point cut shows half a flag or a lone
  // ZWJ-sequence person, a UTF-16 cut can lone-surrogate; the code-point cut
  // survives only as the no-segmenter fallback.
  expect(readFileSync("grapheme.ts", "utf8")).toContain('granularity: "grapheme"');
  expect(nomad).toContain("if (!graphemeSegmenter) return");
});

test("lanes duplicate labels fold to NFC: NFD and NFC spellings of one label both disambiguate", () => {
  const lanes = readFileSync("web/lanes.ts", "utf8");
  // The label identity folds like the group names beside it: "cafe\u0301" (NFD) and "caf\u00e9"
  // (NFC) are one visible label, so both tiles need the id detail. A raw-spelling Set missed
  // the pair and stripped the id from neither.
  expect(lanes).toContain('const label = m.label.normalize("NFC");');
  expect(lanes).toContain('duplicates.has(m.label.normalize("NFC"))');
  expect(lanes).not.toContain("labels.has(m.label)");
});

test("an attach launch whose terminal chunk fails to load says so on the fleet page, not inside the closed dialog", () => {
  const start = app.indexOf(": terminal import failed");
  // The anchor itself is the finding: absent, slice() would read from a
  // corrupted offset and every assertion below would be about the wrong block.
  expect(start, "terminal-import-failed catch present").not.toBe(-1);
  const block = app.slice(start, app.indexOf("const payload", start));
  // Submit closes the launch dialog before the terminal chunk loads, so writing
  // `launch-status` (inside that dialog) read as silence: name it on the fleet page.
  expect(block).toContain('toast("Could not launch: the terminal failed to load, so nothing was started. Reload the page, then Launch again."');
  expect(block).toContain('setStatus("fleet-action-status", "Could not launch: the terminal failed to load, so nothing was started. Reload the page, then Launch again.", "bad");');
  expect(block).not.toContain('setStatus("launch-status"');
});

test("preset import/delete and the failed status probe name the recovery, not a bare cause", () => {
  // The texts live beside `mergePresets` and are tested in tests/presets.test.ts.
  expect(app).toContain('setStatus("preset-status", importRefusal(raw, storedPresets().list, parseTrash(storeGet(PRESET_TRASH_KEY))), "bad");');
  expect(app).toContain('setStatus("preset-status", "Could not import presets: browser storage is unavailable, so nothing was saved. Allow this site to store data, then Import again.", "bad");');
  expect(app).toContain('"Could not delete the preset: browser storage is unavailable, so no restore copy could be kept. The preset is still listed; allow this site to store data, then press Delete preset again."');
  expect(app).toContain('"Could not delete the preset: browser storage is unavailable. The preset is still listed (and kept in the trash); allow this site to store data, then press Delete preset again."');
  // A preset overwrite preserves its prior form in the same trash before the live write
  // (docs/recovery.md), refuses the save when that write fails, and skips the trash on an
  // identical re-save — the profile preservation rule (`src/profiles.ts`) in the browser.
  expect(app).toContain('new Error("browser storage is unavailable, so no restore copy of the prior preset could be kept. The prior preset is still listed; allow this site to store data")');
  // `trashLost` picks what a save, an import or a delete loses (tests/presets.test.ts); each asks before its live write.
  for (const [fn, next, refusal] of [["function savePresetAs(", "(list, next)", "throw"], ["async function deleteChosenPreset(", "(list, next)", "setStatus("], ["async function importPresets(", "(existingBefore, merged)", "setStatus("]] as const) {
    const body = fnBody(fn);
    expect(body).toMatch(new RegExp(`if \\(!trashLost${next.replace(/[()]/g, "\\$&")}\\) \\{\\s+${refusal.replace("(", "\\(")}`));
    expect(body.indexOf("storeSet(PRESETS_KEY")).toBeGreaterThan(body.indexOf("trashLost("));
  }
  // A corrupt preset trash refuses save/delete/import instead of being read as
  // empty and overwritten with [victim] alone (older restore copies destroyed).
  expect(app).toContain("function refuseCorruptTrash()");
  expect(app).toContain("Stored preset trash is unreadable in this browser, so nothing was changed");
  expect(app).toContain("refuseCorruptPresets() || refuseCorruptTrash()");
  // A preset import preserves the live form it overwrites in the same trash before
  // the live write (docs/recovery.md), and refuses the import whole when that
  // write fails — the save/delete preservation rule on the import path.
  expect(app).toContain("no restore copy of the presets being replaced could be kept. Nothing was changed");
  expect(app).not.toContain('"could not import presets:');
  expect(app).not.toContain('"could not delete the preset:');
  // The failed status check itself: `attention` in tests/machine.test.ts.
});

test("profile save/delete recovers from an empty name and shows its in-flight label", () => {
  // A refused name returns before anything is disabled, or the editor stays locked until reopen.
  // The pressed button names Saving…/Deleting… while the round-trip runs.
  expect(profiles).toContain('remove ? "Deleting…" : "Saving…"');
  expect(profiles).toContain("unbusy();");
  const save = profiles.slice(profiles.indexOf("async function save("));
  expect(save.indexOf("nameInvalid(true);")).toBeLessThan(save.indexOf("busy = true;"));
  // Every way out after that restores both buttons.
  expect(save.slice(save.indexOf("busy = true;"), save.indexOf("await open(true)")).match(/unbusy\(\);/g)).toHaveLength(3);
  // Only a saved script can be deleted: Delete said "Deleted" about a draft and dropped it.
  expect(profiles).toContain('delBtn.disabled = busy || !saved.has(nameEl.value.trim().normalize("NFC"));');
});

test("preset delete and prune show in-flight state on the pressed button", () => {
  // Like Launch (Launching…) and Check/Update (aria-busy), the pressed delete/prune
  // buttons stay disabled with the busy flag set, so a slow write is not read as silence.
  expect(app).toContain('delBtn.setAttribute("aria-busy", "true")');
  expect(app).toContain('pruneBtn.textContent = "Pruning…"');
});

test("cancelling a Nomad submit or stop, and a full History selection, name what did not happen", () => {
  expect(nomad).toContain("Submit cancelled. Nothing sent. Press Submit job to submit");
  expect(nomad).toContain("Stop cancelled. The job keeps running. Press Stop job to stop");
  expect(nomad).not.toContain('{ status.textContent = ""; return; }');
  // A ninth session cannot be ticked, so no load is blocked (run in web-dialogs.test.ts).
  expect(history).toContain('"Eight is the most at once. Clear one to tick another."');
});

test("remaining fleet-page failures name the action and the retry, not a bare cause", () => {
  expect(app).toContain("Could not read gauntlet stats:");
  expect(app).toContain("They retry every minute; if this persists, check the manager logs.");
  expect(app).toContain("Could not launch:");
  expect(app).toContain("Press Launch machine to reopen the form, correct it and submit again.");
  expect(app).toContain("Could not prune old sessions:");
  expect(app).toContain("Press Prune old sessions to try again.");
  expect(app).not.toContain("gauntlet stats unavailable:");
  expect(app).not.toContain("Launch failed:");
  expect(app).not.toContain("Prune old sessions failed:");
  expect(paseoWeb).toContain("Could not change the Paseo forward:");
  expect(artifacts).toContain("Preview truncated. Only the start of the file is shown. Download it to see the rest.");
  expect(artifacts).not.toContain('"Preview truncated."');
});

test("error text drops one final period and keeps an ellipsis", () => {
  expect(dropPeriod("Wait before retrying.")).toBe("Wait before retrying");
  for (const text of ["no period", "still going...", "still going…", "sortie 0.29"]) expect(dropPeriod(text)).toBe(text);
  expect(errMessage(new Error("Wait before retrying."))).toBe("Wait before retrying");
  expect(errMessage("Down.")).toBe("Down");
  expect(prov).toContain("=> dropPeriod(");
  expect(ops).toContain("dropPeriod(e.message)");
  expect(artifacts).toContain('${dropPeriod(e instanceof Error ? e.message : "Artifact request failed")}.${');
  expect(nomad).toContain("status.textContent = `Could not read this allocation log:");
});

test("a chunk that did not load says to reload, in every browser's words", () => {
  for (const text of ["Failed to fetch dynamically imported module: http://127.0.0.1:7777/chunk-abc.js", "error loading dynamically imported module: http://127.0.0.1:7777/chunk-abc.js", "Importing a module script failed."]) {
    expect(errMessage(new TypeError(text))).toBe("this part of the page did not load; if sortie-manager was updated, reload the page");
  }
});

test("dialog failures use the bad tone and the footer comes last", () => {
  for (const source of [nomad, ops, artifacts, readFileSync("web/resources.ts", "utf8")]) {
    expect(source).toMatch(/[sS]tatus\.classList\.add\("bad"\);\s+\w*[sS]tatus\.textContent = (notice \? )?`/);
    expect(source).toMatch(/[sS]tatus\.classList\.remove\("bad"\)/);
  }
  // The actions stand under the part that scrolls, so they are always in view.
  for (const [source, last] of [[html.slice(html.indexOf('<dialog id="launch"')), 'id="launch-session"'], [doctorSrc, 'id="doctor-checks"'], [profiles, 'name="script"'], [nomad, 'id="nomad-rows"'], [artifacts, 'id="artifact-preview"'], [readFileSync("web/resources.ts", "utf8"), "<tbody>"]] as const) {
    const foot = source.indexOf('class="dialog-foot"');
    expect(source.indexOf('class="dialog-body"')).toBeLessThan(foot);
    expect(source.indexOf(last), last).toBeGreaterThan(-1);
    expect(source.indexOf(last), last).toBeLessThan(foot);
  }
  expect(panels).toMatch(/\n\.dialog-body \{[^}]*flex: 1 1 auto;[^}]*overflow: auto;/);
  expect(panels).toMatch(/\n\.dialog-foot \{ flex: none;/);
});

test("resources refresh shows sampling state and names failed samples", () => {
  // Refresh samples used to say nothing while scanning and nothing about a dead probe:
  // the button kept its label through a multi-second scan and a failed sample painted
  // as idle n/a. The button now shows Sampling… while scanning, and failures name
  // the machines and the retry.
  expect(resources).toContain('refreshBtn.textContent = "Sampling…"');
  expect(resources).toContain("Could not sample ");
  expect(resources).toContain("Press Refresh samples to try again");
});

test("profile readings refresh and the dock toggle name their in-flight and folded state", () => {
  // Moments: pressing Refresh readings on a profile panel scanning a large fleet
  // (the button only disabled, label unchanged, so the multi-second scan read as
  // silence — Resources already showed Sampling… for the same wait); folding the
  // terminal dock with tabs open ("Show terminals" alone read as no terminals);
  // closing a components-update tab (keepOnClose keeps it running server-side, so
  // "try again" would invite a duplicate install racing the first).
  const pv = readFileSync("web/profile-views.ts", "utf8");
  const term = readFileSync("web/term.ts", "utf8");
  expect(pv).toContain('refresh.textContent = "Checking…"');
  expect(pv).toContain("refresh.textContent = refreshLabel");
  expect(pv).toContain('refresh.setAttribute("aria-busy", "true")');
  expect(term).toContain("Show ${" + "open} terminals");
  expect(term).toContain('"Show 1 terminal"');
  expect(term).toContain("The update keeps running without this tab");
  expect(term).toContain('params.kind === "components" && params.mode !== "check"');
});

test("failed status, probe, kill, preflight-load and gauntlet reads name the next step", () => {
  // Moments: picking a machine while its status fetch fails; a profile card that
  // fails and retries on the 30s probe poll; ending a process that fails (recovery
  // is its x button, re-enabled in finally); the doctor chunk failing to load
  // (Run checks is the recovery, not the bare cause); gauntlet totals failing
  // (their own poll retries, never a manual pick).
  expect(app).toContain("Could not read this machine's status:");
  expect(app).toContain("press Refresh fleet, under the map, to ask again");
  expect(app).not.toContain(["`status: $", "{e.message}`"].join(""));
  expect(app).toContain("Could not read the " + "${" + "profile} profile:");
  expect(app).toContain("It retries every 30 seconds; close the machine and open it again to retry now");
  expect(app).toContain("Could not end " + "${" + "comm} (pid " + "${" + "pid}) on " + "${" + "shortName(i)}:");
  expect(app).toContain('Press End ${comm}, pid ${pid} to try again');
  expect(doctorSrc).toContain("Could not run preflight checks:");
  expect(doctorSrc).toContain("Press Run checks to try again");
  expect(app).toContain("Could not read gauntlet stats: $" + "{errMessage(e)}. They retry every minute; if this persists, check the manager logs.");
  expect(prov).toContain("Press Cancel queued copies to try again");
  expect(artifacts).toContain("Download it to see the rest");
  expect(artifacts).toContain("Check your downloads if the save prompt does not appear");
});

test("provisioning cancel, Nomad submit and a failed artifact listing name their outcome and the way onward", () => {
  // Provisioning polls every second and rewrites its status line each tick: a cancel
  // whose outcome lived only in that line was confirmed by silence, and its failure
  // vanished before the retry could be read. The outcome is remembered (`notice`)
  // and the pressed button itself shows Cancelling…
  expect(prov).toContain('let notice = "";');
  expect(prov).toContain("say(notice || (jobs.length");
  expect(prov).toContain('button.textContent = "Cancelling…"');
  expect(prov).toContain("`Cancelled ${cancelled} queued ${cancelled === 1 ? \"copy\" : \"copies\"}.");
  expect(prov).toContain("No copy was waiting any more, so nothing was cancelled.");
  expect(prov).toContain("Press Cancel queued copies to try again");
  // Nomad follow-up reload used to clear "Accepted" (and a failed reload replaced
  // it with a load failure, reading as if the submit had failed): the outcome names
  // the job and the evaluation, survives the reload and the manual Refresh.
  expect(nomad).toContain('let notice = "";');
  expect(nomad).toContain("`Submitted " + "${" + "job} to Nomad");
  expect(nomad).toContain("`Stopped " + "${" + "job} in Nomad");
  expect(nomad).toContain("The allocation list could not be reloaded:");
  expect(nomad).not.toContain("`Accepted ·");
  // A failed artifact listing left every control disabled with Close-and-reopen as
  // the only way onward: the dialog now offers Retry listing in place.
  expect(artifacts).toContain('id="artifact-retry" hidden>Retry listing</button>');
  expect(artifacts).toContain("retry.hidden = !listFailed;");
  expect(artifacts).toContain('retry.onclick = () => void load("list");');
  expect(artifacts).not.toContain("Close and reopen to try again.");
});

test("dashboard overflow rows expand in place and in-flight labels carry the ellipsis", () => {
  // Moments: reading "and N more" on a start-page card with no control on it (the
  // hidden rows were reachable only by clearing filters and scanning the fleet);
  // pressing Doctor/wall while the button reads "Checking"/"Connecting" bare
  // against every sibling in-flight label. Overflow now expands like the lanes
  // tiles, persisting across poll rebuilds, and the profile tile overflow names
  // the next action instead of an inner details view that does not exist.
  const insights = readFileSync("web/insights.ts", "utf8");
  const pv = readFileSync("web/profile-views.ts", "utf8");
  expect(insights).toContain("function overflowRow(title: string, rest: HTMLElement[], collapsed: string, fold = `Fold to ${DASH_ROWS} rows`)");
  expect(insights).toContain("more.textContent = open ? fold : collapsed;");
  expect(insights).not.toContain('"Show less"');
  expect(insights).toContain("const dashExpanded = new Set<string>();");
  expect(insights).toContain("`and ${h.restGroups} more with ${machines(h.restMachines)}`");
  expect(insights).toContain("`and ${rest} more`");
  expect(insights).not.toContain('el("li", { className: "hint" }, `and `');
  expect(doctor).toContain('runBtn.textContent = "Checking…"');
  // The wall toggle lives in web/wall.ts since 610d76b (lazy chunk); pin it there.
  const wall = readFileSync("web/wall.ts", "utf8");
  expect(wall).toContain('toggle.textContent = "Connecting to live desktops…"');
  expect(pv).toContain("more. Open this machine for the rest.");
  expect(pv).not.toContain("more in details");
  expect(panels).toContain("#profiles .dialog-body { grid-template-columns: minmax(0, 1fr); }");
});

test("desktop tools, provisioning retry, log-search buttons, preset import and the wall name their outcome and next step", () => {
  // Moments: pressing Screenshot and hearing nothing (no save line), a clipboard
  // refusal with no way onward, a fullscreen refusal with no fallback named; a
  // provisioning load failure whose only remedy (reopen) never re-read the queue
  // because the close handler had already stopped the poll; a log Search/Refresh
  // click that changed nothing on the button; an import whose total read as the
  // added count; a wall overflow hint naming no action that walls the rest.
  const desktop = readFileSync("web/desktop.ts", "utf8");
  const wall = readFileSync("web/wall.ts", "utf8");
  expect(desktop).toContain('refused.textContent = `Screenshot saved as desktop-${id}.png.`;');
  expect(desktop).toContain("No screenshot: the desktop gave no image. Press Screenshot to try again once connected.");
  expect(desktop).toContain("Clipboard text sent to the machine.");
  expect(desktop).toContain("Allow clipboard access, then press Send clipboard to try again.");
  expect(desktop).toContain("Fullscreen is disabled in this browser. Use the browser window instead. Nothing was sent.");
  expect(desktop).toContain("Press Fullscreen to try again.");
  expect(prov).toContain('retry.textContent = "Retry loading jobs";');
  expect(prov).toContain("retry.hidden = false;");
  expect(prov).toContain('retry.addEventListener("click", () => void refresh());');
  expect(ops).toContain('searchBtn.textContent = "Searching…";');
  expect(ops).toContain('timelineBtn.textContent = "Reading…";');
  expect(app).toContain("Imported presets: ${merged.length} saved, ${added} of them new.");
  expect(wall).toContain("Showing the first ${WALL_MAX} of ${running.length} running machines. Tick or filter in the fleet list to wall the others.");
});

test("wall hide-before-reshow, thumbnail failure wording, and history/artifacts/nomad/paseo in-flight labels name the next step", () => {
  // Moments: pressing Show desktops with no running machine read "press Show
  // desktops again" while the toggle already read Hide (that click hid instead
  // of showing); a failed desktop chunk in a wall tile said "press Desktop
  // again" for a button that is not on the start page; a slow History Refresh,
  // artifact preview/download (65 s), Nomad submit and Paseo start changed
  // nothing on the pressed button against Doctor/Resources/Operations.
  const wall = readFileSync("web/wall.ts", "utf8");
  const hist = readFileSync("web/history.ts", "utf8");
  const nomadSrc = readFileSync("web/nomad.ts", "utf8");
  // The empty wall re-checks in place (Check again hides then re-shows in one
  // press), instead of telling the user to press Hide desktops — the toggle's
  // current label — then Show desktops again to learn if a just-started
  // machine now counts.
  expect(wall).toContain('"Check again"');
  expect(wall).toContain("hideWall(); toggle.click();");
  expect(wall).toContain("then press Check again.");
  expect(app).toContain('${thumbnail ? "Show desktops" : "Desktop"}');
  expect(hist).toContain('refresh.textContent = "Reading…"');
  expect(hist).toContain('refresh.setAttribute("aria-busy", "true")');
  // The allocation-log read is the one Nomad submit that changed only the log
  // pane: it now disables and relabels its own button like Submit/Stop, and a
  // task/stream change restores the idle label instead of leaving "Reading…".
  expect(nomadSrc).toContain('readLog.textContent = "Reading…"');
  expect(nomadSrc).toContain('readLog.setAttribute("aria-busy", "true")');
  expect(nomadSrc).toContain("if (request === logRequest) idleReadLog();");
  expect(artifacts).toContain('"Downloading…"');
  expect(artifacts).toContain('b.setAttribute("aria-busy", "true")');
  expect(nomadSrc).toContain('action === "run" ? "Submitting…"');
  expect(nomadSrc).toContain('action === "stop" ? "Stopping…"');
  expect(paseoWeb).toContain('starting ? "Starting…" : "Start Paseo forward"');
  expect(paseoWeb).toContain('stopping ? "Stopping…" : "Stop Paseo forward"');
});

test("profile and stored-choice identities fold to NFC at every select/path compare", () => {
  // NFD "cafe\u0301" vs NFC "café": a macOS profiles dir lists NFD while sortie may
  // report NFC, and a stored choice/preset can carry either spelling.
  const pick = app.slice(app.indexOf("function pickOption"), app.indexOf("function describeByStatus"));
  expect(pick).toContain('v.normalize("NFC") === want.normalize("NFC")');
  expect(pick).not.toContain("values.includes(saved)");
  const apply = app.slice(app.indexOf("function applyPreset"), app.indexOf("function savePresetAs"));
  expect(apply).toContain('v.normalize("NFC") === p.form[k].normalize("NFC")');
  expect(apply).toContain("instanceof HTMLSelectElement");
  expect(fnBody("function notOffered(")).toContain('list.value.normalize("NFC") !== value.normalize("NFC")');
  expect(apply).not.toContain("value !== p.form[k]");
  expect(app).toContain('`custom:${c.name}`.normalize("NFC") === profile.normalize("NFC")');
  expect(app).not.toContain("`custom:${c.name}` === profile");
});

test("empty preset export and bare sign-in link name the next step, clipped labels carry their full text", () => {
  // Moments: pressing Export presets with none saved downloaded `[]` behind an
  // "Exported presets" line that read as a completed backup (import reads it as
  // a no-op); landing on /login with no token said only "printed at startup"
  // with no shape for the link to paste; a clipped fleet/dashboard label
  // (ellipsis in style.css) hid its tail behind a hover-only row tooltip on
  // touch/keyboard, where the resources row label already named itself.
  const exportFn = app.slice(app.indexOf("function exportPresets"), app.indexOf("// Presets live only"));
  expect(exportFn).toContain('if (!list.length) { setStatus("preset-status", "No presets to export. Save a preset first, then Export presets."); return; }');
  expect(exportFn).toContain("downloadPresets(list, browserTimers)");
  const login = readFileSync("src/loginpage.ts", "utf8");
  expect(login).toContain("Paste the whole link that sortie-manager printed at startup into the address bar, with its token: /login#…token…");
  const insights = readFileSync("web/insights.ts", "utf8");
  const alerts = readFileSync("web/alerts.ts", "utf8");
  expect(app).toContain("repoSpan.title = shortName(i)");
  expect(app).toContain('profileSpan.title = [i.repo, hubOf(i), i.branch, i.profile, i.id].filter(Boolean).join(" · ")');
  expect(app).toContain("groupName.title = name");
  expect(insights).toContain('el("span", { className: "name", title: name }, name)');
  expect(insights).toContain("nameSpan.title = shortName(i)");
  expect(insights).toContain("whereSpan.title = hubOf(i)");
  expect(alerts).toContain("name.title = event.name");
  expect(alerts).toContain("head.title = newest");
});

test("dashboard empty state and busy guards name the wait instead of dead-ending", () => {
  const empty = app.slice(app.indexOf("function emptyDashboard"), app.indexOf("async function paintDashboard"));
  expect(empty).toContain('"Clear filters"');
  expect(empty).toContain('view.value = "";');
  expect(app).toContain("emptyDashboard()");
  expect(app).not.toContain("Clear the fleet search (/) and the state chips to see the full fleet.");
  expect(app).toContain('a bulk action is already running; wait for it to finish');
});

test("second Save as preset folds the name row, preset cancel returns focus", () => {
  // Moments: pressing Save as preset again in the Launch dialog (name row open)
  // re-showed the row, overwrote the typed name with the select value and kept
  // focus in the field, reading as a no-op instead of a fold; pressing the row's
  // Cancel hid the focused control and cleared the last outcome, stranding focus
  // and naming nothing (every sibling cancel names what did not happen and the way back).
  const toggle = app.slice(app.indexOf('\n$("preset-save").addEventListener'), app.indexOf('\n$("preset-name-save")'));
  expect(toggle).toContain("if (!row.hidden) {");
  expect(toggle).toContain("row.hidden = true;");
  expect(toggle).toContain('"Preset save cancelled. Nothing saved. Press Save as preset to save again."');
  const cancel = app.slice(app.indexOf('document.getElementById("preset-name-cancel")'), app.indexOf('\n$("preset-name").addEventListener("keydown"'));
  expect(cancel).toContain('"Preset save cancelled. Nothing saved. Press Save as preset to save again."');
  expect(cancel).toContain('$<HTMLButtonElement>("preset-save").focus()');
});

test("shift-click range ticking is named in the hint and Escape filter-clear names itself", () => {
  // Moments: ticking a range of machines meant ticking each box (or Select-all),
  // because the shift-click range in the tick handler had no visible affordance
  // anywhere (no hint, no title: a gesture-only path); pressing Escape in the
  // fleet filter cleared the query the hint promises it clears, but nothing said
  // the list now showed everything, so the restored rows read as the filter
  // silently failing.
  expect(html).toContain("Shift-click a tick box to tick the rows between it and the last ticked row.");
  const esc = app.slice(app.indexOf("const hadQuery"), app.indexOf("Filter cleared. "));
  expect(esc).toContain("const hadQuery = Boolean(fleetQuery);");
  // The state chips or a view may still hide machines, so the count that the render wrote stays.
  expect(app).toContain('if (hadQuery) $("fleet-live").prepend("Filter cleared. ");');
});

test("an empty machine table reads n/a across its own header columns, and rows replace it", () => {
  type Cell = { tag: string; className?: string; colSpan?: number; kids: unknown[]; append(...kids: unknown[]): void };
  const had = Object.getOwnPropertyDescriptor(globalThis, "document");
  const createElement = (tag: string): Cell => ({ tag, kids: [], append(...kids) { this.kids.push(...kids); } });
  Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement } });
  try {
    for (const columns of [3, 6]) {
      let shown: unknown[] = [];
      const body = { replaceChildren: (...rows: unknown[]) => { shown = rows; } };
      const table = { querySelector: () => body, querySelectorAll: () => ({ length: columns }) } as unknown as HTMLElement;
      Object.assign(document, { getElementById: () => table });
      fillRows("processes", []);
      expect(shown).toHaveLength(1);
      expect(shown).toMatchObject([{ tag: "tr", kids: [{ tag: "td", className: "hint", colSpan: columns, kids: ["n/a"] }] }]);
      const row = createElement("tr") as unknown as HTMLElement;
      fillRows("processes", [row]);
      expect(shown).toEqual([row]);
    }
  } finally {
    if (had) Object.defineProperty(globalThis, "document", had);
    else Reflect.deleteProperty(globalThis, "document");
  }
  for (const key of ["filesystems", "processes", "ifaces"]) expect(telemetry).toContain(`fillRows("${key}", m.`);
});

test("only process listings keep their lines whole; logs and git status still wrap", () => {
  expect(isProcessList(["  PID  AGE  COMMAND", "10733   0m  claude -p"])).toBe(true);
  for (const lines of [["(no output)"], ["none found"], [], [" M web/app.ts"], ["412 93 gauntlet run", "done"], ["2026-12-23 10:00:01 started"]]) expect(isProcessList(lines), lines.join()).toBe(false);
  expect(machine).toContain('if (isProcessList(text)) pre.style.whiteSpace = "pre";');
  expect(machineCss).toMatch(/\.cell pre \{[^}]*white-space: pre-wrap;/);
  // An unwrapped line that runs past the card shows that it continues.
  expect(machineCss).toMatch(/\.cell pre \{[^}]*overflow: auto; text-overflow: ellipsis;/);
});

test("the telemetry average counts one sample in the singular", () => {
  expect(telemetry).toContain('${samples} sample${samples === 1 ? "" : "s"}`');
});

test("machine page readings are dim only when they are exactly n/a, never for zero", () => {
  type Made = { tag: string; className: string; kids: unknown[]; append(...kids: unknown[]): void };
  const had = Object.getOwnPropertyDescriptor(globalThis, "document");
  const createElement = (tag: string): Made => ({ tag, className: "", kids: [], append(...kids) { this.kids.push(...kids); } });
  Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement } });
  try {
    expect(num("n/a") as unknown).toMatchObject({ tag: "td", className: "num missing", kids: ["n/a"] });
    expect(dd("n/a") as unknown).toMatchObject({ tag: "dd", className: "missing", kids: ["n/a"] });
    for (const text of ["0%", "0 B/s", "0", "sortie 0.29.0, gauntlet n/a"]) {
      expect(num(text) as unknown, text).toMatchObject({ className: "num ", kids: [text] });
      expect(dd(text) as unknown, text).toMatchObject({ className: "", kids: [text] });
    }
  } finally {
    if (had) Object.defineProperty(globalThis, "document", had);
    else Reflect.deleteProperty(globalThis, "document");
  }
  // Both modules build their cells and facts with these two, never by hand.
  expect(fnIn(telemetry, "function showReadings(")).toContain("const value = dd(text);");
  expect(telemetry).toContain("const cpu = num(load);");
  expect(telemetry).not.toContain('el("td", { className: "num');
  expect(machine).toContain("remoteText(dd(v))");
  // The machine page never loads panels.css, so the one colour rule for tables and facts is in style.css.
  expect(readFileSync("web/style.css", "utf8")).toContain("td.missing, dd.missing { color: var(--dim); }");
  for (const lazy of ["panels", "insights"]) expect(readFileSync(`web/${lazy}.css`, "utf8")).not.toContain("td.missing");
});

test("chart frames cover canvas marks outside their corners, and two dialogs keep their status line in the row of actions", () => {
  // The canvas lies behind the frames and no frame clips it: the row it draws in has square corners, and the round ones below stand on an opaque panel.
  expect(machineCss).not.toMatch(/\.scope-row \{[^}]*border-radius/);
  expect(machineCss).toMatch(/\.under \{[^}]*background: var\(--panel\);/);
  expect(machineCss).toMatch(/\.instrument \{[^}]*overflow: hidden;/);
  // The two that write a line for every action have it in the row that stays, so nothing above it moves.
  expect(profiles).toMatch(/<div class="dialog-foot">\s+<p class="status-line" id="profile-status"/);
  expect(nomad).toMatch(/<div class="dialog-foot">\s+<p class="status-line" role="status" id="nomad-status"/);
  // Every dialog collapses an empty line.
  expect(panels).toContain("dialog .status-line:empty { position: absolute; }");
});

/** Source of one top-level function in web/app.ts, so a pin cannot match a neighbour. */
function fnIn(src: string, head: string): string {
  const from = src.indexOf(head);
  expect(from, head).toBeGreaterThan(-1);
  return src.slice(from, src.indexOf("\n}\n", from));
}
const fnBody = (head: string): string => fnIn(app, head);

test("an action outlives the server's longest bound before the page calls it failed", () => {
  // At 120 s the page reported a running 20 min pull as failed and unlocked Release over it.
  const ms = (src: string, name: string): number => {
    const m = src.match(new RegExp(`const ${name} = (\\d+) \\* 60_000`));
    expect(m, name).not.toBeNull();
    return Number(defined(m)[1]) * 60_000;
  };
  const server = readFileSync("src/server.ts", "utf8");
  const action = ms(app, "ACTION_TIMEOUT_MS");
  expect(action).toBeGreaterThan(ms(server, "PULL_TIMEOUT_MS"));
  expect(action).toBeGreaterThan(ms(server, "COMPONENTS_TIMEOUT_MS"));
});

test("an action that ends after the pick moved names its machine and leaves the new pick alone", () => {
  const act = fnBody("async function act(");
  expect(act).toMatch(/if \(selected === i\.id\) \{\s+deselect\(\);/);
  expect(act.match(/deselect\(\)/g)).toHaveLength(1);
  expect(act).toContain("`Released ${shortName(i)}`");
  expect(act).toContain("`Could not release ${shortName(i)}. Force it?`");
  // Force is for sortie's refusal alone. After a lost answer, a time limit or an ended session, sortie has not looked for unpushed work.
  expect(act).toContain('if (!(e instanceof ApiError && e.kind === "internal" && e.status === 502) || !(await ask(`Could not release ');
  expect(act).toContain('if (e instanceof ApiError && e.kind === "not_found") { setStatus("action-status", `${shortName(i)} was released already.`);');
  expect(act).toContain("`No answer about releasing ${shortName(i)}: ");
  // A pull that failed silently could be followed by a release that loses its work.
  expect(act).toContain('`Pulled ${r.refs.length === 1 ? "1 ref" : `${r.refs.length} refs`} from ${shortName(i)}: ');
  expect(act.slice(act.indexOf('case "pull": {'), act.indexOf('case "release"'))).not.toContain("if (selected === i.id) setStatus(");
  expect(fnBody("async function endProcess(")).toContain("`Sent SIGTERM to ${comm} (pid ${pid}) on ${shortName(i)}`");
  // An answer older than one already shown is dropped, one merely overtaken by a newer question is not:
  // a launch picks its machine out of its own list, and a poll starting meanwhile used to discard it.
  // The toast for a machine that left names the pick as the answer lands, not as the request went out.
  const refresh = fnBody("async function refreshFleet(");
  expect(refresh.indexOf("was = current()")).toBeGreaterThan(refresh.indexOf("if (gen < fleetShown) return;"));
  expect(refresh.indexOf("was = current()")).toBeLessThan(refresh.indexOf("items = fresh;"));
});

test("the machine page never shows another machine's cards, a stale lamp or a stale run", () => {
  const pick = fnBody("function open(id");
  expect(pick.indexOf('$("profile-cards").replaceChildren();')).toBeGreaterThan(-1);
  expect(pick.indexOf('$("profile-cards").replaceChildren();')).toBeLessThan(pick.indexOf("watchStats(id)"));
  // The heading takes its name before it takes focus, and its lamp follows every poll.
  expect(pick.indexOf("syncGauntletActions(i)")).toBeLessThan(pick.indexOf('$("machine-title").focus()'));
  expect(fnBody("function syncGauntletActions(")).toContain('$("machine-title").replaceChildren(');
  expect(fnBody("function renderFacts(")).toContain("syncGauntletActions(i)");
  const refresh = fnBody("async function refreshFleet(");
  expect(refresh).toContain("const moved = was?.id === selected && was.machine !== current()?.machine;");
  expect(refresh).toContain("if (withStats || moved) readStatus(selected);");
  // Dropped before the facts are drawn: `status` may fail, and the old run would stand beside the new state for good.
  expect(refresh.indexOf("if (moved) lastStatus = undefined;")).toBeGreaterThan(-1);
  expect(refresh.indexOf("if (moved) lastStatus = undefined;")).toBeLessThan(refresh.indexOf("renderFacts(lastStatus);"));
});

test("select() toggles, so a launch or a reload never re-selects the machine already picked", () => {
  const launch = fnBody("async function launchOnce(");
  expect(launch).toContain("if (selected() !== fresh.id) select(fresh.id);");
  expect(app).toContain("select: (id) => { select(id, true); },");
  // Two new machines: attaching to the first could open a shell on someone else's.
  expect(launch).toContain("const added = fleet().filter((i) => !before.has(i.id));");
  expect(launch).toContain("Launched. Other machines appeared too, so pick yours to attach.");
  // The hash is read from the first list that arrives, once.
  expect(app).toContain("if (fleetLoaded && !selected) select(location.hash.slice(1)); return fleetLoaded;");
  expect(app).toContain("opened ||= bookmarked();");
});

test("a launch sortie refused gets a fresh key, and one with no answer keeps its key", () => {
  // The server refuses a finished launch's key for 10 minutes, so "try again" needs a new one.
  const launch = fnBody("async function launchOnce(");
  expect(launch).toContain("const lost = code === null || (code > 127 && !cancelled);"); // 130: Ctrl-C, which frees the key
  expect(launch).toContain('if (!lost) clearSubmitKey(launchSubmit, "launch");');
});

test("a new launch clears the line about the last one", () => {
  // A launched machine stood open and running under "Launch failed (exit 1). … press Launch to try again."
  const launch = fnBody("async function launchOnce(");
  expect(launch.indexOf('setStatus("fleet-action-status", "");')).toBeGreaterThan(-1);
  expect(launch.indexOf('setStatus("fleet-action-status", "");')).toBeLessThan(launch.indexOf("return queueLaunch("));
});

test("reopening Launch or cloning drops the last launch's name, copies and lifetime", () => {
  const open = fnBody("async function openLaunch(");
  // An emptied field stays empty: `||` put the last launch's env file, of another project, back into a clone.
  expect(open).toContain('input.value = k === "count" ? draft[k] || "1" : draft[k] ?? last[k] ?? "";');
  const clone = fnBody("async function clone(");
  expect(clone).toContain('count: "1",');
  expect(clone).toContain('ttlSeconds: "",');
});

test("cloning a script machine asks for the script instead of guessing one", () => {
  // `sortie ls` shows every script as "custom", never its path, and a saved script may be named "custom".
  const clone = fnBody("async function clone(");
  expect(clone).not.toContain("c.path");
  expect(clone).toContain('const custom = script || meta?.profiles.includes(i.profile) ? undefined : customs.find((c) => c.name === i.profile);');
  expect(clone).toContain("sortie does not say which script ${shortName(i)} runs");
  // A Compose service's `profile_name` is no profile that sortie dropped, and a saved script of that name may be another.
  expect(clone).toContain("No profile or saved script is called ${i.profile}");
  expect(clone).toContain("with your script ${custom.name}. sortie lists only the name: check that it is the same script");
});

test("the logo leads to the start page without loading it again", () => {
  // A plain link to "/" from "/#<id>" is a page load, which closes every terminal and desktop tab.
  expect(html).toContain('<a id="home" href="/">');
  const home = app.slice(app.indexOf('$("home").onclick'), app.indexOf("const logDetails"));
  expect(home).toContain("if (e.ctrlKey || e.metaKey || e.shiftKey) return;"); // a new tab or window
  expect(home).toContain("e.preventDefault();");
  expect(home).toContain("clearFilters();");
});

test("a machine without a checkout reads n/a, not an empty value", () => {
  // `sortie session import` keeps no local path, and `sortie ls` then prints "dir":"".
  expect(machine).toContain('["Checkout", i.dir || na]');
});

test("totals without one answering machine stay away instead of reading zero", () => {
  // Null draws no totals; undefined, before the first answer, keeps their place (dashboard.test.ts).
  const refresh = fnBody("async function refreshGauntlet(");
  expect(refresh).toContain("fleetTotals = f.machines ? f : null;");
  expect(refresh.slice(refresh.indexOf("} catch (e) {"))).toMatch(/^[^]*?totalsNote\([^]*?if \(fleetTotals === undefined\) \{\s+fleetTotals = null;/);
});

test("a list rebuild keeps focus on every control in it", () => {
  const render = fnBody("function renderFleet(");
  for (const key of ["group:${name}", '"launch"']) expect(render, key).toContain(key);
  expect(render).toContain('refocus(listFocus, $("fleet"), $("machine-title"))');
  expect(fnBody("function fleetRow(")).toContain("box.dataset.focusKey = `check:${i.id}`;");
});

test("a refused view change keeps the cleared view, and a failed save keeps the unsaved marker", () => {
  expect(fnBody("function clearFilters(")).toContain('activeView = view.value = "";');
  // A failed or declined save leaves the edits unsaved: only the dirty check itself touches the marker.
  expect(profiles.match(/\$\("profile-unsaved-row"\)/g)).toHaveLength(1);
});

test("a control that disables itself for an action gets its keyboard focus back", () => {
  // Refresh, Pull, a failed Release and a cancelled profile delete all left focus on body (WCAG 2.4.3).
  // Behaviour: tests/dom-disclosure.test.ts.
  expect(fnBody("async function boot(")).toContain("\n  keepFocus();\n");
});

test("Enter confirms only on the focused button, never from the text of a confirm", () => {
  // Clicking the text focuses the dialog; its Enter shortcut then ran the release that Cancel guards.
  for (const [source, id] of [[app, "launch-go"], [profiles, "profile-save"], [doctorSrc, "doctor-run"]] as const) expect(source).toContain(`bindDialogKey(dialog, "${id}")`);
  const ask = readFileSync("web/dialog.ts", "utf8");
  expect(ask.slice(ask.indexOf("export function ask("))).not.toContain("bindDialogKey");
});

test("a dashboard rebuild restores focus after the wall card is back, and no rebuild scrolls the page", () => {
  // Restoring first missed the wall's own button, and focusing on the shorter page scrolled it at every poll.
  const paint = fnBody("async function paintDashboard(");
  expect(paint.match(/refocus\(/g)).toHaveLength(1);
  expect(paint.indexOf('if (document.activeElement === document.body) refocus(dashFocus, box, $("machine-title"));')).toBeGreaterThan(paint.indexOf("box.append(wall);"));
  // The wall loader answers with a card on failure too, so focus comes back without the chunk.
  expect(fnBody("async function wallCardDeps(")).toContain("return card;");
  expect(readFileSync("web/dom.ts", "utf8")).not.toMatch(/\.focus\(\)/);
});

test("the text filter finds a machine without a repository under the name its group shows", () => {
  expect(fnBody("function foldFields(")).toContain('i.repo ?? "no repo"');
  expect(fnBody("function groupOf(")).toContain('i.repo ?? "no repo"');
  expect(readFileSync("web/insights.ts", "utf8")).toContain('i.repo ?? "no repo"');
});

test("a map that takes over from the interim one lights the route the keyboard stands on", () => {
  expect(fnBody("function publishViews(")).toContain("drawTopology();");
  // Run in tests/map.test.ts; the order is what a fresh view needs: its picture, then the light on it.
  expect(fnIn(readFileSync("web/lanes.ts", "utf8"), "function show(")).toMatch(/view\?\.render\(graph, L\);\s+view\?\.onFocus\(traced\);/);
});

test("a probe keeps the reader's place in the profile cards and leaves focus that moved on alone", () => {
  const probe = fnBody("async function probe(");
  // Focus is read once the answer is in: read at the ask, a slow probe pulled it back from wherever it went.
  const landed = probe.lastIndexOf("if (id !== selected || gen !== probeGen) return;");
  expect(landed).toBeGreaterThan(-1);
  expect(probe.indexOf("page.cards(cards)")).toBeGreaterThan(landed);
  expect(probe).not.toContain("activeElement");
  const cards = machine.slice(machine.indexOf("    cards(cards) {"), machine.indexOf("  function cell("));
  expect(cards.match(/activeElement/g)).toHaveLength(1);
  expect(machine).toContain("body.dataset.focusKey = `lines:${c.title}`;");
  expect(cards.indexOf("places.get(e.dataset.focusKey)")).toBeGreaterThan(cards.indexOf("const places = new Map("));
});

test("a closed launch form reopens with its backend, profile and Keep", () => {
  expect(fnBody("function launchDraft(")).toContain('["backend", "profile", ...LAUNCH_DRAFT_FIELDS]');
  const open = fnBody("async function openLaunch(");
  expect(open).toContain("const backend = draft.backend || last.backend;");
  expect(open).toContain('pickOption(meta.backends, backend, "grok")');
  expect(open).toContain("const profile = draft.profile || last.profile;");
  expect(open).toContain('profile, "gauntlet"');
  // Keep the VM too: without it a cloud machine is removed when its profile ends.
  expect(fnBody("function launchDraft(")).toContain('namedItem("keep") as HTMLInputElement).checked) d.keep = "on";');
  expect(open).toContain('(form.elements.namedItem("keep") as HTMLInputElement).checked = draft.keep === "on";');
});

test("a launch form that could not read the custom profiles says so and keeps the chosen one", () => {
  // It showed gauntlet without a word, and closing it stored gauntlet over the remembered profile.
  const open = fnBody("async function openLaunch(");
  expect(open).toContain("unread = `Could not read your profiles: ${errMessage(e)}.");
  expect(open).toContain('if (unread && profile?.startsWith("custom:")) offers.push([profile, profile.slice(7)]);');
  expect(open).toContain('if (unread) setStatus("launch-status", unread, "bad");');
  // A choice that is gone (a script deleted, a backend removed) is named, or the form launches gauntlet in its place.
  expect(open).toContain("const gone = notOffered({ backend, profile });");
  expect(open).toContain("No longer offered: ${gone}. Check what is selected instead before you launch.");
});

test("saving a preset hands focus back to the button that opened its name field", () => {
  const save = fnBody("function savePresetAs(");
  expect(save.indexOf('$("preset-save").focus();')).toBeGreaterThan(save.indexOf("fillPresets(name);"));
});

test("deleting a preset hands focus to the preset list", () => {
  const remove = fnBody("async function deleteChosenPreset(");
  expect(remove.indexOf('$("launch-preset").focus();')).toBeGreaterThan(remove.indexOf('fillPresets("");'));
});

test("Clear filters keeps focus across a dashboard rebuild", () => {
  expect(fnBody("function emptyDashboard(")).toContain('clear.dataset.focusKey = "clear-filters";');
});

test("what no click asked for never replaces the line of an action", () => {
  // A status read that failed late put its error over "Releasing storefront…" and over the result of a pull.
  expect(fnBody("function report(")).toContain('if ($("action-status").textContent) activity.toast(text, "caution");');
  const read = fnBody("function readStatus(");
  expect(read).toContain("report(`Could not read this machine's status: ");
  // The page reads again when the machine's state changes: once that works, its own error goes, and no other line.
  expect(read.match(/setStatus\(/g)).toHaveLength(1);
  expect(read).toContain('if ($("action-status").textContent.startsWith("Could not read this machine\'s status")) setStatus("action-status", "");');
  // Two reads of one machine overlap when its state changes: the older answer must not win.
  expect(read.match(/gen (!==|===) statusGen/g)).toHaveLength(2);
  expect(app).toContain('report("GPU lost. Using plain graphics.")');
  // Both views report one lost device, and the second told of it again; picking a renderer clears the line.
  expect(app).toContain("const lost = () => {\n        if (gen !== graphicsGen) return;");
  expect(app).toContain('if ($("action-status").textContent.startsWith("GPU lost")) setStatus("action-status", "");');
  expect(app).toContain('report("Plain graphics failed to load, ');
  // Every redraw retries these two chunks, so their failure would come back over the line at each poll.
  expect(fnBody("function drawTopology(")).toContain('}), "action-status", true);');
  expect(fnBody("function renderDashboard(")).toContain('"action-status", true);');
  expect(fnBody("async function guard(")).toContain("if (statusId && !(background && $(statusId).textContent)) setStatus(");
});

test("Select all visible leaves out the machines of a folded group", () => {
  // It ticked them unseen and counted them as visible, so Release took machines with no row on screen.
  expect(app).toContain("const unfolded = () => visibleItems().filter((i) => !collapsed.has(groupOf(i)));");
  expect(fnBody("function syncBulk(")).toContain("const shown = unfolded();");
  expect(app).toMatch(/const on = .*checked;\n\s*for \(const i of unfolded\(\)\) \{/);
});

test("a profile that could not be read is not called removed by Clone or a preset", () => {
  const clone = fnBody("async function clone(");
  expect(clone).toContain(": unread || `${script ? ");
  expect(fnBody("function applyPreset(")).toContain('gone && ((notOffered({ profile }) && unread()) || `Preset ${name}: ${gone} no longer offered`)');
});

test("a fleet list that never comes is told although newer reads are already waiting", () => {
  // Polls start every 15 s and one times out after 120 s, so no failure was ever the newest and the page kept its last "Updated".
  const refresh = fnBody("async function refreshFleet(");
  expect(refresh.match(/if \(gen < fleetShown\) return;/g)).toHaveLength(2);
  expect(refresh).not.toContain("gen !== fleetGen");
});

test("a refused telemetry stream reads as one that could not open", () => {
  // An error event is always followed by close, whose text replaced it at once.
  const watch = fnBody("function watchStats(");
  expect(watch).toContain('ws.addEventListener("open", () => { opened = true; });');
  expect(watch).toContain('disconnected(opened ? "Telemetry stream closed.');
  expect(watch).toContain(': "Telemetry stream could not open.');
  expect(watch).not.toContain('addEventListener("error"');
});

test("with Notify on, a hidden tab still reads the fleet", () => {
  // It stopped reading, so the notification came when the user was back on the page.
  expect(app).toContain('if (!document.hidden || $<HTMLInputElement>("activity-notify").checked) void refreshFleet()');
});

test("the graphics choice holds for the page when storage refuses it", () => {
  // The mount read the choice back from storage, so with storage full or blocked Plain did nothing.
  expect(app.match(/storeGet\(MODE_KEY\)/g)).toHaveLength(1);
  expect(app).toContain("const setMode = (to: string) => { mode = to; storeSet(MODE_KEY, to); };");
  expect(app).toContain("setMode(r.value);");
  // A lost GPU ends the page's Full graphics, not the choice for the next visit.
  expect(app).toContain('mode = "potato"; // for this page');
});

test("opening a machine ends the desktops wall, as every other way off the summary does", () => {
  // Its previews ran on behind the machine until the next fleet read, up to 15 s.
  expect(fnBody("function open(id")).toContain("void renderDashboard();");
  expect(fnBody("function renderDashboard(")).toContain("if (box.hidden) return hideWall();");
});

test("a status is read out once, and a failed fleet read is read out at all", () => {
  // The totals note was set again each minute; a role="status" box reads all its toasts for each new one.
  expect(fnBody("function totalsNote(")).toContain('if ($("totals-note").textContent !== text) setStatus(');
  expect(app.match(/setStatus\("totals-note"/g)).toHaveLength(1);
  expect(html).toContain('id="toasts" class="toasts" role="status" aria-live="polite" aria-atomic="false"');
  expect(html).toContain('id="fleet-count" role="status"');
  expect(fnBody("function fleetNote(")).toContain('if (!bootFailed && $("fleet-count").textContent !== text)');
});

test("a sample that lands while End is held down waits, or the press is lost", () => {
  expect(fnBody("function renderMetrics(")).toMatch(/if \(document\.hidden \|\| document\.querySelector\("#processes :active"\)\) \{\s*pendingSample = m;\s*return;/);
});

test("the line of a running pull or release stays while other machines are opened", () => {
  // Pull and Release are disabled on those too, and nothing said why.
  expect(fnBody("function open(id")).toContain('if (!acting) setStatus("action-status", "");');
  expect(fnBody("function deselect(")).toContain('if (!acting) setStatus("action-status", "");');
});

test("machines without a name on two repositories of the same name can be told apart", () => {
  const row = fnBody("function fleetRow(");
  expect(row).toContain("`${i.name || i.repo || i.id}, ${i.id}, ");
  // The visible line keeps both owners: tests/rows.test.ts.
  expect(row).toContain("rowLine(traits(i, hubOf(i)), common, shortName(i), groupOf(i)");
});

test("Clone says that the user of an SSH machine is missing", () => {
  // `sortie ls` lists deploy@box:22 as box:22, and the copy then signed in as the local user.
  expect(app).toContain('i.backend === "ssh" ? ". sortie does not list the SSH user: add user@ before the host if it needs one"');
  expect(app).toContain('i.backend === "provider" ? ". sortie does not list the provider: enter its name"');
});

test("the styles that arrive with the first dialog change nothing on the page behind it", () => {
  // `.group` of the launch form hid the headings of a grouped machine list, from the first dialog on.
  const rules = panels.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{/g);
  const selectors = [...rules].map(([, s]) => (s ?? "").trim()).filter((s) => !s.startsWith("@") && !s.includes(";"));
  const heads = selectors.flatMap((s) => s.replace(/\([^)]*\)/g, "").split(",")).map((s) => s.trim()).filter((s) => s.startsWith("."));
  expect(heads.length).toBeGreaterThan(20);
  // What may stand alone: names that only the parts in this file have.
  for (const head of heads) expect(head).toMatch(/^\.(dialog-|dock|tabs?\b|panes?\b|xterm|history-|required-marker|lamp(:is|\.queued))/);
});

test("the sheet of one area names its area in every rule, so it changes nothing on the others", () => {
  // All of them stay on the page once loaded. `.rate` of the start page was a rate in the machine list too, and pushed its figure over the unit.
  const areas: [string, RegExp][] = [
    ["insights", /^(body:not\(\.potato\) )?(\.dashboard(?![\w-])|:where\(\.dashboard\))/],
    ["history", /^((dialog)?\.history(?![\w-])|:where\(\.history\))/],
    // The frame of the page: names that only its parts have.
    ["branches", /^((#|:where\(#lanes\)|\.(bar|map|map-head|map-foot|state-chips|render-mode|topology|topo-tip|deck|machine|machine-head|fleet|fleet-list|activity-list|card|commits|lamp|core|bar-meter|stack|readings)(?![\w-]))|html$|body$)/],
    ["shell", /^(#|:root$|\.(bar|deck|bulk|activity|activity-[a-z]+|fleet|fleet-tools|fleet-head|search|dash-row|dock)(?![\w-]))/],
    ["desktop", /^\.(dock|desktop-[a-z]+|wall-screen|pane\.desktop)(?![\w-])/],
    ["machine", /^(body:not\(\.potato\) )?(#|:is\(#|:where\(#machine-body\)|\.(actions|machine-head|machine-name|records|field)(?![\w-]))/],
  ];
  for (const [sheet, own] of areas) {
    // The ink of a printed page is the whole page's.
    const css = defined(readFileSync(`web/${sheet}.css`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").split(sheet === "shell" ? "@media print" : "\0")[0]);
    // Commas inside :is(), :where() and :not() do not part selectors.
    const selectors = [...css.matchAll(/([^{};]+)\{[^{}]*\}/g)].flatMap(([, s]) => {
      let depth = 0;
      return [...(s ?? "")].map((c) => { depth += Number(c === "(") - Number(c === ")"); return c === "," && !depth ? "\n\n" : c; }).join("").split("\n\n");
    }).map((s) => s.trim()).filter(Boolean);
    expect(selectors.length, sheet).toBeGreaterThan(sheet === "desktop" ? 15 : 40);
    for (const s of selectors) expect(s, sheet).toMatch(own);
  }
});

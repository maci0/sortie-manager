import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { defined } from "../defined.ts";
import { dd, dropPeriod, errMessage, fillRows, isProcessList, num } from "../web/dom.ts";
import { formatKiB } from "../web/bytes.ts";

// The page has no document here: what cannot be called is read in the source.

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

test("a count of KiB past every unit reads in EiB", () => {
  // In bytes it would be Infinity, which reads n/a.
  expect(formatKiB(1e308)).toEndWith(" EiB");
  expect([formatKiB(0), formatKiB(1), formatKiB(null)]).toEqual(["0 B", "1.0 KiB", "n/a"]);
});

test("a failed start offers a retry", () => {
  const boot = app.slice(app.indexOf("async function boot"), app.indexOf("syncModeRadios();", app.indexOf("async function boot")));
  expect(boot).toContain("location.reload()");
  expect(boot).toContain('fleetWarn(errMessage(e), true);\n      bootFailed = true;');
  expect(boot).toContain('replaceChildren("Startup failed ", retry)');
});

test("the first read of the fleet does not wait for meta", () => {
  const boot = app.slice(app.indexOf("async function boot"));
  // Only the dialogs, the timers and the version beside the count need meta.
  expect(boot).toContain("const metaReady = (async");
  expect(boot.indexOf("bootMeta = metaReady")).toBeGreaterThan(boot.indexOf("const metaReady = (async"));
  const firstRead = boot.indexOf("const fleetReady = refreshFleet();");
  expect(firstRead).toBeGreaterThan(-1);
  expect(firstRead).toBeLessThan(boot.indexOf("await metaReady"));
  // Both sortie and manager versions are labelled under the brand so neither reads as the other.
  expect(app).toContain('fleetNote([note, ...(meta ? [`\\u00a0· sortie ${meta.version}`] : []), ...(meta?.managerVersion ? [`\\u00a0· manager ${meta.managerVersion}`] : [])]);');
});

test("the fleet count has the version whether meta or the first read of the fleet comes last", () => {
  // It has one writer, which leaves "Reading the fleet" alone until a fleet has loaded, and the line of a failed start.
  expect(app).toContain('function showFleetCount() {\n  if (!fleetLoaded) return;');
  expect(app.split("showFleetCount();")).toHaveLength(3);
  // Meta first: the fleet read writes the line, after it marks the fleet loaded.
  const read = app.slice(app.indexOf("async function refreshFleet"), app.indexOf("let lastTicked"));
  expect(read.indexOf("fleetLoaded = true;")).toBeGreaterThan(-1);
  expect(read.indexOf("showFleetCount();")).toBeGreaterThan(read.indexOf("fleetLoaded = true;"));
  // Fleet first: meta repaints it on arrival.
  expect(app).toContain('meta = await api<Meta>("meta");\n      showFleetCount();');
});

test("a request keeps its time limit when the caller brings a signal", () => {
  expect(app).toContain("AbortSignal.any([init.signal, timeout.signal])");
  // `init` comes first: after it, its own `signal` would replace the joined one.
  expect(app).toContain("fetch(`/api/${path}`, { ...init, signal, ");
  // A request that ran out of time says so, and not that the network failed.
  expect(app).toContain("timed out after");
});

test("a sessions answer without a list of items is an error, not an empty fleet", () => {
  // Read as empty it would blank the list, drop the ticks and say "0 machines".
  expect(app).toContain('if (!Array.isArray(body.items)) throw new ApiError("sessions: response has no items array", "protocol")');
});

test("the fleet list loads before it claims the fleet is empty", () => {
  expect(app).toContain("let fleetLoaded = false");
  expect(app).toContain("fleetLoaded = true");
  expect(app).toContain('"Reading the fleet…"');
  expect(app).toContain("Launch a machine");
});

test("a second bulk click during a run says why nothing happened", () => {
  expect(app).toContain("A bulk action is already running. Wait for it to finish.");
  const bulkFn = app.slice(app.indexOf("async function bulk(verb"), app.indexOf("async function bulkOnce"));
  expect(bulkFn).toContain("syncBulk()");
});

test("the line under the bulk buttons says why they are disabled", () => {
  expect(app).toContain('bulking ? "Wait for the running bulk action to finish." : ""');
  expect(app).toContain('$("bulk-hint").textContent');
});

test("a dialog that did not open says so in the status line of the page", () => {
  expect(app).toContain('guard(profiles.then((open) => open(opener), (err: unknown) => { profiles = undefined; throw err; }), "action-status")');
  expect(app).toContain('guard(openLaunch(e.currentTarget as HTMLElement), "action-status")');
});

test("check and update are offered only on a running gauntlet machine", () => {
  expect(app).toContain("function syncGauntletActions(");
  const offers = fnBody("function offers(");
  expect(offers).toContain('const gauntlet = i.profile === "gauntlet";');
  expect(offers).toContain('case "check":\n    case "update": return gauntlet && !isGone(i.machine);');
  // The buttons and the palette follow the one rule.
  expect(fnBody("function syncGauntletActions(")).toContain("b.hidden = !offers(i, actName);");
  expect(app).toContain("syncGauntletActions(i)");
});

test("an action that needs a running machine is refused on one that is gone", () => {
  // A machine may stop after it was picked, and its buttons stay until the next poll. `LIVE_ACTIONS` is made from
  // the flags in MACHINE_ACTIONS.
  const actFn = fnBody("async function act(");
  expect(actFn).toContain("LIVE_ACTIONS.has(what)");
  expect(actFn).toContain("isGone(i.machine)");
  const table = app.slice(app.indexOf("const MACHINE_ACTIONS"), app.indexOf("type MachineAction"));
  for (const k of ["attach", "logs", "shell", "session-shell", "artifacts", "desktop", "dmesg", "check", "update"]) {
    expect(table).toMatch(new RegExp(`\\n {2}"?${k}"?: \\{ verb: "[^"]+", live: true \\}`));
    expect(actFn).toContain(`case "${k}"`);
  }
  for (const k of ["pull", "release", "check", "update", "clone"]) expect(actFn).toContain(`case "${k}"`);
});

test("renewing the GitHub login says that it costs an agent turn before it starts one", () => {
  const actFn = fnBody("async function act(");
  const renew = actFn.slice(actFn.indexOf('case "git-login"'), actFn.indexOf('case "recover"'));
  expect(renew).toContain("starts a short agent turn and ends it");
  expect(renew).toContain("lasts about an hour");
  expect(renew.indexOf("await ask(")).toBeLessThan(renew.indexOf("/git-login`"));
});

test("a failed action is told where it shows with no machine picked", () => {
  // The settings may still be loading, or a dialog or the terminal may not have opened: #machine-body is hidden then.
  const status = html.indexOf('id="action-status"');
  const body = html.indexOf('id="machine-body"');
  expect(status).toBeGreaterThan(-1);
  expect(body).toBeGreaterThan(status);
  expect(app).toContain('setStatus("action-status", bootFailed ? META_LOAD_FAILED : otherwise, "bad");');
  expect(doctorSrc).toContain('needMeta("Preflight options did not load. Press Preflight again.")');
  expect(app).toContain('needMeta("Launch options did not load. Press Launch again.")');
});

test("a closed telemetry stream says how to open it again, whatever stood there before", () => {
  // Picking the open machine again closes it, so the way back is two steps, and the first is a button with that name.
  expect(fnBody("function watchStats(")).toContain('ws.addEventListener("close", () => {\n    if (ws !== statsWS) return;\n    disconnected(opened ? "Telemetry stream closed. Press Back to summary, then open the machine again"');
  expect(html).toContain(">Back to summary</button>");
  expect(app).not.toMatch(/pick (the|this) machine again/i);
});

test("picking a machine scrolls to it only where the page is one column", () => {
  expect(app).toContain('matchMedia("(max-width: 60rem), (max-height: 42rem)")');
  expect(app).toContain('matchMedia("(prefers-reduced-motion: reduce)")');
  // With reduced motion it jumps (WCAG 2.3.3).
  expect(app).toContain('if (compactQuery?.matches) $("machine").scrollIntoView({ behavior: reducedMotionQuery?.matches ? "instant" : "smooth", block: "start" });');
});

test("a value in a launch field that is hidden now is warned of while typing", () => {
  expect(app).toContain("const syncLaunchStale");
  expect(app).toContain('addEventListener("input", syncLaunchStale)');
  expect(app).toContain("Switch back to send them."); // the fields are hidden, so there is nothing to clear
});

test("editing a profile names its unsaved state", () => {
  expect(html).toContain('id="profile-unsaved-row"');
  expect(profiles).toContain("$(\"profile-unsaved-row\").hidden = !dirty;");
  expect(profiles).toContain('for (const kind of ["input", "change"]) field.addEventListener(kind, syncUnsaved)');
});

test("a disabled bulk button and an action of a stopped machine say why", () => {
  expect(app).toContain("Tick machines first, then Pull.");
  expect(app).toContain("this needs a running machine");
  expect(app).toContain('b.setAttribute("aria-label", `${verb} ${subject}${refused && `. ${refused}`}`);');
});

test("Preflight starts from the choices of the launch form and the picked machine", () => {
  expect(html).toContain('id="doctor-close-top"');
  expect(doctorSrc).toContain('prefill(dirEl, picked?.dir ?? "");');
  for (const id of ["launch-backend", "launch-profile"]) expect(doctorSrc).toContain(`chosen("${id}")`);
});

test("the time limit of a request covers its body too", () => {
  const fn = app.slice(app.indexOf("async function api"), app.indexOf("function storeGet"));
  // Cleared at the headers, the timer would let a body that stalls hang the poll for good. So it is set once, and
  // cleared once on each of the three ways out.
  expect(fn).toContain("const timer = browserTimers.setTimeout(() => timeout.abort(), timeoutMs);");
  expect(fn).toContain("const timeoutMs = init?.method ? ACTION_TIMEOUT_MS : API_TIMEOUT_MS;");
  expect(fn.indexOf("await res.json()")).toBeGreaterThan(fn.indexOf("await fetch"));
  expect(fn.lastIndexOf("browserTimers.clearTimeout(timer)")).toBeGreaterThan(fn.indexOf("await res.json()"));
  expect(fn.split("browserTimers.clearTimeout(timer)").length - 1).toBe(3);
  expect(fn).toContain("timeout.signal.aborted && init?.signal?.aborted !== true");
  expect(fn.split("throw ranOut() ?? new ApiError(").length - 1).toBe(2); // no headers in time, or no body
  expect(fn).toContain("AbortSignal.any([init.signal, timeout.signal])");
});

test("a failed log search or timeline says why, and what to do next", () => {
  expect(ops).toContain("Could not search manager logs:");
  expect(ops).toContain("Adjust the filters and search again");
  expect(ops).toContain("Could not load job timeline:");
  expect(ops).toContain("Press Refresh to try again");
});

test("no status line shows only an error, or only Loading", () => {
  // Each says what failed or what it reads.
  const modules = [...new Bun.Glob("**/*.ts").scanSync("web")].map((f): [string, string] => [f, readFileSync(`web/${f}`, "utf8")]);
  const bare = /setStatus\([^,()]+, (errMessage|String)\(|\btoast\((errMessage|String)\(|\.textContent = (errMessage\(|String\(e|e\.message|\(e as Error\))|["'`>]Loading…["'`<]/;
  expect(modules.filter(([, src]) => bare.test(src)).map(([f]) => f)).toEqual([]);
});

test("the queue of launches says what it reads, what failed and that it is empty", () => {
  expect(prov).toContain("Reading the queue…");
  expect(prov).toContain("Could not read the queue:");
  expect(prov).toContain("Could not cancel queued copies:");
  expect(prov).toContain("Nothing is being set up.");
  // The empty queue offers the next step as a button.
  expect(prov).toContain("Launch a machine</button>");
  // It asks every second while active, and a hidden tab not at all.
  expect(prov).toContain("pollTimer(timers, () => dialog.open && !document.hidden,");
  expect(prov).toContain("if (hasActive(jobs) || list.querySelector(\":active\")) arm(ACTIVE_POLL_MS);");
});

test("a stopped Paseo machine says why there is no forward", () => {
  expect(paseoWeb).toContain("Paseo forward unavailable: this machine is ${item.machine}.");
  // The reason is a line of text: keyboard and touch users never see a title (WCAG 4.1.2).
  expect(paseoWeb).toContain("The forward needs a running machine and a free port on the computer that runs sortie-manager.");
});

test("the browser itself stops a launch with an invalid field, on the field", () => {
  // It fires no `submit` for one, so a check in that handler would never run. `races` in tests/browser/run.py tries it.
  expect(html).toContain('<form method="dialog" id="launch-form">');
  expect(html).toContain('<button type="submit" value="launch" class="primary" id="launch-go" aria-describedby="launch-plan">');
  const submit = app.slice(app.indexOf('form.addEventListener("submit"'), app.indexOf('$("launch-close").addEventListener'));
  expect(submit).toContain('launch(form)');
  // It cannot point at a field in a closed fold.
  expect(app).toContain('form.addEventListener("invalid", (e) => { (e.target as HTMLElement).closest("details")?.setAttribute("open", ""); }, true);');
  expect(submit).not.toContain("checkValidity");
});

test("a download of an artifact is confirmed, and an empty list says when there will be files", () => {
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
  for (const kept of ["Released 6 of 6", "Released 2 of 6. Cancelled with 4 not started", "Releasing: 2 of 6", "Stopping after active requests: 2 of 6"]) expect(kept).not.toMatch(cleared);
});

test("a line of figures breaks between its items only", () => {
  // On the machine page and the start page each outcome is an item.
  expect(readFileSync("web/instrument.ts", "utf8")).toContain("el(\"span\", { className: `whole ${tone}` }");
  expect(machineCss).toContain(".whole { white-space: nowrap; }");
  expect(readFileSync("web/insights.css", "utf8")).toContain(".whole { white-space: nowrap; }");
});

test("a failed start and a failed launch say what to do next", () => {
  // Nothing reads the fleet again after a failed start, so its list must not say "Reading…".
  expect(app).toContain("let fleetFailed = false");
  expect(app).toContain('fleetFailed = bootFailed || !fleetLoaded');
  expect(app).toContain('"Could not read the fleet because startup failed. Press Retry in the header or reload the page."');
  expect(app).toContain('`Launch outcome unknown: the terminal closed without reporting.');
  expect(app).toContain('`Launch failed (exit ${code}). See the terminal output, fix the problem, then press Launch to try again.');
  // A terminal that cannot open says that its launch goes on without it.
  expect(app).toContain('`The launch from ${sent.from} is running, but its terminal could not open: ${errMessage(e)}. Look for its machine in the fleet.`');
});

test("a cancelled confirm says what was kept", () => {
  expect(app).toContain('`End cancelled. ${comm} (pid ${pid}) keeps running on ${shortName(i)}');
  expect(app).toContain("`Release cancelled. ${targets.length} machine");
  expect(app).toContain("Update cancelled. Nothing sent to");
  expect(app).toContain("`Release cancelled. ${shortName(i)} is kept.");
  expect(app).toContain("Prune cancelled. Nothing pruned.");
  expect(app).toContain("`Delete cancelled. Preset ${name} is still listed.");
  expect(profiles).toContain("`Delete cancelled. The profile ${name} is kept.");
  expect(profiles).toContain("Close cancelled. The unsaved profile edits are kept.");
  expect(profiles).toContain("`Load cancelled. The unsaved profile edits are kept.");
});

test("a changed choice marks the checks of Preflight as stale", () => {
  expect(doctor).toContain('"Checks are stale. Press Run checks to check the current choices."');
  expect(doctor).toContain('row.classList.add("stale")');
  // `change` comes only when the field is left, and `input` with each letter: the rows are marked once.
  expect(doctor).toContain('for (const field of [backendEl, profileEl, dirEl, hostEl, providerEl]) for (const kind of ["input", "change"]) field.addEventListener(kind, markStale);');
  expect(doctor).toContain('if (list.querySelector("li.stale")) return;');
});

test("a timeline without a machine and a desktop without a preview say what to press", () => {
  expect(ops).toContain("No machine selected. Pick a machine in the fleet list, then press Refresh.");
  expect(wall).toContain("Desktop preview unavailable. Press");
  expect(wall).toContain('screen.replaceChildren(el("p", { className: "hint" }');
});

test("the Nomad dialog disables its actions while it works, and a failure says what to press", () => {
  expect(nomad).toContain('runBtn.disabled = stopBtn.disabled = refreshBtn.disabled = true');
  expect(nomad).toContain("Reading Nomad jobs…");
  expect(nomad).toContain("Could not load Nomad jobs:");
  expect(nomad).toContain("Press Refresh to try again");
  expect(nomad).toContain("Could not read this allocation log:");
});

test("a failed load of the history clears the old chart and says what to press", () => {
  expect(history).toContain("Could not load history:");
  expect(history).toContain("Press Refresh to try again");
  expect(history).toMatch(/if \(generation !== revision\) return;\n\s+clear\(\);/);
  expect(history).toContain("graph.hidden = legend.hidden = alerts.hidden = true;");
  expect(history).toContain("Pick another session, metric or range");
  expect(history).toContain("Launch a machine and wait for it to report");
});

test("Preflight, Resources and Artifacts say what to do after a failure or with nothing to show", () => {
  expect(doctor).toContain("Could not run preflight checks:");
  expect(doctor).toContain("Press Run checks to try again");
  expect(resources).toContain("No running machines to sample. Launch a machine, then press Refresh samples.");
  expect(artifacts).toContain("Press Retry listing to try again");
});

test("unsaved profile edits are dropped only after a question, on another profile and on close", () => {
  expect(profiles).toContain('ask("Discard unsaved profile edits and load this profile?"');
  expect(profiles).toContain('ask("Discard unsaved profile edits?"');
  expect(profiles).toContain('"Discard edits", true');
  expect(profiles).toContain("return dirty;");
});

test("Clear filters in an empty list clears the profile view too", () => {
  // The view hides machines as well, so the list could stay empty.
  expect(app).toContain('view.value = "";');
  expect(app).toContain('"Clear filters"');
});

test("the NFC and NFD spellings of a profile are one choice of the view", () => {
  // A sortie config written on macOS may spell it NFD. Two options would look alike, and each hide the machines of the other.
  expect(app).toContain('profileNfc: i.profile.normalize("NFC")');
  expect(app).toContain('memoOf(i).profileNfc === scopeProfile');
  expect(app).toContain('view.value ? view.value.normalize("NFC") : ""');
  expect(app).toContain('new Set(items.map((i) => memoOf(i).profileNfc))');
});

test("a failed action says which it was, and most say what to press", () => {
  expect(app).toContain("Could not complete the bulk action:");
  expect(app).toContain("Could not open artifacts:");
  expect(app).toContain("Could not open Nomad:");
  expect(app).toContain("Could not save the preset:");
  expect(app).toContain("Press Save preset to try again");
  expect(app).toContain("Could not open manager logs or job timeline:");
  expect(app).toContain("Could not open History:");
  expect(app).toContain("Could not complete the action:");
  // The header states the fact in a few words; the cause, of any length, goes above the list.
  expect(app).toContain('fleetNote([signedOut ? "Signed out" : fleetLoaded ? `Not updated since ${when(fleetRead, nowMs())}` : "Fleet unavailable"], true);');
  expect(app).toContain('fleetWarn(`${errMessage(e)}${signedOut || !fleetLoaded ? "" : ". Retrying automatically."}`, true);');
});

test("the button of the desktops wall says desktops", () => {
  expect(wall).toContain('el("button", { type: "button" }, "Show desktops")');
  expect(wall).toContain('textContent = "Hide desktops"');
});

test("a blank SSH host or provider is allowed and takes the default of sortie", () => {
  // Without the flag sortie takes the host from SORTIE_HOST or its config.yaml.
  expect(app).not.toMatch(/\.required = |toggleAttribute\("required"/);
  for (const label of ["SSH host", "Provider"]) expect(html.match(new RegExp(`${label} <input [^>]*> <span class="hint">Blank takes sortie's default\\.</span>`, "g")), label).toHaveLength(2);
});

test("the Nomad dialog has a Submit job and a Close button", () => {
  expect(nomad).toContain('id="nomad-run">Submit job</button>');
  expect(nomad).toContain('id="nomad-close"');
  expect(nomad).toContain('$("nomad-close").onclick = () => dialog.close()');
});

test("a failed reading of a profile and a bad telemetry frame are told with their cause", () => {
  const pv = readFileSync("web/profile-views.ts", "utf8");
  expect(pv).toContain("console.warn(`sortie-manager: probe failed for ${i.id}`, e)");
  // The status line names a failed sample too: its cells show n/a, as those of an idle machine may.
  expect(pv).toContain("failedSamples.push(`${shortName(i)}: ${errMessage(e)}`)");
  expect(pv).toContain('Could not sample ${failedSamples.join("; ")}. Shown as n/a. Press Refresh readings to try again.');
  expect(app).toContain('console.warn("sortie-manager: bad telemetry frame", err)');
});

test("the Checked time of a profile panel is in the time of the server", () => {
  const pv = readFileSync("web/profile-views.ts", "utf8");
  // The ages on the same panel are too. The clock of the browser may be hours off.
  expect(pv).toContain("`Checked ${when(context.nowMs(), context.nowMs(), true)}`");
  expect(pv).not.toMatch(/\bnew Date\(|\bDate\.now\(/);
  expect(app).toContain("nowMs: () => serverClock.now(browserClocks.wall(), browserClocks.mono())");
  expect(app).toContain("monoMs: browserClocks.mono");
  expect(pv).toContain("context.monoMs()");
});

test("an empty or cut list says what to do next", () => {
  const lanes = readFileSync("web/lanes.ts", "utf8");
  expect(ops).toContain("No matching log entries. Adjust the filters and search again.");
  expect(ops).toContain("matching log entries. Narrow the search for older ones.");
  expect(lanes).toContain('emptyFleet || "No machine matches. Clear the filters to see the fleet."');
  expect(app).toContain('"Could not read the fleet. Retrying automatically…"');
  expect(prov).toContain("Press Retry to try again.");
});

test("Pull and Release are both disabled while either runs", () => {
  expect(app).toContain('[data-act="pull"], [data-act="release"]');
});

test("the capital of a station and the short id of a Nomad job cut no character in two", () => {
  const lanes = readFileSync("web/lanes.ts", "utf8");
  expect(lanes).toContain("String.fromCodePoint(defined(name.codePointAt(0)))");
  expect(nomad).toContain("const head8");
  // `head8` counts graphemes, or a flag or a family emoji would lose a part. Without a segmenter it counts code points.
  expect(readFileSync("grapheme.ts", "utf8")).toContain('granularity: "grapheme"');
  expect(nomad).toContain("if (!graphemeSegmenter) return");
});

test("two machines whose labels differ only in NFC and NFD both show their id", () => {
  const lanes = readFileSync("web/lanes.ts", "utf8");
  expect(lanes).toContain('const label = m.label.normalize("NFC");');
  expect(lanes).toContain('duplicates.has(m.label.normalize("NFC"))');
});

test("a launch whose terminal did not load says so in the form, or on the page once that is closed", () => {
  const start = app.indexOf(": terminal import failed");
  expect(start, "terminal import failed").not.toBe(-1);
  const block = app.slice(start, app.indexOf("const payload", start));
  expect(block).toContain('const text = "Could not launch: the terminal failed to load, so nothing was started. Reload the page, then launch again.";');
  expect(block).toContain("return explain(sent, text, text);");
});

test("a preset is lost only when its copy is in the trash, and a failure says what is still there", () => {
  // The texts live beside `mergePresets` and are tested in tests/presets.test.ts.
  expect(app).toContain('setStatus("preset-status", importRefusal(raw, storedPresets().list, parseTrash(storeGet(PRESET_TRASH_KEY))), "bad");');
  expect(app).toContain('setStatus("preset-status", "Could not import presets: browser storage is unavailable, so nothing was saved. Allow this site to store data, then Import again.", "bad");');
  expect(app).toContain('"Could not delete the preset: browser storage is unavailable, so no restore copy could be kept. The preset is still listed; allow this site to store data, then press Delete preset again."');
  expect(app).toContain('"Could not delete the preset: browser storage is unavailable. The preset is still listed (and kept in the trash); allow this site to store data, then press Delete preset again."');
  // The rule for all three (docs/recovery.md): the trash is written first, and when that fails nothing changes.
  expect(app).toContain('new Error("browser storage is unavailable, so no restore copy of the prior preset could be kept. The prior preset is still listed; allow this site to store data")');
  // `trashLost` picks what a save, an import or a delete loses (tests/presets.test.ts); each asks before its live write.
  for (const [fn, next, refusal] of [["function savePresetAs(", "(list, next)", "throw"], ["async function deleteChosenPreset(", "(list, next)", "setStatus("], ["async function importPresets(", "(existingBefore, merged)", "setStatus("]] as const) {
    const body = fnBody(fn);
    expect(body).toMatch(new RegExp(`if \\(!trashLost${next.replace(/[()]/g, "\\$&")}\\) \\{\\s+${refusal.replace("(", "\\(")}`));
    expect(body.indexOf("storeSet(PRESETS_KEY")).toBeGreaterThan(body.indexOf("trashLost("));
  }
  // A trash that cannot be read is not taken for an empty one: writing it would destroy the older copies.
  expect(app).toContain("function refuseCorruptTrash()");
  expect(app).toContain("Stored preset trash is unreadable in this browser, so nothing was changed");
  expect(app).toContain("refuseCorruptPresets() || refuseCorruptTrash()");
  expect(app).toContain("no restore copy of the presets being replaced could be kept. Nothing was changed");
});

test("saving or deleting a profile says so on the button, and every way out frees the buttons", () => {
  // A refused name returns before anything is disabled, or the editor would stay locked.
  expect(profiles).toContain('remove ? "Deleting…" : "Saving…"');
  expect(profiles).toContain("unbusy();");
  const save = profiles.slice(profiles.indexOf("async function save("));
  expect(save.indexOf("nameInvalid(true);")).toBeLessThan(save.indexOf("busy = true;"));
  // Every way out after that restores both buttons.
  expect(save.slice(save.indexOf("busy = true;"), save.indexOf("await open(true)")).match(/unbusy\(\);/g)).toHaveLength(3);
  // Only a saved script can be deleted.
  expect(profiles).toContain('delBtn.disabled = busy || !saved.has(nameEl.value.trim().normalize("NFC"));');
});

test("the buttons that delete a preset and prune show that they work", () => {
  expect(app).toContain('delBtn.setAttribute("aria-busy", "true")');
  expect(app).toContain('pruneBtn.textContent = "Pruning…"');
});

test("cancelling a Nomad submit or stop says that nothing was done", () => {
  expect(nomad).toContain("Submit cancelled. Nothing sent. Press Submit job to submit");
  expect(nomad).toContain("Stop cancelled. Nothing sent. Press Stop job to stop");
});

test("a failure of the fleet page says what failed, and what happens next", () => {
  expect(app).toContain("Could not read gauntlet stats:");
  expect(app).toContain("They are read again every minute; if this persists, check the manager logs.");
  expect(app).toContain("Could not launch:");
  expect(app).toContain("Press Launch machine to correct the form.");
  expect(app).toContain("Could not prune old sessions:");
  expect(app).toContain("Press Prune old sessions to try again.");
  expect(paseoWeb).toContain("Could not change the Paseo forward:");
  expect(artifacts).toContain("Preview truncated. Only the start of the file is shown. Download it to see the rest.");
});

test("error text drops one final period and keeps an ellipsis", () => {
  expect(dropPeriod("Wait before retrying.")).toBe("Wait before retrying");
  for (const text of ["no period", "still going...", "still going…", "sortie 0.29"]) expect(dropPeriod(text)).toBe(text);
  expect(errMessage(new Error("Wait before retrying."))).toBe("Wait before retrying");
  expect(errMessage("Down.")).toBe("Down");
  expect(prov).toContain("const errText = errMessage;");
  expect(ops).toContain("dropPeriod(e.message)");
  expect(artifacts).toContain('${dropPeriod(e instanceof Error ? e.message : "Artifact request failed")}.${');
  expect(nomad).toContain("status.textContent = `Could not read this allocation log:");
});

test("a chunk that did not load says to reload the page, whatever the browser calls the error", () => {
  for (const text of ["Failed to fetch dynamically imported module: http://127.0.0.1:7777/chunk-abc.js", "error loading dynamically imported module: http://127.0.0.1:7777/chunk-abc.js", "Importing a module script failed."]) {
    expect(errMessage(new TypeError(text))).toBe("this part of the page did not load; if sortie-manager was updated, reload the page");
  }
});

test("a failure in a dialog is red, and the actions of a dialog stand below the part that scrolls", () => {
  for (const source of [nomad, ops, artifacts, readFileSync("web/resources.ts", "utf8")]) {
    expect(source).toMatch(/[sS]tatus\.classList\.add\("bad"\);\s+\w*[sS]tatus\.textContent = (notice \? )?`/);
    expect(source).toMatch(/[sS]tatus\.classList\.remove\("bad"\)/);
  }
  // There they are always in view.
  for (const [source, last] of [[html.slice(html.indexOf('<dialog id="launch"')), 'id="launch-session"'], [doctorSrc, 'id="doctor-checks"'], [profiles, 'name="script"'], [nomad, 'id="nomad-rows"'], [artifacts, 'id="artifact-preview"'], [readFileSync("web/resources.ts", "utf8"), "<tbody "]] as const) {
    const foot = source.indexOf('class="dialog-foot"');
    expect(source.indexOf('class="dialog-body"')).toBeLessThan(foot);
    expect(source.indexOf(last), last).toBeGreaterThan(-1);
    expect(source.indexOf(last), last).toBeLessThan(foot);
  }
  expect(panels).toMatch(/\n\.dialog-body \{[^}]*flex: 1 1 auto;[^}]*overflow: auto;/);
  expect(panels).toMatch(/\n\.dialog-foot \{ flex: none;/);
});

test("Refresh samples says that it samples, and which machines failed", () => {
  expect(resources).toContain('beginBusy(refreshBtn, "Sampling…", refreshLabel)');
  expect(resources).toContain("Could not sample ");
  expect(resources).toContain("Press Refresh samples to try again");
});

test("Refresh readings says that it reads", () => {
  const pv = readFileSync("web/profile-views.ts", "utf8");
  expect(pv).toContain('refresh.textContent = "Checking…"');
  expect(pv).toContain("refresh.textContent = refreshLabel");
  expect(pv).toContain('refresh.setAttribute("aria-busy", "true")');
});

test("a folded dock says how many terminals it holds, and an update runs on without its tab", () => {
  const term = readFileSync("web/term.ts", "utf8");
  expect(term).toContain("Show ${open} terminals");
  expect(term).toContain('"Show 1 terminal"');
  expect(term).toContain("The update keeps running without this tab");
  expect(term).toContain('params.kind === "components" && params.mode !== "check"');
});

test("a failed read of a machine says when it is read again, or what to press", () => {
  expect(app).toContain("Could not read this machine's status:");
  expect(app).toContain("Press Refresh fleet, under the map, to ask again");
  expect(app).toContain("Could not read the ${profile} profile:");
  expect(app).toContain("It retries every 30 seconds; close the machine and open it again to retry now");
  expect(app).toContain("Could not end ${comm} (pid ${pid}) on ${shortName(i)}:");
  expect(app).toContain('Press End ${comm}, pid ${pid} to try again');
  expect(app).toContain("Could not read gauntlet stats: ${errMessage(e)}. They are read again every minute; if this persists, check the manager logs.");
  expect(artifacts).toContain("Check your downloads if the save prompt does not appear");
});

test("what came of a cancelled queue stays over the next polls", () => {
  // The line is written again every second, so the outcome is kept in `notice`.
  expect(prov).toContain('let notice = "";');
  expect(prov).toContain("say(notice || (jobs.length");
  expect(prov).toContain('beginBusy(button, "Cancelling…", "Cancel queued copies")');
  expect(prov).toContain("`Cancelled ${cancelled} queued ${cancelled === 1 ? \"copy\" : \"copies\"}.");
  expect(prov).toContain("No copy was waiting any more, so nothing was cancelled.");
  expect(prov).toContain("Press Cancel queued copies to try again");
});

test("what came of a Nomad submit or stop stays over the reload of the list", () => {
  // A list that then fails to load must not read as if the submit had failed.
  expect(nomad).toContain('let notice = "";');
  expect(nomad).toContain("`Submitted ${job} to Nomad");
  expect(nomad).toContain("`Stopped ${job} in Nomad");
  expect(nomad).toContain("The allocation list could not be reloaded:");
});

test("a failed artifact listing can be tried again in the dialog", () => {
  expect(artifacts).toContain('id="artifact-retry" hidden>Retry listing</button>');
  expect(artifacts).toContain("retry.hidden = !listFailed;");
  expect(artifacts).toContain('retry.onclick = () => void load("list");');
});

test("the rows left out of a card of the start page open in place, and stay open over a rebuild", () => {
  const insights = readFileSync("web/insights.ts", "utf8");
  const pv = readFileSync("web/profile-views.ts", "utf8");
  expect(insights).toContain("function folding<T>(title: string, className: string, items: readonly T[], build: (item: T) => HTMLElement, keep: number, collapsed: (rest: number) => string, fold = `Fold to ${DASH_ROWS} rows`)");
  expect(insights).toContain("more.textContent = open ? fold : collapsed(tail.length);");
  expect(insights).toContain("if (open && rest === null)");
  expect(insights).toContain("const dashExpanded = new Set<string>();");
  expect(insights).toContain("`and ${h.restGroups} more with ${machines(h.restMachines)}`");
  expect(insights).toContain("`and ${rest} more`");
  expect(pv).toContain("more on its page`");
  expect(panels).toContain("#profiles .dialog-body { grid-template-columns: minmax(0, 1fr); }");
});

test("a screenshot, the clipboard and Fullscreen say what came of the press", () => {
  const desktop = readFileSync("web/desktop.ts", "utf8");
  expect(desktop).toContain('refused.textContent = `Screenshot saved as desktop-${id}.png.`;');
  expect(desktop).toContain("No screenshot: the desktop gave no image. Press Screenshot to try again once connected.");
  expect(desktop).toContain("Clipboard text sent to the machine.");
  expect(desktop).toContain("Allow clipboard access, then press Send clipboard to try again.");
  expect(desktop).toContain("Fullscreen is disabled in this browser. Use the browser window instead.");
  expect(desktop).toContain("Press Fullscreen to try again.");
});

test("a queue that did not load can be read again in the dialog", () => {
  expect(prov).toContain("retry.hidden = false;");
  expect(prov).toContain('retry.addEventListener("click", () => { failures = 0; void refresh(); });');
});

test("an import says how many presets are new", () => {
  expect(app).toContain("Imported presets: ${merged.length} saved, ${added} of them new.");
});

test("a full wall says how to see the other desktops", () => {
  expect(wall).toContain("Showing the first ${WALL_MAX} of ${running.length} running machines. Tick or filter in the fleet list to show the others.");
});

test("an empty wall is checked again with one press", () => {
  // Its other button says Hide desktops by then, and would take two.
  expect(wall).toContain('"Check again"');
  expect(wall).toContain("hideWall(); toggle.click();");
  expect(wall).toContain("then press Check again.");
  // A preview that fails names the button of the wall: the start page has no Desktop button.
  expect(app).toContain('${thumbnail ? "Show desktops" : "Desktop"}');
});

test("a pressed button says what it is doing", () => {
  const domSrc = readFileSync("web/dom.ts", "utf8");
  expect(domSrc.slice(domSrc.indexOf("export function beginBusy("))).toContain('btn.setAttribute("aria-busy", "true")');
  expect(doctor).toContain('runBtn.textContent = "Checking…"');
  expect(wall).toContain('toggle.textContent = "Connecting to live desktops…"');
  expect(ops).toContain('beginBusy(searchBtn, "Searching…", "Search")');
  expect(ops).toContain('beginBusy(timelineBtn, "Reading…", "Refresh")');
  expect(history).toContain('beginBusy(refresh, "Reading…", "Refresh")');
  expect(nomad).toContain('beginBusy(readLog, "Reading…", readLogIdle)');
  // Another task or stream takes its first label back.
  expect(nomad).toContain("if (request === logRequest) { endBusy(); idleReadLog(); }");
  expect(artifacts).toContain('"Downloading…"');
  expect(artifacts).toContain('b.setAttribute("aria-busy", "true")');
  expect(nomad).toContain('action === "run" ? "Submitting…"');
  expect(nomad).toContain('action === "stop" ? "Stopping…"');
  expect(paseoWeb).toContain('starting ? "Starting…" : "Start Paseo forward"');
  expect(paseoWeb).toContain('stopping ? "Stopping…" : "Stop Paseo forward"');
});

test("a stored choice finds its option in either spelling, NFC or NFD", () => {
  // A directory of profiles on macOS lists NFD, sortie may say NFC, and a preset may hold either.
  const pick = app.slice(app.indexOf("function pickOption"), app.indexOf("function describeByStatus"));
  expect(pick).toContain('v.normalize("NFC") === want.normalize("NFC")');
  const apply = app.slice(app.indexOf("function applyPreset"), app.indexOf("function savePresetAs"));
  expect(apply).toContain('v.normalize("NFC") === p.form[k].normalize("NFC")');
  expect(apply).toContain("instanceof HTMLSelectElement");
  expect(fnBody("function notOffered(")).toContain('list.value.normalize("NFC") !== value.normalize("NFC")');
  expect(app).toContain('`custom:${c.name}`.normalize("NFC") === profile.normalize("NFC")');
});

test("Export presets with none saved writes no file and says so", () => {
  // A file with an empty list would pass for a backup.
  const exportFn = fnBody("function exportPresets(");
  expect(exportFn).toContain('if (!list.length) { setStatus("preset-status", "No presets to export. Save a preset first, then Export presets."); return; }');
  expect(exportFn).toContain("downloadPresets(list, browserTimers)");
});

test("the sign-in page shows what the link looks like", () => {
  const login = readFileSync("src/loginpage.ts", "utf8");
  expect(login).toContain("Paste the whole link that sortie-manager printed at startup into the address bar, with its token: /login#…token…");
});

test("a name that may be cut short has all of it in its title", () => {
  const insights = readFileSync("web/insights.ts", "utf8");
  const alerts = readFileSync("web/alerts.ts", "utf8");
  expect(app).toContain("const name = shortName(i);");
  expect(app).toContain("repoSpan.title = name");
  expect(app).toContain('profileSpan.title = [i.repo, memo.hub, i.branch, i.profile, i.id].filter(Boolean).join(" · ")');
  expect(app).toContain("groupName.title = name");
  expect(insights).toContain('el("span", { className: "name", title: name }, name)');
  expect(insights).toContain("nameSpan.title = shortName(i)");
  expect(insights).toContain("whereSpan.title = hubOf(i)");
  expect(alerts).toContain("name.title = event.name");
  expect(alerts).toContain("head.title = newest");
});

test("a start page without a match offers to clear the filters and the view", () => {
  const empty = app.slice(app.indexOf("function emptyDashboard"), app.indexOf("async function paintDashboard"));
  expect(empty).toContain('"Clear filters"');
  expect(empty).toContain('view.value = "";');
  expect(app).toContain("emptyDashboard()");
});

test("Save as preset pressed again closes the name row, and Cancel gives the focus back", () => {
  const toggle = app.slice(app.indexOf('\n$("preset-save").addEventListener'), app.indexOf('\n$("preset-name-save")'));
  expect(toggle).toContain("if (!row.hidden) {");
  expect(toggle).toContain("row.hidden = true;");
  expect(toggle).toContain('"Preset save cancelled. Nothing saved. Press Save as preset to save again."');
  const cancel = app.slice(app.indexOf('document.getElementById("preset-name-cancel")'), app.indexOf('\n$("preset-name").addEventListener("keydown"'));
  expect(cancel).toContain('"Preset save cancelled. Nothing saved. Press Save as preset to save again."');
  expect(cancel).toContain('$<HTMLButtonElement>("preset-save").focus()');
});

test("the page says how to tick a range, and that Escape cleared the filter", () => {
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
  expect(machine).toContain('if (isProcessList(text)) pre.className = "columns";');
  expect(machineCss).toContain(":where(#machine-body) .cell pre.columns { white-space: pre; }");
  expect(machineCss).toMatch(/\.cell pre \{[^}]*white-space: pre-wrap;/);
  // An unwrapped line that runs past the card shows that it continues.
  expect(machineCss).toMatch(/\.cell pre \{[^}]*overflow: auto; text-overflow: ellipsis;/);
});

test("the telemetry average counts one sample in the singular", () => {
  expect(telemetry).toContain('${samples} sample${samples === 1 ? "" : "s"}`');
});

test("a reading of the machine page is dim only where it is n/a", () => {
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
  // Both modules build their cells and facts with these two.
  expect(fnIn(telemetry, "function showReadings(")).toContain("const value = dd(text);");
  expect(telemetry).toContain("const cpu = num(load);");
  expect(telemetry).not.toContain('el("td", { className: "num');
  expect(machine).toContain("remoteText(dd(v))");
  // The machine page never loads panels.css, so the one colour rule for tables and facts is in style.css.
  expect(readFileSync("web/style.css", "utf8")).toContain("td.missing, dd.missing { color: var(--dim); }");
  for (const lazy of ["panels", "insights"]) expect(readFileSync(`web/${lazy}.css`, "utf8")).not.toContain("td.missing");
});

test("the frames of the charts cover what the canvas draws outside their round corners", () => {
  // The canvas lies behind the frames and no frame clips it: the row it draws in has square corners, and the round ones below stand on an opaque panel.
  expect(machineCss).not.toMatch(/\.scope-row \{[^}]*border-radius/);
  expect(machineCss).toMatch(/\.under \{[^}]*background: var\(--panel\);/);
  expect(machineCss).toMatch(/\.instrument \{[^}]*overflow: hidden;/);
});

test("Profiles and Nomad have their status line in the row of the actions", () => {
  // They write one for every action, and there it moves nothing above it.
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
  // An answer older than one already shown is dropped, but not one that a newer question has overtaken: a launch
  // picks its machine out of its own list, also when a poll starts meanwhile.
  // The toast for a machine that left names the pick as the answer lands, not as the request went out.
  const refresh = fnBody("async function refreshFleet(");
  expect(refresh.indexOf("was = current()")).toBeGreaterThan(refresh.indexOf("if (gen < fleetShown) return;"));
  expect(refresh.indexOf("was = current()")).toBeLessThan(refresh.indexOf("items = fresh;"));
});

test("the machine page keeps no card, lamp or run of what it showed before", () => {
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

test("a launch or a reload does not pick the open machine again, which would close it", () => {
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
  expect(render).toContain("group:${name}");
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
  expect(read).not.toContain("setStatus(");
  expect(read).toContain('settled("Could not read this machine\'s status");');
  expect(fnBody("function settled(")).toContain('if ($("action-status").textContent.startsWith(start)) setStatus("action-status", "");');
  // Two reads of one machine overlap when its state changes: the older answer must not win.
  expect(read.match(/gen (!==|===) statusGen/g)).toHaveLength(2);
  expect(app).toContain('report("GPU lost. Using plain graphics.")');
  // Both views report one lost device, and the second told of it again; picking a renderer clears the line.
  expect(app).toContain("const lost = () => {\n        if (gen !== graphicsGen) return;");
  expect(app).toContain('settled("GPU lost");');
  // A map that is drawn after all takes back what said that it is not.
  expect(fnBody("function publishViews(")).toContain('settled("Plain graphics failed");');
  expect(fnBody("function drawTopology(")).toContain('settled("The map could not be drawn");');
  expect(app).toContain('report("Plain graphics failed to load, ');
  // Every redraw retries these two chunks, so their failure would come back over the line at each poll.
  expect(fnBody("function drawTopology(")).toContain('if (!$("action-status").textContent) setStatus("action-status", `The map could not be drawn: ');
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
  expect(app).toContain('const watching = (): boolean => !document.hidden || $<HTMLInputElement>("activity-notify").checked;');
  expect(app).toContain("if (watching()) void refreshFleet()");
});

test("the graphics choice holds for the page when storage refuses it", () => {
  // The mount read the choice back from storage, so with storage full or blocked Plain did nothing.
  expect(app.match(/storeGet\(MODE_KEY\)/g)).toHaveLength(1);
  expect(app).toContain("const setMode = (to: string) => { mode = to; storeSet(MODE_KEY, to); };");
  expect(app).toContain("setMode(r.value);");
  // A lost GPU ends Full graphics for this page. The stored choice stays, for the next visit.
  expect(app).toMatch(/\n\s+mode = "potato";/);
  expect(app.match(/\bsetMode\([^)]*\)/g)).toEqual(["setMode(r.value)"]);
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
  expect(fnBody("function memoOf(")).toContain("traits: traits(i, hub)");
  expect(row).toContain("rowLine(memo.traits, common, name, group");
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
    ["shell", /^(#|:root$|\.(bar|deck|bulk|activity|activity-[a-z]+|fleet|fleet-tools|fleet-head|search|dash-row|dock|lamp|badge)(?![\w-]))/],
    ["desktop", /^\.(dock|desktop-[a-z]+|wall-screen|pane\.desktop)(?![\w-])/],
    ["machine", /^(body:not\(\.potato\) )?(#|:is\(#|:where\(#machine-body\)|\.(actions|machine-head|machine-name|records|field)(?![\w-]))/],
    // A font face has no selector; its family is named in no other sheet.
    ["win2k", /^((:root|:where\()?\[data-theme="win2k"\]|@font-face$)/],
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
  const faces = [...readFileSync("web/win2k.css", "utf8").matchAll(/@font-face \{ font-family: "([^"]+)"/g)].map(([, name]) => name ?? "");
  expect(faces.length).toBeGreaterThan(0);
  for (const sheet of ["style", "panels", ...areas.map(([name]) => name).filter((name) => name !== "win2k")]) for (const face of faces) expect(readFileSync(`web/${sheet}.css`, "utf8"), sheet).not.toContain(face);
});

test("runs replacements keep visibleMemo sound, updateSubmits clears on any exit code, and polls coalesce with backoff", () => {
  const drop = fnBody("function dropStoppedRuns(");
  expect(drop).toContain("next ??= { ...runs };");
  expect(drop).not.toContain("delete runs[");
  const gauntlet = fnBody("async function refreshGauntlet(");
  const catchPart = gauntlet.slice(gauntlet.indexOf("} catch (e) {"));
  expect(catchPart).toContain("next ??= { ...runs };");
  expect(catchPart).not.toContain("runs[id] ??=");
  const act = fnBody("async function act(");
  expect(act).toContain("if (code !== null) clearSubmitKey(updateSubmits, i.id);");
  expect(act).not.toContain("if (code === 0) clearSubmitKey(updateSubmits, i.id);");
  expect(app).toContain("if (!filterRaf) filterRaf = requestAnimationFrame(() => { filterRaf = 0; renderFleet(); });");
  expect(app).toContain("if (!pollDue(fleetPoll)) return;");
  expect(app).toContain("if (!document.hidden && pollDue(gauntletPoll)) void refreshGauntlet();");
  expect(app).toContain("if (selected === id && !document.hidden && pollDue(probePoll)) void probe(id, i.profile);");
});

test("Windows 2000 theme loads lazily, toggles data-theme, and carries its vendored notice", () => {
  expect(html).toContain('id="theme-toggle"');
  expect(html).toContain('aria-pressed="false"');
  expect(app).toContain('const THEME_KEY = "sortie-manager.theme"');
  expect(app).toContain('import("./win2k.ts")');
  expect(app).toContain('document.documentElement.dataset.theme = "win2k"');
  expect(app).toContain("delete document.documentElement.dataset.theme");
  const loader = readFileSync("web/win2k.ts", "utf8");
  expect(loader).toContain("./win2k/win2k-core.min.css");
  expect(loader).toContain("./win2k/displays.min.css");
  expect(loader).toContain("./win2k/native.min.css");
  expect(loader).toContain("./win2k.css");
  const license = readFileSync("web/win2k/LICENSE", "utf8");
  expect(license).toContain("MIT License");
  const notice = readFileSync("NOTICE", "utf8");
  expect(notice).toContain("win2kcss");
});

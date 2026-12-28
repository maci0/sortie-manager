import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { openArtifacts } from "../web/artifacts.ts";
import { heldText, launchPlan, type Plan } from "../web/launch.ts";
import { mountDoctor, verdict } from "../web/doctor.ts";
import { keepFocus } from "../web/dom.ts";
import { mountHistory } from "../web/history.ts";
import { mountNomad } from "../web/nomad.ts";
import { mountPaseo } from "../web/paseo.ts";
import { mountProfiles, type ProfileList } from "../web/profiles.ts";
import { provisioningPanel } from "../web/provisioning.ts";
import { resourceOverview } from "../web/resources.ts";
import { released } from "../web/timers.ts";
import { hideWall, wallCard } from "../web/wall.ts";
import { FakeElement, held, installDom, settle } from "./fixtures/fake-dom.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";

// The lazily loaded dialogs run here against their own markup and a held network,
// so each test orders the responses, poll ticks and key presses it is about.

let dom: ReturnType<typeof installDom>;
beforeEach(() => { dom = installDom(); });
afterEach(() => dom.restore());

const errMessage = (e: unknown) => e instanceof Error ? e.message : String(e);
const text = (id: string) => dom.get(id).textContent;
const isBad = (id: string) => dom.get(id).classList.contains("bad");

type Call = { path: string; method: string; answer: ReturnType<typeof held<unknown>> };

function nomadDialog() {
  const calls: (Call & { key: string | null })[] = [];
  const asked: ReturnType<typeof held<boolean>>[] = [];
  const timers = fakeTimers();
  // `app.ts` `submitKey`: a key is held per scope until its payload changes or it is cleared.
  const keys = new Map<string, { key: string; payload: string }>();
  let minted = 0;
  const submitKey = (scope: string, payload: string) => {
    let entry = keys.get(scope);
    if (entry?.payload !== payload) keys.set(scope, entry = { key: `key-${++minted}`, payload });
    return entry.key;
  };
  const open = mountNomad(
    ["web", "batch"],
    <T>(path: string, init?: RequestInit) => {
      const answer = held<unknown>();
      calls.push({ path, method: init?.method ?? "GET", key: new Headers(init?.headers).get("idempotency-key"), answer });
      return answer.promise as Promise<T>;
    },
    () => { const a = held<boolean>(); asked.push(a); return a.promise; },
    submitKey, (scope) => { keys.delete(scope); }, timers,
  );
  const last = () => calls.at(-1) as (typeof calls)[number];
  return {
    calls, asked, open, last,
    async tick(ms = 5000) { timers.advance(ms); await settle(); },
    async answer(rows: string, tasks: string[] = [], call = last()) {
      call.answer.resolve({ total: tasks.length, scheduling: { reason: rows, failures: [] }, allocations: tasks.map((t) => ({ id: `${t}-id`, node: null, session: null, tasks: [t], state: "running", reason: "", cpu: null, rss: null })) });
      await settle();
    },
    async fail(message: string, call = last()) { call.answer.reject(new Error(message)); await settle(); },
    async confirm(ok: boolean) { asked.at(-1)?.resolve(ok); await settle(); },
  };
}

test("a Nomad poll tick during a slow first load leaves that load's outcome on screen", async () => {
  const n = nomadDialog();
  n.open();
  expect(text("nomad-status")).toBe("Reading Nomad jobs…");
  await n.tick();
  expect(n.calls).toHaveLength(1);
  await n.answer("Ready");
  expect(text("nomad-status")).toBe("");
  expect(text("nomad-rows")).toContain("Ready");
});

test("the Nomad dialog counts the allocations it shows, and says of how many only where some are left out", async () => {
  const n = nomadDialog();
  n.open();
  await settle();
  const counted = async (shown: number, total: number) => {
    n.last().answer.resolve({ total, scheduling: null, allocations: Array.from({ length: shown }, (_, i) => ({ id: `a${i}`, node: null, session: null, tasks: [], state: "running", reason: "", cpu: null, rss: null })) });
    await settle();
    const rows = text("nomad-rows");
    await n.tick();
    return /(?:No|Latest .*|\d+) allocations?/.exec(rows.replace("Scheduling details unavailable", ""))?.[0];
  };
  expect([await counted(0, 0), await counted(1, 1), await counted(3, 3), await counted(3, 12)]).toEqual(["No allocations", "1 allocation", "3 allocations", "Latest 3 of 12 allocations"]);
});

test("a slow first Nomad load that fails after a poll tick still names its failure", async () => {
  const n = nomadDialog();
  n.open();
  await n.tick();
  await n.fail("HTTP 502");
  expect(text("nomad-status")).toBe("Could not load Nomad jobs: HTTP 502. Press Refresh to try again.");
  expect(isBad("nomad-status")).toBe(true);
});

test("a refused Nomad submit or stop says what failed, and later polls leave the list and that line", async () => {
  for (const [button, failure] of [
    ["nomad-run", "Could not submit web to Nomad: HTTP 502. Press Submit job to try again."],
    ["nomad-stop", "Could not stop web in Nomad: HTTP 502. Press Stop job to try again."],
  ] as const) {
    dom.restore();
    dom = installDom();
    const n = nomadDialog();
    n.open();
    await n.answer("Ready");
    dom.get(button).click();
    // The confirmation stays open past a poll tick.
    await n.tick();
    await n.confirm(true);
    expect(n.last().method).toBe("POST");
    await n.fail("HTTP 502");
    expect(text("nomad-status")).toBe(failure);
    expect(isBad("nomad-status")).toBe(true);
    expect(text("nomad-rows")).toContain("Ready");
    await n.tick();
    await n.answer("Ready");
    expect(text("nomad-status")).toBe(failure);
    expect(isBad("nomad-status")).toBe(true);
  }
});

test("a Nomad submit whose answer was lost keeps its key for the retry, but not past a stop", async () => {
  const n = nomadDialog();
  n.open();
  await n.answer("Ready");
  const press = async (button: string, evaluation?: string) => {
    dom.get(button).click();
    await n.confirm(true);
    const { key, method, answer } = n.last();
    expect(method).toBe("POST");
    if (evaluation) {
      answer.resolve({ evaluation });
      await settle();
      await n.answer("Ready");
    } else await n.fail("network");
    return key;
  };
  const lost = await press("nomad-run");
  expect(await press("nomad-run")).toBe(lost);
  await press("nomad-stop", "e2");
  // Under the old key the server would repeat the first submit's answer and start nothing.
  expect(await press("nomad-run", "e3")).not.toBe(lost);
});

test("a Nomad poll that fails while an outcome is shown says so once, and the next good poll clears it", async () => {
  const n = nomadDialog();
  n.open();
  await n.answer("Ready");
  dom.get("nomad-run").click();
  await n.confirm(true);
  n.last().answer.resolve({ evaluation: "e1" });
  await settle();
  await n.answer("Placed");
  const outcome = "Submitted web to Nomad, evaluation e1.";
  expect(text("nomad-status")).toBe(outcome);
  await n.tick();
  await n.fail("HTTP 502");
  expect(text("nomad-status")).toBe(`${outcome} The allocation list could not be reloaded: HTTP 502. Press Refresh to try again.`);
  await n.tick(5000);
  await n.fail("HTTP 503");
  expect(text("nomad-status")).toContain("HTTP 502");
  await n.tick(5000);
  expect(n.calls).toHaveLength(5); // backed off to 10s after second failure
  await n.tick(5000);
  await n.answer("Placed");
  expect(text("nomad-status")).toBe(outcome);
  expect(isBad("nomad-status")).toBe(false);
});

test("a Nomad poll leaves the controls usable, and a choice made during it wins", async () => {
  const n = nomadDialog();
  n.open();
  await n.answer("web is ready");
  const select = dom.get("nomad-job");
  select.focus();
  await n.tick();
  const poll = n.last();
  expect(dom.document.activeElement.id).toBe("nomad-job");
  expect(["nomad-job", "nomad-run", "nomad-stop", "nomad-refresh"].filter((id) => dom.get(id).disabled)).toEqual([]);
  select.choose("batch");
  expect(n.last().path).toBe("nomad?job=batch");
  await n.answer("batch is ready");
  await n.answer("web is late", [], poll);
  expect(text("nomad-rows")).toContain("batch is ready");
  // The load the choice started gives the select its focus back.
  expect(dom.document.activeElement.id).toBe("nomad-job");
});

test("a Nomad poll does not re-enable Read log while a read is in flight", async () => {
  const n = nomadDialog();
  n.open();
  await n.answer("Ready", ["app"]);
  dom.get("nomad-read-log").click();
  const read = n.last();
  await n.tick();
  await n.answer("Ready", ["app"]);
  expect(text("nomad-read-log")).toBe("Reading…");
  expect(dom.get("nomad-read-log").disabled).toBe(true);
  read.answer.resolve({ text: "line", truncated: false });
  await settle();
  expect(text("nomad-log-text")).toBe("line");
  expect(dom.get("nomad-read-log").disabled).toBe(false);
});

test("a Nomad snapshot held back for the task select is dropped once the list fails to load", async () => {
  const n = nomadDialog();
  n.open();
  await n.answer("first", ["app"]);
  dom.get("nomad-task").focus();
  await n.tick();
  await n.answer("second", ["app"]);
  await n.tick();
  await n.fail("HTTP 502");
  dom.get("nomad-stream").focus();
  expect(text("nomad-rows")).toBe("");
  await n.tick();
  await n.answer("third", ["app"]);
  expect(text("nomad-rows")).toContain("third");
});

test("Read log is ready again once its read no longer counts", async () => {
  // Each of these drops the answer of the read in flight.
  const drops: ((n: ReturnType<typeof nomadDialog>) => Promise<void> | void)[] = [
    () => dom.get("nomad-job").choose("batch"),
    async (n) => { dom.get("nomad").close(); await settle(); n.open(); },
    (n) => n.tick(), // the allocation being read is gone from the next list
  ];
  for (const drop of drops) {
    const n = nomadDialog();
    n.open();
    await n.answer("Ready", ["app"]);
    dom.get("nomad-read-log").click();
    const read = n.last();
    await drop(n);
    await n.answer("Ready", ["db"]);
    expect([text("nomad-read-log"), dom.get("nomad-read-log").disabled]).toEqual(["Read log", false]);
    dom.get("nomad-read-log").click();
    read.answer.resolve({ text: "stale", truncated: false });
    await settle();
    expect([text("nomad-read-log"), text("nomad-log-text")]).toEqual(["Reading…", "Reading allocation log…"]);
    dom.get("nomad").remove();
  }
});

test("a failed Nomad poll keeps the log being read, its task and the keyboard focus", async () => {
  const n = nomadDialog();
  n.open();
  await n.answer("Ready", ["app", "db"]);
  dom.get("nomad-task").choose("db-id/db");
  dom.get("nomad-read-log").click();
  n.last().answer.resolve({ text: "line", truncated: false });
  await settle();
  dom.get("nomad-log-text").focus();
  const reading = () => [text("nomad-log-text"), dom.get("nomad-task").value, dom.get("nomad-logs").hidden, dom.document.activeElement.id];
  const before = ["line", "db-id/db", false, "nomad-log-text"];
  expect(reading()).toEqual(before);
  await n.tick();
  await n.fail("HTTP 502");
  expect(text("nomad-status")).toContain("Could not load Nomad jobs: HTTP 502.");
  expect(reading()).toEqual(before);
  await n.tick();
  await n.answer("Ready", ["app", "db"]);
  expect(reading()).toEqual(before);
});

test("a Nomad list a failed poll emptied comes back while the task select holds focus", async () => {
  const n = nomadDialog();
  n.open();
  await n.answer("first", ["app", "db"]);
  dom.get("nomad-task").focus();
  await n.tick();
  await n.fail("HTTP 502");
  expect(text("nomad-rows")).toBe("");
  await n.tick();
  await n.answer("second", ["app", "db"]);
  expect(text("nomad-status")).toBe("");
  expect(text("nomad-rows")).toContain("second");
  // A list on screen still waits for focus to leave the select.
  await n.tick();
  await n.answer("third", ["app", "db"]);
  expect(text("nomad-rows")).toContain("second");
  expect(dom.document.activeElement.id).toBe("nomad-task");
});

test("a failed Nomad log read does not silence the next list failure", async () => {
  const n = nomadDialog();
  n.open();
  await n.answer("Ready", ["app"]);
  await n.tick();
  await n.fail("HTTP 502");
  dom.get("nomad-read-log").click();
  await n.fail("HTTP 502");
  expect(text("nomad-status")).toContain("Could not read this allocation log: HTTP 502.");
  await n.tick();
  await n.answer("Ready", ["app"]);
  await n.tick();
  await n.fail("HTTP 503");
  expect(text("nomad-rows")).toBe("");
  expect(text("nomad-status")).toBe("Could not load Nomad jobs: HTTP 503. Press Refresh to try again.");
});

/** An `api` whose calls are answered by hand, newest last. */
function heldApi() {
  const calls: Call[] = [];
  const api = <T>(path: string, init?: RequestInit) => {
    const answer = held<unknown>();
    calls.push({ path, method: init?.method ?? "GET", answer });
    return answer.promise as Promise<T>;
  };
  const last = () => calls.at(-1) as Call;
  return {
    calls, api,
    async answer(v: unknown, call = last()) { call.answer.resolve(v); await settle(); },
    async fail(message: string, call = last()) { call.answer.reject(new Error(message)); await settle(); },
  };
}

function provisioning() {
  const net = heldApi();
  const timers = fakeTimers();
  const open = provisioningPanel(net.api, () => {}, timers);
  const dialog = dom.get("provisioning");
  const status = dialog.querySelector("[role=status]") as FakeElement;
  const writes: string[] = [];
  open();
  return {
    net, dialog, status, writes,
    retry: dialog.querySelector(".mini") as FakeElement,
    async tick() { timers.advance(1000); await settle(); },
    /** Records every write to the live region from here on. */
    watch() {
      const set = status.replaceChildren.bind(status);
      status.replaceChildren = (...kids) => { writes.push(kids.join("")); set(...kids); };
    },
  };
}

test("the provisioning poll writes its live region only when the text changes", async () => {
  const p = provisioning();
  await p.net.answer({ jobs: [] });
  p.watch();
  for (let i = 0; i < 3; i++) { await p.tick(); await p.net.answer({ jobs: [] }); }
  expect(p.writes).toEqual([]);
  p.dialog.close();
});

test("a pressed Cancel stays on the page until it is released, however the queue changes", async () => {
  const p = provisioning();
  const jobs = (started: number) => ({ jobs: [{ id: "a", from: "ledger", copies: ["queued", started ? "started" : "running"].map((state) => ({ state })) }] });
  await p.net.answer(jobs(0));
  const cancel = p.dialog.querySelector("[data-cancel]") as FakeElement;
  dom.document.pressed = cancel;
  await p.tick();
  await p.net.answer(jobs(1));
  expect(cancel.isConnected).toBe(true);
  dom.document.pressed = null;
  dom.document.fire("pointerup");
  await p.tick();
  await p.net.answer(jobs(1));
  const job = p.dialog.querySelector(".job");
  expect(job?.querySelector(".job-head")?.textContent).toContain("1 of 2 machines from ledger started");
  expect(job?.querySelector(".tally")?.children.map((s) => s.textContent)).toEqual(["1 started", "1 queued"]);
  // One cell for each copy, in the words of the lamps, and the same for a screen reader.
  const bar = job?.querySelector(".state-bar");
  expect(bar?.children.map((c) => c.className)).toEqual(["queued", "running"]);
  expect([bar?.getAttribute("role"), bar?.getAttribute("aria-valuetext"), bar?.hasAttribute("aria-hidden")]).toEqual(["progressbar", "1 of 2", false]);
  p.dialog.close();
});

test("a rebuild waits for the release of what is pressed, two seconds at most", async () => {
  const timers = fakeTimers();
  let done = 0;
  const wait = async () => { done = 0; void released(timers).then(() => { done = 1; }); await settle(); };
  const pass = async (ms: number) => { for (let t = 0; t < ms; t += 100) { timers.advance(100); await settle(); } };
  await wait();
  expect(done).toBe(1); // nothing is pressed
  const button = dom.document.createElement("button");
  dom.document.body.append(button);
  dom.document.pressed = button;
  await wait();
  await pass(500);
  expect(done).toBe(0);
  dom.document.pressed = null;
  dom.document.fire("pointerup");
  timers.advance(0);
  await settle();
  expect(done).toBe(1);
  dom.document.pressed = button; // left set by a context menu
  await wait();
  await pass(1900);
  expect(done).toBe(0);
  await pass(100);
  expect(done).toBe(1);
});

test("a dead provisioning endpoint is announced once and keeps its retry button and focus", async () => {
  const p = provisioning();
  expect(p.status.textContent).toBe("Reading the queue…");
  await p.net.fail("HTTP 502");
  expect(p.status.textContent).toBe("Could not read the queue: HTTP 502. Press Retry to try again.");
  expect(p.status.classList.contains("bad")).toBe(true);
  p.retry.focus();
  p.watch();
  for (let i = 0; i < 3; i++) {
    await p.tick();
    expect(p.retry.hidden).toBe(false);
    await p.net.fail("HTTP 502");
  }
  expect(p.writes).toEqual([]);
  expect(dom.document.activeElement).toBe(p.retry);
  // Pressing the button answers at once, and a good answer leaves focus in the dialog.
  p.retry.click();
  expect(p.status.textContent).toBe("Reading the queue…");
  await p.net.answer({ jobs: [] });
  expect(p.retry.hidden).toBe(true);
  expect(p.dialog.contains(dom.document.activeElement)).toBe(true);
  p.dialog.close();
});

test("cancelling queued copies keeps keyboard focus in the dialog, whether it lands or fails", async () => {
  const p = provisioning();
  const jobs = (state: string) => ({ jobs: [{ id: "j1", from: "ledger", copies: [{ state }] }] });
  const cancel = () => p.dialog.querySelector("[data-cancel]") as FakeElement;
  await p.net.answer(jobs("queued"));
  cancel().focus();
  cancel().click();
  await p.net.fail("HTTP 502");
  expect(p.status.textContent).toContain("Could not cancel queued copies: HTTP 502.");
  expect(dom.document.activeElement).toBe(cancel());
  cancel().click();
  await p.net.answer({ id: "j1" });
  await p.net.answer(jobs("cancelled"));
  expect(p.dialog.contains(dom.document.activeElement)).toBe(true);
  p.dialog.close();
});

test("an artifact preview closed mid-read does not leave its busy label on the next open", async () => {
  const g = globalThis as { fetch: unknown };
  const real = g.fetch;
  const replies: ReturnType<typeof held<Response>>[] = [];
  g.fetch = () => { const r = held<Response>(); replies.push(r); return r.promise; };
  const list = async () => { replies.at(-1)?.resolve(Response.json({ entries: [{ path: "report.txt", size: 18 }], truncated: false })); await new Promise((r) => setTimeout(r)); };
  try {
    openArtifacts("20261211-122115", null, fakeTimers());
    await list();
    for (const [button, idle] of [["artifact-read", "Preview text"], ["artifact-download", "Download"]] as const) {
      expect(text(button)).toBe(idle);
      dom.get(button).click();
      expect(text(button)).not.toBe(idle);
      dom.get("artifacts").close();
      openArtifacts("20261211-130000", null, fakeTimers());
      await list();
      expect(text(button)).toBe(idle);
      expect(dom.get(button).disabled).toBe(false);
    }
  } finally {
    g.fetch = real;
  }
});

test("artifacts reopened after a listing keep focus in the dialog when the next one is empty or fails", async () => {
  const g = globalThis as { fetch: unknown };
  const real = g.fetch;
  const listing = Response.json({ entries: [{ path: "report.txt", size: 18 }], truncated: false });
  const empty = Response.json({ entries: [], truncated: false });
  const refused = Response.json({ error: { message: "ssh refused" } }, { status: 502 });
  const open = async (r: Response) => { g.fetch = async () => r; openArtifacts("20261211-122115", null, fakeTimers()); const at = dom.document.activeElement.textContent; await new Promise((done) => setTimeout(done)); return at; };
  try {
    for (const next of [empty, refused]) {
      await open(listing.clone());
      expect(dom.get("artifact-file").disabled).toBe(false);
      dom.get("artifacts").close();
      expect(await open(next)).toBe("Close");
      expect(dom.document.activeElement.textContent).toBe("Close");
      dom.get("artifacts").close();
    }
  } finally {
    g.fetch = real;
  }
});

test("a retried artifact listing keeps keyboard focus in the dialog", async () => {
  const g = globalThis as { fetch: unknown };
  const real = g.fetch;
  const replies: ReturnType<typeof held<Response>>[] = [];
  g.fetch = () => { const r = held<Response>(); replies.push(r); return r.promise; };
  const answer = async (r: Response) => { replies.at(-1)?.resolve(r); await new Promise((done) => setTimeout(done)); };
  try {
    openArtifacts("20261211-122115", null, fakeTimers());
    for (const [entries, focused] of [[[{ path: "report.txt", size: 18 }], "artifact-file"], [[], "Close"]] as const) {
      await answer(Response.json({ error: { message: "ssh refused" } }, { status: 502 }));
      dom.get("artifact-retry").focus();
      dom.get("artifact-retry").click();
      await answer(Response.json({ error: { message: "ssh refused" } }, { status: 502 }));
      expect(dom.document.activeElement.id).toBe("artifact-retry");
      dom.get("artifact-retry").click();
      await answer(Response.json({ entries, truncated: false }));
      expect(dom.document.activeElement.id || dom.document.activeElement.textContent).toBe(focused);
      dom.get("artifacts").close();
      openArtifacts("20261211-122115", null, fakeTimers());
    }
  } finally {
    g.fetch = real;
  }
});

test("a refused artifact says what to do instead of pressing the same button again", async () => {
  const g = globalThis as { fetch: unknown };
  const real = g.fetch;
  const listing = Response.json({ entries: [{ path: "out/model.bin", size: 9e6 }, { path: "b", size: 1 }], truncated: true });
  const said = async (r: Response, button?: string) => { g.fetch = async () => r; if (button) dom.get(button).click(); else openArtifacts("20261211-122115", null, fakeTimers()); await new Promise((done) => setTimeout(done)); return (dom.get("artifacts").querySelector("[role=status]") as FakeElement).textContent; };
  const refusal = (status: number, message: string) => Response.json({ error: { message } }, { status });
  try {
    expect(await said(listing)).toBe("Not all artifacts are listed. sortie artifacts pull fetches them all.");
    dom.get("artifact-file").value = "out/model.bin";
    expect(await said(refusal(415, "Preview requires a UTF-8 text file"), "artifact-read")).toBe("Could not preview model.bin: Preview requires a UTF-8 text file. Download it instead.");
    expect(await said(refusal(413, "Artifact exceeds 4 MiB. Use sortie artifacts pull for larger files."), "artifact-download")).toBe("Could not download model.bin: Artifact exceeds 4 MiB. Use sortie artifacts pull for larger files.");
    expect(await said(refusal(502, "ssh refused"), "artifact-read")).toBe("Could not preview model.bin: ssh refused. Press Preview text to try again.");
  } finally { g.fetch = real; }
});

test("an empty queue offers the launch form instead of an empty list", async () => {
  dom.document.body.insertAdjacentHTML("beforeend", `<button type="button" id="open-launch">Launch machine</button>`);
  let opened = 0;
  dom.get("open-launch").addEventListener("click", () => { opened++; });
  const p = provisioning();
  const empty = p.dialog.querySelector(".empty") as FakeElement;
  expect(empty.hidden).toBe(true); // nothing is known yet
  await p.net.answer({ jobs: [] });
  expect([empty.hidden, p.status.textContent]).toEqual([false, "Nothing is being set up."]);
  empty.querySelector("button")?.click();
  expect([p.dialog.open, opened]).toEqual([false, 1]);
});

async function doctorDialog() {
  const net = heldApi();
  const open = mountDoctor({ api: net.api, needMeta: async () => ({ backends: ["grok", "ssh"], profiles: ["shell"] }), current: () => undefined, sshHostOf: () => "" });
  await open();
  const run = () => { dom.get("doctor-run").click(); };
  const ok = { ok: true, checks: [{ name: "cli", status: "ok", message: null }] };
  return { net, run, ok, open, lamps: () => dom.get("doctor-checks").querySelectorAll(".lamp").map((l) => l.className), stale: () => dom.get("doctor-checks").children.map((row) => row.classList.contains("stale")) };
}

test("preflight rows are marked stale when a choice changed while the checks ran", async () => {
  const d = await doctorDialog();
  d.run();
  dom.get("doctor-backend").choose("ssh");
  await d.net.answer(d.ok);
  expect(d.stale()).toEqual([true]);
  // A green lamp would still say that the new choice passed, and so would the bar.
  expect(d.lamps()).toEqual(["lamp queued"]);
  expect(dom.get("doctor").querySelector(".state-bar")).toBeNull();
  expect(text("doctor-status")).toBe("Checks are stale. Press Run checks to check the current choices.");
  // Checking the current choice clears the mark.
  d.run();
  await d.net.answer(d.ok);
  expect(d.stale()).toEqual([false]);
  expect(d.lamps()).toEqual(["lamp running"]);
  expect(text("doctor-status")).toBe("The check passed");
});

test("reopening Preflight on another choice marks the earlier rows stale", async () => {
  const d = await doctorDialog();
  d.run();
  await d.net.answer(d.ok);
  dom.get("doctor").close();
  // Opening refills the selects from the launch form without a change event, then focuses the directory.
  dom.document.body.insertAdjacentHTML("beforeend", `<select id="launch-backend"><option value="ssh">ssh</option></select>`);
  await d.open();
  expect(dom.get("doctor-backend").value).toBe("ssh");
  expect(d.stale()).toEqual([true]);
});

test("preflight puts what stops a launch first and says so in its first line", async () => {
  const d = await doctorDialog();
  d.run();
  await d.net.answer({ ok: false, checks: [{ name: "cli", status: "ok", message: null }, { name: "clock", status: "warn", message: "off by 3 s" }, { name: "key", status: "fail", message: "no SSH key" }] });
  expect(text("doctor-status")).toBe("1 of 3 checks failed, 1 warning");
  expect(dom.get("doctor-checks").children.map((row) => row.textContent)).toEqual(["key: failno SSH key", "clock: warnoff by 3 s", "cli: ok"]);
  expect(d.lamps()).toEqual(["lamp failed", "lamp caution", "lamp running"]);
  expect(dom.get("doctor").querySelector(".state-bar")?.children.map((c) => c.className)).toEqual(["failed", "caution", "running"]);
  d.run();
  await d.net.fail("HTTP 502");
  expect([text("doctor-status"), isBad("doctor-status"), dom.get("doctor-checks").children.length]).toEqual(["Could not run preflight checks: HTTP 502. Press Run checks to try again.", true, 0]);
});

test("the preflight verdict counts what matters", () => {
  const checks = (...states: string[]) => states.map((status) => ({ name: status, status, message: null }));
  expect(verdict(checks("ok", "ok"))).toBe("All 2 checks passed");
  expect(verdict(checks("ok", "warn", "warn"))).toBe("2 warnings, nothing failed");
  expect(verdict(checks("fail", "ok"))).toBe("1 of 2 checks failed");
  expect(verdict([])).toBe("sortie reported no checks");
});

test("the line beside Launch says what the form will do", () => {
  const plan = (p: Partial<Plan>) => launchPlan({ count: 1, backend: "grok", host: "", provider: "", profile: "gauntlet", dir: "/home/you/src/ledger/", attach: true, keep: false, ttlSeconds: 0, ...p }).join("");
  expect(plan({})).toBe("Starts one grok machine, runs gauntlet in the checkout ledger, then attaches a terminal.");
  expect(plan({ dir: "  " })).toBe("Add the checkout to launch from.");
  expect(plan({ count: 3 })).toBe("Queues 3 grok machines to run gauntlet in the checkout ledger.");
  expect(plan({ attach: false, keep: true })).toBe("Queues one grok machine to run gauntlet in the checkout ledger. The VM stays after the profile exits.");
  expect(plan({ backend: "ssh", host: "deploy@box:22" })).toBe("Starts one machine on deploy@box:22, runs gauntlet in the checkout ledger, then attaches a terminal.");
  expect(plan({ backend: "ssh" })).toContain("on sortie's default SSH host");
  expect(plan({ backend: "provider", provider: "vast" })).toContain("machine from vast,");
  expect(plan({ backend: "provider" })).toContain("from sortie's default provider");
  expect(plan({ attach: false, ttlSeconds: 45 })).toEndWith("sortie asks for its removal when it ends, after 45s at the latest.");
  expect(plan({ attach: false, ttlSeconds: 3_599 })).toEndWith("after 59m 59s at the latest."); // rounded down, it would be a promise that is not kept
  expect(plan({ attach: false, ttlSeconds: 90_000 })).toEndWith("after 1d 1h at the latest.");
  expect(plan({ attach: false, ttlSeconds: 60, profile: "shell" })).toBe("The shell profile cannot have a lifetime. Choose another profile to launch.");
  // The parts at odd places are the choices, which the form sets in bold.
  expect(launchPlan({ count: 1, backend: "grok", host: "", provider: "", profile: "shell", dir: "C:\\src\\ledger", attach: true, keep: false, ttlSeconds: 0 }).filter((_, n) => n % 2)).toEqual(["grok", "shell", "ledger"]);
});

test("a closed fold says what it holds, or what there is to set in it", () => {
  const field = (name: string, value: string, lines = false) => ({ name, value, lines });
  expect(heldText([field("Session name", ""), field("Labels", " \n", true)])).toEqual({ text: "Session name, labels", set: false });
  expect(heldText([field("Session name", "worker-1"), field("Labels", "role=worker\nproject=demo\n", true)])).toEqual({ text: "worker-1 · Labels: 2 lines", set: true });
  expect(heldText([field("Labels", "\nrole=worker", true)])).toEqual({ text: "Labels: role=worker", set: true });
});

async function profilesDialog(...custom: { name: string; script: string }[]) {
  const net = heldApi();
  const asked: string[] = [];
  const list = (): ProfileList => ({ builtin: ["gauntlet", "shell"], custom: custom.map((c) => ({ ...c, path: `/profiles/${c.name}.sh` })) });
  const open = mountProfiles({
    api: net.api, ask: async (title) => { asked.push(title); return true; }, guard: async (p) => { await p; },
    setStatus: (id, words, tone = "") => { dom.get(id).textContent = words; dom.get(id).className = `status-line ${tone}`; },
    submitKey: () => "key", clearSubmitKey: () => {}, releaseSubmitKey: () => {}, readCustoms: async () => list(),
  });
  await open(dom.document.body as unknown as HTMLElement);
  const form = dom.get("profiles-form");
  const [name, script] = [form.querySelector("[name=name]") as FakeElement, form.querySelector("[name=script]") as FakeElement];
  Object.assign(name, { validity: { patternMismatch: true }, checkValidity: () => /^([a-z0-9][a-z0-9-]{0,39})?$/.test(name.value) });
  return {
    net, asked, name, script, custom, remove: dom.get("profile-delete"), save: dom.get("profile-save"),
    pick: (at: number) => dom.get("custom-profiles").querySelectorAll("button")[at] as FakeElement,
    type(field: FakeElement, value: string) { field.value = value; field.fire("input"); },
    async press(e: FakeElement) { e.click(); await settle(); },
  };
}

test("only a saved profile can be deleted, and unsaved edits stay in the editor", async () => {
  const p = await profilesDialog({ name: "box", script: "echo box" }, { name: "review", script: "echo review" });
  // A name that was typed and never saved has nothing to delete, only a draft to lose.
  p.type(p.name, "draft");
  p.type(p.script, "echo draft");
  expect(p.remove.disabled).toBe(true);
  p.type(p.name, "box");
  expect(p.remove.disabled).toBe(false);
  await p.press(p.pick(0));
  expect(p.asked).toEqual(["Discard unsaved profile edits and load this profile?"]);
  expect([p.name.value, p.script.value, p.pick(0).getAttribute("aria-current")]).toEqual(["box", "echo box", "true"]);
  p.custom.shift();
  await p.press(p.remove);
  expect([p.net.calls.at(-1)?.method, p.net.calls.at(-1)?.path]).toEqual(["DELETE", "profiles/box"]);
  await p.net.answer({});
  expect([p.name.value, p.remove.disabled, text("profile-status")]).toEqual(["", true, "Deleted box"]);
  // The same with edits that are saved nowhere.
  await p.press(p.pick(0));
  p.type(p.script, "echo review twice");
  p.custom.shift();
  await p.press(p.remove);
  await p.net.answer({});
  expect([p.name.value, p.script.value, p.remove.disabled]).toEqual(["review", "echo review twice", true]);
  expect(text("profile-status")).toBe("Deleted review. The unsaved edits are still in the editor");
  expect(dom.get("profile-unsaved-row").hidden).toBe(false);
});

test("the profile name is marked wrong only while it is the name that is wrong", async () => {
  const p = await profilesDialog();
  p.type(p.name, "Bad Name");
  await p.press(p.save);
  expect([p.name.getAttribute("aria-invalid"), p.net.calls.length]).toEqual(["true", 0]);
  expect(p.save.disabled).toBe(false);
  p.type(p.name, "good");
  await p.press(p.save);
  await p.net.fail("The script is empty");
  expect(p.name.hasAttribute("aria-invalid")).toBe(false);
  expect(p.name.getAttribute("aria-describedby")).toBe("profile-name-hint");
  expect(text("profile-status")).toBe("Could not save the profile: The script is empty. Press Save profile to try again.");
});

test("New profile starts an empty script, and asks before it drops edits", async () => {
  const p = await profilesDialog({ name: "box", script: "echo box" });
  await p.press(p.pick(0));
  await p.press(dom.get("profile-new"));
  expect([p.asked.length, p.name.value, p.remove.disabled, p.pick(0).hasAttribute("aria-current")]).toEqual([0, "", true, false]);
  expect(p.script.value).toStartWith("#!/usr/bin/env bash");
  p.type(p.name, "next");
  await p.press(dom.get("profile-new"));
  expect(p.asked).toEqual(["Discard unsaved profile edits and start a new profile?"]);
});

test("the resource table sorts by its headings: names from A, readings from the largest", async () => {
  dom.restore();
  dom = installDom({ requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} });
  resourceOverview(() => [{ id: "2", name: "beta", machine: "stopped" }, { id: "1", name: "alpha", machine: "failed" }], () => 3, () => 2, fakeTimers())();
  await settle();
  const dialog = dom.get("resources");
  const names = () => dialog.querySelectorAll("tbody th span").map((h) => h.textContent).filter(Boolean);
  const heading = (field: string) => dialog.querySelector(`[data-sort=${field}]`) as FakeElement;
  const order = (field: string) => heading(field).parentElement?.getAttribute("aria-sort") ?? null;
  expect([names(), order("name"), order("cpu")]).toEqual([["alpha", "beta"], "ascending", null]);
  heading("name").click();
  expect([names(), order("name")]).toEqual([["beta", "alpha"], "descending"]);
  heading("cpu").click();
  expect([order("cpu"), order("name")]).toEqual(["descending", null]);
  heading("cpu").click();
  expect(order("cpu")).toBe("ascending");
  // Missing readings are words, never zero.
  expect(dialog.querySelectorAll("td.missing")).toHaveLength(16);
  expect((dialog.querySelector("[role=status]") as FakeElement).textContent).toBe("None of the listed machines is running. Clear the filter, then press Refresh samples.");
});

// One test: `web/wall.ts` builds its card once per page.
test("the button of a desktop on the wall has its visible label in its name, and Check again keeps keyboard focus", () => {
  const visible = [{ id: "20261211-122115", machine: "running" }];
  const checked = new Set<string>();
  const card = wallCard({
    checked, items: () => [], visibleItems: () => visible as never, shortName: () => "ledger",
    select: () => {}, openDesktop: () => {}, showDesktopLazy: () => new Promise(() => {}),
  }) as unknown as FakeElement;
  dom.document.body.append(card);
  const toggle = card.querySelector(".wall-bar button") as FakeElement;
  const named = () => (toggle.getAttribute("aria-label") ?? toggle.textContent).includes(toggle.textContent);
  const seen = [[toggle.textContent, named()]];
  toggle.click();
  seen.push([toggle.textContent, named()]);
  hideWall();
  seen.push([toggle.textContent, named()]);
  expect(seen).toEqual([["Show desktops", true], ["Hide desktops", true], ["Show desktops", true]]);
  const [item] = visible.splice(0);
  toggle.click();
  const checkAgain = () => {
    const b = card.querySelector(".wall .mini") as FakeElement;
    b.focus();
    b.click();
    return dom.document.activeElement.textContent;
  };
  expect(checkAgain()).toBe("Check again");
  const reason = () => (card.querySelector(".wall .hint") as FakeElement).textContent;
  expect(reason()).toBe("No running machine in the fleet list. Launch a machine, then press Check again.");
  if (item) visible.push(item);
  // The ticks decide, whatever the list shows.
  checked.add("20261211-000000");
  checkAgain();
  expect(reason()).toBe("None of the ticked machines is running. Tick one that is, or clear the ticks, then press Check again.");
  checked.clear();
  expect(checkAgain()).toBe("Hide desktops");
  hideWall();
});

test("a failed history load prints one period after the server's message", async () => {
  dom.restore();
  dom = installDom({ ResizeObserver: class { observe() {} disconnect() {} } });
  const net = heldApi();
  mountHistory(net.api)();
  await net.fail("History is off.");
  expect((dom.document.querySelector("[role=status]") as FakeElement).textContent).toBe("Could not load history: History is off. Press Refresh to try again.");
});

/** The history dialog over a held server: what its controls show, and a way to answer a load. */
function historyDialog(nameOf?: (id: string) => string) {
  dom.restore();
  dom = installDom({ ResizeObserver: class { observe() {} disconnect() {} } });
  const net = heldApi();
  mountHistory(net.api, nameOf)();
  type Point = { id: string; bucket: number; count: number; value: number | null; peak: number | null };
  const all = (selector: string) => dom.document.querySelectorAll(selector);
  const one = (selector: string) => all(selector)[0] as FakeElement;
  const boxes = () => all("input[type=checkbox]") as (FakeElement & { checked: boolean })[];
  return {
    net, all, one, boxes,
    answer: (ids: string[], points: Point[] = [], events: { at: number; id: string; kind: string; detail: string }[] = []) =>
      net.answer({ sessions: ids.map((id) => ({ id })), workloads: [], events, start: 0, step: 30_000, buckets: 121, points }),
    tick: (n: number, on: boolean) => { const box = boxes()[n] as FakeElement & { checked: boolean }; box.checked = on; box.fire("change"); },
    metric: () => all("select")[0] as FakeElement,
    status: () => one("[role=status]").textContent,
    lanes: () => all(".lanes li").map((lane) => lane.textContent),
    slider: () => one("[role=slider]"),
  };
}

test("the rows of the history stay in place, and their figures have the highest reading as the peak", async () => {
  const h = historyDialog();
  const [a, b, c] = ["20261211-122115", "20261211-130000", "20261211-140000"];
  await h.answer([a, b]);
  await h.answer([a, b]);
  // The first look compares the sessions that reported last.
  expect(h.boxes().map((box) => [box.value, box.checked])).toEqual([[a, true], [b, true]]);
  const [first, second] = h.boxes();

  // The other machine reported last meanwhile. A pick must not move the rows under the pointer, nor build new ones.
  h.metric().value = "diskRead";
  h.tick(0, false);
  await h.answer([b, a], [{ id: b, bucket: 1, count: 3, value: 30 * 1048576, peak: 80 * 1048576 }, { id: b, bucket: 2, count: 1, value: 50 * 1048576, peak: 60 * 1048576 }]);
  expect(h.boxes()[0]).toBe(first as never);
  expect(h.boxes()[1]).toBe(second as never);
  expect(h.boxes().map((box) => box.checked)).toEqual([false, true]);
  // The scale holds the highest reading, which the lane shades, not only the averages.
  expect(h.status()).toEndWith("Disk read, scale 0 to 80 MiB/s");
  expect(h.lanes()).toEqual([expect.stringContaining("average 35 MiB/s\u00a0· peak 80 MiB/s")]);
  expect(h.lanes()[0]).toStartWith(b);

  h.tick(1, false);
  await h.answer([b, a]);
  expect(h.status()).toBe("Tick a session to see its readings.");
  expect(h.one(".recorder").hidden).toBe(true);

  // One machine came and one left: the others stay where they are.
  h.metric().fire("change");
  await h.answer([c, b, a]);
  expect(h.boxes().map((box) => box.value)).toEqual([a, b, c]);
  h.metric().fire("change");
  await h.answer([c, b]);
  expect(h.boxes().map((box) => box.value)).toEqual([b, c]);
});

test("the history dialog names machines and draws percentages against 100", async () => {
  const [id, old] = ["20261211-122115", "20261211-130000"];
  const h = historyDialog((x) => x === id ? "ledger" : x);
  const reading = (value: number) => h.answer([id, old], [{ id, bucket: 1, count: 4, value, peak: value }], [{ at: 0, id, kind: "oom", detail: "out of memory" }]);
  await reading(40);
  await reading(40);
  expect(h.all(".picks label").map((row) => row.textContent)).toEqual([` ledger ${id}`, ` ${old}`]);
  expect(h.status()).toEndWith("CPU busy, scale 0 to 100%");
  // Until the answer for another metric is here, the lanes hold the old one and are read as that.
  h.metric().value = "diskRead";
  h.metric().fire("change");
  h.one(".playhead").fire("keydown", { key: "ArrowLeft", preventDefault() {} });
  h.one(".playhead").fire("keydown", { key: "End", preventDefault() {} });
  h.one(".playhead").fire("keydown", { key: "ArrowLeft", preventDefault() {} });
  expect(h.lanes()[0]).toContain("40.0%");
  expect(h.lanes()[0]).not.toContain("B/s");
  expect(h.lanes()).toEqual([expect.stringMatching(new RegExp(`^ledger ${id}.*average 40.0%\u00a0· peak 40.0%$`)), expect.stringMatching(new RegExp(`^${old}.*no readings$`))]);
  expect(h.one(".events").textContent).toMatch(new RegExp(` ledger ${id} out of memory$`));
  h.metric().value = "gpuTemperature";
  h.metric().fire("change");
  await reading(61);
  expect(h.status()).toEndWith("scale 0 to 61 °C");
});

test("the history dialog compares at most eight sessions: a ninth cannot be ticked", async () => {
  const h = historyDialog();
  const ids = Array.from({ length: 10 }, (_, n) => `20261211-1000${10 + n}`);
  await h.answer(ids);
  await h.answer(ids);
  expect(h.boxes().filter((box) => box.checked)).toHaveLength(4);
  expect(h.boxes().some((box) => box.disabled)).toBe(false);
  for (const n of [4, 5, 6, 7]) h.tick(n, true);
  await h.answer(ids);
  expect(h.boxes().map((box) => box.disabled)).toEqual(ids.map((_, n) => n > 7));
  expect(h.one(".sessions legend").textContent).toContain("Eight is the most at once. Clear one to tick another.");
  h.tick(0, false);
  expect(h.boxes().some((box) => box.disabled)).toBe(false);
  expect(new URLSearchParams((h.net.calls.at(-1)?.path ?? "").split("?")[1]).get("ids")?.split(",")).toEqual(ids.slice(1, 8));
});

test("the playhead covers the plots and nothing beside them, so a press reads the moment under it", () => {
  // The grid line at the end is named too: without it a positioned box runs on to the edge of the grid, and a press
  // lands up to a fifth of the hour early.
  const css = readFileSync("web/history.css", "utf8");
  expect(css).toContain(".playhead { position: absolute; grid-column: 2 / 3; inset: 0;");
  expect(css).toContain("  :where(.history) .axis, :where(.history) .playhead { grid-column: 1 / 2; }");
});

test("the playhead reads all lanes at one moment, which a key, the pointer or an alert sets", async () => {
  const [a, b] = ["20261211-122115", "20261211-130000"];
  const h = historyDialog((id) => id === a ? "ledger" : "docs");
  const points = [{ id: a, bucket: 0, count: 1, value: 10, peak: 10 }, { id: a, bucket: 60, count: 1, value: 20, peak: 20 }, { id: b, bucket: 60, count: 1, value: 70, peak: 75 }, { id: b, bucket: 118, count: 1, value: 80, peak: 80 }];
  const events = [{ at: 60 * 30_000 + 5000, id: b, kind: "disconnect", detail: "Telemetry disconnected" }];
  await h.answer([a, b], points, events);
  await h.answer([a, b], points, events);
  const said = () => (h.slider().getAttribute("aria-valuetext") ?? "").split(": ").at(-1);
  const now = () => [h.slider().getAttribute("aria-valuenow"), said()];
  // At rest it stands on the newest reading of any lane.
  expect(now()).toEqual(["118", "ledger n/a, docs 80.0%"]);
  expect(h.all(".lane-reading").map((r) => r.textContent)).toEqual(["n/a", "80.0%"]);
  h.slider().fire("keydown", { key: "Home" });
  expect(now()).toEqual(["0", "ledger 10.0%, docs n/a"]);
  h.slider().fire("keydown", { key: "ArrowLeft" });
  expect(now()[0]).toBe("0");
  h.slider().fire("keydown", { key: "PageUp" });
  expect(now()[0]).toBe("12");
  h.slider().fire("keydown", { key: "End" });
  expect(now()[0]).toBe("120");
  // An alert puts it into the span of time that holds the alert.
  Object.assign(h.slider(), { scrollIntoView() {} });
  h.one(".event").click();
  expect(now()).toEqual(["60", "ledger 20.0%, docs 70.0%"]);
  // The pointer only looks: leaving gives the kept moment back.
  Object.assign(h.slider(), { getBoundingClientRect: () => ({ left: 100, right: 700 }) });
  h.slider().fire("pointermove", { clientX: 100 });
  expect(now()[0]).toBe("0");
  h.slider().fire("pointerleave");
  expect(now()[0]).toBe("60");
  // It stays there over a load of the same range.
  h.metric().fire("change");
  await h.answer([a, b], points, events);
  expect(now()[0]).toBe("60");
});

test("Read log shows the end of the log, or why there is none, and closing Nomad forgets the last outcome", async () => {
  const n = nomadDialog();
  n.open();
  await n.answer("first", ["app"]);
  const log = Object.assign(dom.get("nomad-log-text"), { scrollHeight: 900, scrollTop: 0 });
  dom.get("nomad-read-log").click();
  n.last().answer.resolve({ text: "last line\n", truncated: true });
  await settle();
  expect(log.textContent).toBe("[Earlier output left out]\nlast line\n");
  expect(log.scrollTop).toBe(900);
  // One line alone is longer than what is read of a log: there is output, only none to show.
  dom.get("nomad-read-log").click();
  n.last().answer.resolve({ text: "", truncated: true });
  await settle();
  expect(log.textContent).toBe("[Earlier output left out]\n");

  dom.get("nomad-run").click();
  await n.confirm(false);
  expect(text("nomad-status")).toStartWith("Submit cancelled.");
  (dom.get("nomad") as unknown as HTMLDialogElement).close();
  n.open();
  expect(text("nomad-status")).toBe("Reading Nomad jobs…");
});

test("starting or stopping a Paseo forward moves focus to the button that undoes it", async () => {
  dom.restore();
  let observed = (_: { target: FakeElement }[]): void => {};
  dom = installDom({ MutationObserver: class { constructor(f: typeof observed) { observed = f; } observe() {} } });
  dom.document.body.insertAdjacentHTML("beforeend", `<div id="paseo-controls"></div>`);
  const net = heldApi();
  const item = { id: "20261211-122115", profile: "paseo", machine: "running" };
  const paseo = mountPaseo(net.api, () => item, () => {}, (id, message) => { dom.get(id).textContent = message; }, errMessage);
  const [start, stop] = [dom.get("paseo-connect"), dom.get("paseo-disconnect")];
  Object.assign(dom.get("paseo-port"), { checkValidity: () => true });
  // The browser drops focus from a disabled button after the observer has run.
  for (const b of [start, stop]) {
    let off = b.disabled;
    Object.defineProperty(b, "disabled", { get: () => off, set(on: boolean) { off = on; observed([{ target: b }]); dom.document.settleFocus(); } });
  }
  keepFocus();
  paseo.connection(null);
  start.focus();
  start.click();
  await net.answer({ localPort: 6767 });
  expect(dom.document.activeElement.id).toBe(stop.id);
  stop.click();
  await net.answer({ localPort: null });
  expect(dom.document.activeElement.id).toBe(start.id);
});

test("the Paseo buttons wait for the state, and a poll that brings nothing new says nothing", async () => {
  dom.document.body.insertAdjacentHTML("beforeend", `<div id="paseo-controls"></div>`);
  const net = heldApi();
  let item = { id: "20261211-122115", profile: "paseo", machine: "finished" };
  const said: string[] = [];
  const paseo = mountPaseo(net.api, () => item, () => {}, (_, message) => { said.push(message); }, errMessage);
  const off = () => [dom.get("paseo-connect"), dom.get("paseo-disconnect")].map((b) => b.disabled);
  Object.assign(dom.get("paseo-port"), { checkValidity: () => true });
  paseo.connection();
  expect(off()).toEqual([true, true]);
  // A finished machine still runs.
  paseo.connection(null);
  expect(off()).toEqual([false, true]);
  paseo.connection(6767);
  paseo.connection(6767);
  expect(off()).toEqual([true, false]);
  expect(said.filter(Boolean)).toEqual(["Paseo forward: 127.0.0.1:6767"]);

  dom.get("paseo-disconnect").click();
  await net.fail("busy");
  await net.answer({ localPort: 6767 });
  expect(said.at(-1)).toBe("Could not change the Paseo forward: busy. Press Stop Paseo forward to try again.");
  const count = said.length;
  paseo.connection(6767);
  expect(said).toHaveLength(count);

  // No answer about the state either: the forward may be live, so neither button is offered.
  dom.get("paseo-disconnect").click();
  await net.fail("busy");
  await net.fail("offline");
  expect(off()).toEqual([true, true]);
  item = { ...item, machine: "stopped" };
  paseo.connection(null);
  expect(off()).toEqual([true, true]);
  expect(said.at(-1)).toBe("Paseo forward unavailable: this machine is stopped.");
});

test("provisioning stops polling when empty or settled, pauses when hidden, and backs off on errors", async () => {
  const net = heldApi();
  const timers = fakeTimers();
  const open = provisioningPanel(net.api, () => {}, timers);
  const dialog = dom.get("provisioning");
  open();
  await net.answer({ jobs: [] });
  expect(net.calls).toHaveLength(1);
  timers.advance(30_000);
  await settle();
  expect(net.calls).toHaveLength(1); // empty queue stops polling

  // Visibility return refreshes once.
  dom.document.hidden = true;
  dom.document.fire("visibilitychange");
  dom.document.hidden = false;
  dom.document.fire("visibilitychange");
  await settle();
  expect(net.calls).toHaveLength(2);
  await net.answer({ jobs: [{ id: "j1", from: "ledger", copies: [{ state: "started" }] }] });
  timers.advance(30_000);
  await settle();
  expect(net.calls).toHaveLength(2); // settled queue stops polling

  // Error backoff: 1s -> 2s -> 4s.
  (dialog.querySelector(".mini") as FakeElement).click();
  await net.fail("offline");
  expect(net.calls).toHaveLength(3);
  timers.advance(999); await settle();
  expect(net.calls).toHaveLength(3);
  timers.advance(1); await settle();
  expect(net.calls).toHaveLength(4);
  await net.fail("offline");
  timers.advance(1999); await settle();
  expect(net.calls).toHaveLength(4);
  timers.advance(1); await settle();
  expect(net.calls).toHaveLength(5);

  // Hiding stops the backoff timer.
  await net.fail("offline");
  dom.document.hidden = true;
  dom.document.fire("visibilitychange");
  timers.advance(30_000); await settle();
  expect(net.calls).toHaveLength(5);
  dialog.close();
});

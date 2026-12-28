import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Activity, describe, diffFleet, needsAttention, toastLines, type FleetEntry, troubles } from "../web/alerts.ts";
import { isGone, isUp } from "../machinestate.ts";
import { installDom } from "./fixtures/fake-dom.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";

const m = (id: string, machine: string): FleetEntry => ({ id, name: `repo-${id}`, machine });

test("the first poll reports nothing", () => {
  expect(diffFleet(null, [m("a", "failed"), m("b", "running")])).toEqual([]);
});

test("an unchanged fleet reports nothing, and a state change within one lamp is not a change", () => {
  expect(diffFleet([m("a", "running"), m("b", "finished")], [m("a", "running"), m("b", "unknown")])).toEqual([]);
});

test("each lamp transition reports from and to in the words of sortie ls", () => {
  const lamps = { running: "running", finished: "caution", failed: "failed", stopped: "idle" } as const;
  for (const [fromState, from] of Object.entries(lamps))
    for (const [toState, to] of Object.entries(lamps)) {
      const events = diffFleet([m("a", fromState)], [m("a", toState)]);
      expect(events).toEqual(from === to ? [] : [{ kind: "changed", id: "a", name: "repo-a", from: fromState, to: toState }]);
    }
});

test("a machine that appears or disappears is reported with its state", () => {
  expect(diffFleet([m("a", "running")], [m("a", "running"), m("b", "refused")])).toEqual([{ kind: "appeared", id: "b", name: "repo-b", to: "refused" }]);
  expect(diffFleet([m("a", "running"), m("b", "stopped")], [m("a", "running")])).toEqual([{ kind: "disappeared", id: "b", name: "repo-b", from: "stopped" }]);
});

test("many changes at once are all reported", () => {
  const prev = [m("a", "running"), m("b", "running"), m("c", "stopped")];
  const cur = [m("a", "failed"), m("b", "running"), m("d", "running")];
  expect(diffFleet(prev, cur)).toEqual([
    { kind: "changed", id: "a", name: "repo-a", from: "running", to: "failed" },
    { kind: "appeared", id: "d", name: "repo-d", to: "running" },
    { kind: "disappeared", id: "c", name: "repo-c", from: "stopped" },
  ]);
});

test("a machine needs attention when it fails or its run ends, not when it appears or recovers", () => {
  expect(needsAttention({ kind: "changed", id: "a", name: "a", from: "stopped", to: "failed" })).toBe(true);
  expect(needsAttention({ kind: "changed", id: "a", name: "a", from: "running", to: "refused" })).toBe(true);
  expect(needsAttention({ kind: "changed", id: "a", name: "a", from: "running", to: "finished" })).toBe(true);
  expect(needsAttention({ kind: "changed", id: "a", name: "a", from: "stopped", to: "unknown" })).toBe(false);
  expect(needsAttention({ kind: "changed", id: "a", name: "a", from: "failed", to: "running" })).toBe(false);
  expect(needsAttention({ kind: "appeared", id: "a", name: "a", to: "failed" })).toBe(false);
});

test("up to three attention events toast one each; a larger burst collapses into one count", () => {
  const few = diffFleet([m("a", "running"), m("b", "running")], [m("a", "failed"), m("b", "finished")]);
  expect(toastLines(few).map((l) => l.text)).toEqual(["repo-a: failed, was running", "repo-b: finished, was running"]);
  const ids = ["a", "b", "c", "d", "e"];
  const burst = diffFleet(ids.map((id) => m(id, "running")), ids.map((id, n) => m(id, n ? "failed" : "finished")));
  expect(toastLines(burst).map((l) => l.text)).toEqual(["5 machines need attention, 4 failed"]);
});

test("a toast has the color and the lamp of the state it names", () => {
  const few = diffFleet([m("a", "running"), m("b", "running")], [m("a", "failed"), m("b", "finished")]);
  expect(toastLines(few)).toEqual([
    { text: "repo-a: failed, was running", severity: "failed", id: "a" },
    { text: "repo-b: finished, was running", severity: "caution", id: "b" },
  ]);
  const css = readFileSync("web/style.css", "utf8");
  expect(css).toContain(".toast.failed { border-color: var(--red); }");
  // The lamp in it names the severity too, so the outline is never the only sign.
  expect(readFileSync("web/alerts.ts", "utf8")).toContain('...(severity === "plain" ? [] : [el("span", { className: `lamp ${severity}`, "aria-hidden": "true" })]),');
});

test("an empty fleet says that sortie ls returned no machines", () => {
  expect(readFileSync("web/app.ts", "utf8")).toContain("sortie ls returned no machines");
});

test("the title counts failed machines", () => {
  const { dom, page, activity } = toastPage();
  try {
    activity.update([m("a", "failed"), m("b", "refused"), m("c", "running")]);
    expect(page.title).toBe("(2 failed) sortie manager");
    activity.update([m("a", "running"), m("b", "stopped"), m("c", "running")]);
    expect(page.title).toBe("sortie manager");
  } finally { dom.restore(); }
});

test("an NFC/NFD re-spelling of one machine between polls is no fleet event", () => {
  const nfc = "caf\u00e9";
  const nfd = "cafe\u0301";
  expect(diffFleet([{ id: nfd, name: nfd, machine: "running" }], [{ id: nfc, name: nfc, machine: "running" }])).toEqual([]);
  expect(diffFleet([{ id: nfd, name: nfd, machine: "running" }], [{ id: nfc, name: nfc, machine: "failed" }]).map((e) => e.kind)).toEqual(["changed"]);
  expect(diffFleet([{ id: nfc, name: nfc, machine: "running" }], [{ id: nfd, name: nfd, machine: "running" }])).toEqual([]);
  expect(diffFleet([{ id: nfc, name: nfc, machine: "running" }], [{ id: nfd, name: nfd, machine: "failed" }]).map((e) => e.kind)).toEqual(["changed"]);
  // One entry before matches one entry now: the second spelling in the same list is another machine.
  expect(
    diffFleet(
      [{ id: nfc, name: nfc, machine: "running" }],
      [
        { id: nfc, name: nfc, machine: "failed" },
        { id: nfd, name: nfd, machine: "failed" },
      ],
    ).map((e) => e.kind),
  ).toEqual(["changed", "appeared"]);
});

test("troubles folds NFC/NFD mounts to one disk trouble", () => {
  const nfc = "caf\u00e9";
  const nfd = "cafe\u0301";
  const t = troubles({ fs: [{ mount: nfd, sizeKiB: 100, usedKiB: 95 }, { mount: nfc, sizeKiB: 100, usedKiB: 95 }], psiMemory: null, oomKills: null }, null);
  expect([...t.keys()]).toEqual([`disk:${nfc}`]);
});

test("the activity list takes its times from the server's clock", () => {
  const alerts = readFileSync("web/alerts.ts", "utf8");
  const app = readFileSync("web/app.ts", "utf8");
  expect(alerts).toContain("atMs: () => number = () => Date.now()");
  expect(alerts).toContain("const at = dateOf(this.atMs())");
  expect(app).toContain("() => serverClock.now(browserClocks.wall(), browserClocks.mono()), browserTimers)");
});

test("troubles: a full disk, memory pressure and a new OOM kill, each under a stable key", () => {
  const fs = [
    { mount: "/", sizeKiB: 1000, usedKiB: 899 },
    { mount: "/workspace", sizeKiB: 1000, usedKiB: 900 },
    { mount: "/empty", sizeKiB: 0, usedKiB: 0 },
  ];
  expect([...troubles({ fs, psiMemory: 9.99, oomKills: 3 }, 3)]).toEqual([["disk:/workspace", "/workspace is 90% full"]]);
  expect([...troubles({ fs: [], psiMemory: 10, oomKills: 4 }, 3)]).toEqual([
    ["psi", "memory pressure 10%"],
    ["oom:4", "the kernel killed a process to free memory, 4 since boot"],
  ]);
  expect(troubles({ fs: [], psiMemory: null, oomKills: 4 }, null).size).toBe(0); // first sample: no earlier count to compare
  expect(troubles({ fs: [], psiMemory: 20, oomKills: 4 }, 4).has("oom:4")).toBe(false); // unchanged count is not a new kill
  expect(troubles({ fs: [{ mount: "/nan", sizeKiB: Number.NaN, usedKiB: 1 }], psiMemory: null, oomKills: null }, null).size).toBe(0);
});

test("a full disk stays announced over a sample without any disk reading", () => {
  const full = { fs: [{ mount: "/", sizeKiB: 100, usedKiB: 95 }], psiMemory: 0, oomKills: 0 };
  const known = new Set(troubles(full, 0).keys());
  const gap = troubles({ ...full, fs: [] }, 0, known);
  expect([...gap.keys()]).toEqual(["disk:/"]);
  expect(troubles({ ...full, fs: [{ mount: "/", sizeKiB: 100, usedKiB: 5 }] }, 0, new Set(gap.keys())).size).toBe(0);
});

test("a full disk that df leaves out of one answer is not announced again", () => {
  const root = { mount: "/", sizeKiB: 100, usedKiB: 5 };
  const all = { fs: [root, { mount: "/data", sizeKiB: 100, usedKiB: 97 }], psiMemory: 0, oomKills: 0 };
  const known = new Set(troubles(all, 0).keys());
  const gap = troubles({ ...all, fs: [root] }, 0, known);
  expect([...gap]).toEqual([["disk:/data", ""]]);
  expect(troubles({ ...all, fs: [root, { mount: "/data", sizeKiB: 100, usedKiB: 5 }] }, 0, new Set(gap.keys())).size).toBe(0);
  // What a machine names is not kept without a limit.
  expect(troubles({ ...all, fs: [root] }, 0, new Set(Array.from({ length: 100 }, (_, i) => `disk:/${i}`))).size).toBe(32);
});

test("troubles ignores non-finite telemetry", () => {
  expect(troubles({ fs: [{ mount: "/", sizeKiB: NaN, usedKiB: 5 }], psiMemory: NaN, oomKills: NaN }, 0).size).toBe(0);
});

test("describe states appeared, disappeared and changed in the words the activity list shows", () => {
  expect(describe({ kind: "appeared", id: "a", name: "a", to: "failed" })).toBe("appeared, failed");
  expect(describe({ kind: "disappeared", id: "a", name: "a", from: "running" })).toBe("gone, was running");
  expect(describe({ kind: "changed", id: "a", name: "a", from: "running", to: "caution" })).toBe("running to caution");
});

test("a full disk is found at huge counters too", () => {
  expect([...troubles({ fs: [{ mount: "/", sizeKiB: 1e306, usedKiB: 1e308 }], psiMemory: null, oomKills: null }, null)]).toEqual([["disk:/", "/ is 10000% full"]]);
  expect(troubles({ fs: [{ mount: "/", sizeKiB: 1e308, usedKiB: 1e308 }], psiMemory: null, oomKills: null }, null).get("disk:/")).toBe("/ is 100% full");
});

test("a percentage too large for a number is shown as the largest safe integer", () => {
  expect([...troubles({ fs: [{ mount: "/", sizeKiB: 1, usedKiB: 1e308 }], psiMemory: null, oomKills: null }, null)]).toEqual([
    ["disk:/", `/ is ${Number.MAX_SAFE_INTEGER}% full`],
  ]);
});

test("lines changed never coerces an unmeasured side to zero", () => {
  expect(readFileSync("web/app.ts", "utf8")).toContain("s.linesAdded === null && s.linesRemoved === null ? na : `+${s.linesAdded?.toLocaleString() ?? na} / \\u2212${s.linesRemoved?.toLocaleString() ?? na}`;");
  for (const f of ["app", "insights", "machine"]) expect(readFileSync(`web/${f}.ts`, "utf8"), f).not.toMatch(/lines(?:Added|Removed)(?:\?\.\w+\(\))? \?\? 0/);
});

test("a new fleet change keeps keyboard focus on the activity entry that had it", () => {
  const dom = installDom({ window: {}, localStorage: { getItem: () => null }, matchMedia: () => ({ matches: false }) });
  try {
    dom.document.body.insertAdjacentHTML("beforeend", `<button id="activity-toggle"><span class="activity-newest"></span><span class="activity-unseen"></span></button>
      <input id="activity-notify"><ol id="activity-list"></ol><div id="toasts"></div>`);
    const picked: string[] = [];
    const activity = new Activity((id) => picked.push(id), () => 0, fakeTimers());
    activity.update([m("a", "running"), m("b", "running")]);
    activity.update([m("a", "failed"), m("b", "running")]);
    dom.get("activity-list").querySelector("button")?.focus();
    activity.update([m("a", "failed"), m("b", "stopped"), m("c", "running")]);
    expect(dom.get("activity-list").querySelectorAll("button")).toHaveLength(3);
    expect(dom.document.activeElement.textContent).toContain("repo-a");
    dom.document.activeElement.click();
    expect(picked).toEqual(["a"]);
  } finally { dom.restore(); }
});

test("activity entries of different days show different times", () => {
  const dom = installDom({ window: {}, localStorage: { getItem: () => null }, matchMedia: () => ({ matches: false }) });
  try {
    dom.document.body.insertAdjacentHTML("beforeend", `<button id="activity-toggle"><span class="activity-newest"></span><span class="activity-unseen"></span></button>
      <input id="activity-notify"><ol id="activity-list"></ol><div id="toasts"></div>`);
    let now = Date.UTC(2026, 10, 3, 12);
    const activity = new Activity(() => {}, () => now, fakeTimers());
    activity.update([m("a", "running")]);
    activity.update([m("a", "failed")]);
    now += 86_400_000;
    activity.update([m("a", "running")]);
    const times = [...dom.get("activity-list").querySelectorAll("time")].map((t) => t.textContent);
    expect(times).toHaveLength(2);
    expect(times[0]).not.toBe(times[1]);
  } finally { dom.restore(); }
});

test("an activity entry of the machine already open leaves it open", () => {
  // `select` toggles: with the id of the open machine it would close it.
  expect(readFileSync("web/app.ts", "utf8")).toContain('new Activity((id) => { if (id === selected) $("machine-title").focus(); else select(id, true); }, ');
});

test("ticking Notify where the browser denies notifications says why the box is empty again", async () => {
  const Notification = { permission: "denied", requestPermission: () => Promise.resolve("denied") };
  const dom = installDom({ window: { Notification }, Notification, localStorage: { getItem: () => null, setItem() {} }, matchMedia: () => ({ matches: false }) });
  try {
    dom.document.body.insertAdjacentHTML("beforeend", `<button id="activity-toggle"><span class="activity-newest"></span><span class="activity-unseen"></span></button>
      <input id="activity-notify"><ol id="activity-list"></ol><div id="toasts"></div>`);
    new Activity(() => {}, () => 0, fakeTimers());
    const box = Object.assign(dom.get("activity-notify"), { checked: true });
    box.fire("change");
    await Bun.sleep(0);
    expect(box.checked).toBe(false);
    expect(dom.get("toasts").textContent).toContain("does not allow notifications");
  } finally { dom.restore(); }
});

function toastPage(hidden = false) {
  const dom = installDom({ window: {}, localStorage: { getItem: () => null }, matchMedia: () => ({ matches: false }) });
  dom.document.body.insertAdjacentHTML("beforeend", `<button id="activity-toggle"><span class="activity-newest"></span><span class="activity-unseen"></span></button>
    <input id="activity-notify"><ol id="activity-list"></ol><button id="work"></button><div id="toasts"></div>`);
  const page = Object.assign(dom.document, { hidden, title: "" });
  const timers = fakeTimers();
  const activity = new Activity(() => {}, () => 0, timers);
  return { dom, page, timers, activity, toasts: () => [...dom.get("toasts").querySelectorAll("button")] };
}

test("a toast raised in a hidden tab keeps its whole time for the return", () => {
  const { dom, page, timers, activity, toasts } = toastPage(true);
  try {
    activity.toast("repo-a: running to failed", "failed");
    timers.advance(600_000);
    expect(toasts()).toHaveLength(1);
    page.hidden = false;
    dom.document.fire("visibilitychange");
    timers.advance(19_999);
    expect(toasts()).toHaveLength(1);
    timers.advance(1);
    expect(toasts()).toHaveLength(0);
  } finally { dom.restore(); }
});

test("the same notification again replaces the one on screen, and one that holds the keyboard stays", () => {
  const { dom, timers, activity, toasts } = toastPage();
  try {
    activity.toast("repo-a: gone");
    timers.advance(15_000);
    activity.toast("repo-a: gone");
    activity.toast("repo-a: gone", "plain", "id-b"); // another machine of the same name keeps its own Open button
    expect(dom.get("toasts").querySelectorAll("p")).toHaveLength(2);
    timers.advance(15_000);
    expect(dom.get("toasts").querySelectorAll("p")).toHaveLength(2);
    const [first] = toasts();
    first?.focus();
    activity.toast("repo-a: gone");
    expect(dom.document.activeElement).toBe(first as NonNullable<typeof first>);
    expect(dom.get("toasts").querySelectorAll("p")).toHaveLength(2);
  } finally { dom.restore(); }
});

test("a notice with an action of its own names it, runs it once, and its next one replaces it", () => {
  const { dom, activity, toasts } = toastPage();
  try {
    let opened = 0;
    const offer = { key: "queue j1", label: "Open queue", run: () => { opened++; } };
    activity.toast("site: 1 of 6 machines did not start", "failed", offer);
    activity.toast("site: 3 of 6 machines did not start", "failed", offer); // the same batch, further on
    expect(dom.get("toasts").querySelectorAll("p").map((p) => p.textContent)).toEqual(["site: 3 of 6 machines did not start"]);
    activity.toast("docs: 1 of 2 machines did not start", "failed", { ...offer, key: "queue j2" });
    expect(dom.get("toasts").querySelectorAll("p")).toHaveLength(2);
    toasts().find((b) => b.textContent === "Open queue")?.click();
    expect(opened).toBe(1);
    expect(dom.get("toasts").querySelectorAll("p")).toHaveLength(1);
  } finally { dom.restore(); }
});

test("a toast waits while hovered or focused, and leaves with focus back where the keyboard came from", () => {
  const { dom, timers, activity, toasts } = toastPage();
  try {
    const work = dom.get("work");
    work.focus();
    activity.toast("first");
    activity.toast("second");
    const [first, second] = toasts();
    first?.focus();
    second?.fire("mouseenter");
    timers.advance(60_000);
    expect(toasts()).toHaveLength(2);
    // Pressing the focused one hands focus to the next, then to the control it came from.
    first?.click();
    expect(dom.document.activeElement).toBe(second as NonNullable<typeof second>);
    second?.fire("mouseleave");
    timers.advance(60_000);
    expect(toasts()).toHaveLength(1);
    work.focus();
    second?.focus();
    second?.click();
    expect(toasts()).toHaveLength(0);
    expect(dom.document.activeElement).toBe(work);
  } finally { dom.restore(); }
});

test("each notification of a fleet change alerts, not only the first", () => {
  // The browser replaces one that has the same tag in silence.
  const sent: { body: string; tag?: string }[] = [];
  class Notification { static permission = "granted"; constructor(_: string, options: { body: string; tag?: string }) { sent.push(options); } }
  const dom = installDom({ window: { Notification }, Notification, localStorage: { getItem: () => "on" }, matchMedia: () => ({ matches: false }) });
  try {
    dom.document.body.insertAdjacentHTML("beforeend", `<button id="activity-toggle"><span class="activity-newest"></span><span class="activity-unseen"></span></button>
      <input id="activity-notify"><ol id="activity-list"></ol><div id="toasts"></div>`);
    const activity = new Activity(() => {}, () => 0, fakeTimers());
    activity.update([m("a", "running"), m("b", "running")]);
    activity.update([m("a", "failed"), m("b", "running")]);
    activity.update([m("a", "failed"), m("b", "failed")]);
    expect(sent).toEqual([{ body: "repo-a: failed, was running" }, { body: "repo-b: failed, was running" }]);
  } finally { dom.restore(); }
});

test("only a machine sortie knows to be gone refuses an action; a finished one is still read", () => {
  for (const machine of ["stopped", "failed", "refused"]) expect([machine, isGone(machine), isUp(machine)]).toEqual([machine, true, false]);
  for (const machine of ["running", "finished"]) expect([machine, isGone(machine), isUp(machine)]).toEqual([machine, false, true]);
  // sortie could not ask, or says a word this version does not know: let the user try, but do not poll it.
  for (const machine of ["unknown", "hibernated"]) expect([machine, isGone(machine), isUp(machine)]).toEqual([machine, false, false]);
});

test("reduced-motion media query is cached per matchMedia reference and refreshes on swap", () => {
  let callsA = 0;
  let callsB = 0;
  const domA = installDom({ window: {}, localStorage: { getItem: () => null }, matchMedia: () => { callsA++; return { matches: false }; } });
  try {
    domA.document.body.insertAdjacentHTML("beforeend", `<button id="activity-toggle"><span class="activity-newest"></span><span class="activity-unseen"></span></button>
      <input id="activity-notify"><ol id="activity-list"></ol><div id="toasts"></div>`);
    const timersA = fakeTimers();
    const a = new Activity(() => {}, () => 0, timersA);
    a.toast("one");
    a.toast("two");
    expect(callsA).toBe(1);
    timersA.advance(20_000);
    expect(domA.get("toasts").querySelectorAll("p")).toHaveLength(0);
  } finally { domA.restore(); }

  const domB = installDom({ window: {}, localStorage: { getItem: () => null }, matchMedia: () => { callsB++; return { matches: true }; } });
  try {
    domB.document.body.insertAdjacentHTML("beforeend", `<button id="activity-toggle"><span class="activity-newest"></span><span class="activity-unseen"></span></button>
      <input id="activity-notify"><ol id="activity-list"></ol><div id="toasts"></div>`);
    const timersB = fakeTimers();
    const b = new Activity(() => {}, () => 0, timersB);
    b.toast("stay");
    b.toast("still");
    expect(callsB).toBe(1);
    timersB.advance(60_000);
    expect(domB.get("toasts").querySelectorAll("p")).toHaveLength(2);
  } finally { domB.restore(); }
});

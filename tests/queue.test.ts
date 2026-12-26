import { afterEach, beforeEach, expect, test } from "bun:test";
import { failureText, QueueWatch, resultText, warningText, type Copy, type Job } from "../web/queue.ts";
import { installDom, settle } from "./fixtures/fake-dom.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";

// What the page tells of queued launches while the queue is closed.

const quota = "grok: quota of 3 machines is used up";
/** One copy for each letter: queued, running, started, failed, cancelled. */
const job = (id: string, states: string, message = quota): Job => ({
  id, from: "ledger",
  copies: [...states].map((c): Copy => {
    const state = ({ q: "queued", r: "running", s: "started", f: "failed", c: "cancelled" } as const)[c as "q" | "r" | "s" | "f" | "c"];
    return state === "failed" || state === "cancelled" ? { state, message } : { state };
  }),
});

let dom: ReturnType<typeof installDom>;
beforeEach(() => {
  dom = installDom();
  dom.document.body.insertAdjacentHTML("beforeend", `<button id="open-provisioning" aria-label="Provisioning queue">Queue</button>`);
});
afterEach(() => dom.restore());

/** `room` false: the browser stores nothing. */
function page(store = new Map<string, string>(), room = true) {
  const timers = fakeTimers();
  const said: string[] = [];
  let jobs: Job[] = [];
  let reads = 0;
  let active = true;
  const button = dom.get("open-provisioning");
  button.querySelector(".badge")?.remove();
  button.setAttribute("aria-label", "Provisioning queue");
  const watch = new QueueWatch({
    button: button as unknown as HTMLElement, timers, active: () => active,
    read: async () => { reads++; return { jobs }; },
    started: () => { said.push("fleet"); },
    failed: (text, id) => { said.push(`toast ${id} ${text}`); },
    warned: (text, id) => { said.push(`warn ${id} ${text}`); },
    ended: (text, bad, seen) => { said.push(`line ${bad ? "bad" : "good"}${seen ? " seen" : ""} ${text}`); },
    storeGet: (k) => store.get(k) ?? null, storeSet: (k, v) => { if (room) store.set(k, v); return room; },
  });
  return {
    watch, store, said: () => said.splice(0), reads: () => reads,
    set(...list: Job[]) { jobs = list; },
    see(on: boolean) { active = on; },
    /** The next look, when one is due. */
    async tick(ms = 5000) { timers.advance(ms); await settle(); },
    badge: () => { const b = button.querySelector(".badge"); return b?.hidden ? "" : `${b?.querySelector(".lamp")?.className} ${b?.textContent}`; },
    name: () => button.getAttribute("aria-label"),
  };
}

test("a batch tells of its failures while it runs, and takes back its line at the end", async () => {
  const p = page();
  await p.watch.read();
  expect([p.badge(), p.name(), p.said()]).toEqual(["", "Provisioning queue", []]);
  p.set(job("a", "rrrrqq"));
  p.watch.submitted("a");
  await settle();
  expect([p.badge(), p.name(), p.said()]).toEqual(["lamp busy 6", "Provisioning queue, 6 machines on the way", []]);
  p.set(job("a", "sfrrrr"));
  await p.tick();
  expect([p.badge(), p.name()]).toEqual(["lamp failed 1", "Provisioning queue, 4 machines on the way, 1 machine did not start"]);
  expect(p.said()).toEqual([`toast a ledger: 1 of 6 machines did not start: ${quota}`, "fleet"]);
  await p.tick(); // nothing new
  expect(p.said()).toEqual([]);
  p.set(job("a", "sfsfsf"));
  await p.tick();
  expect(p.said()).toEqual([`toast a ledger: 3 of 6 machines did not start: ${quota}`, "fleet", "line bad 3 of 6 machines from ledger did not start. The queue says why."]);
  expect([p.badge(), p.name()]).toEqual(["lamp failed 3", "Provisioning queue, 3 machines did not start"]);
  // Nothing is on its way any more: no further look.
  const reads = p.reads();
  await p.tick();
  await p.tick();
  expect(p.reads()).toBe(reads);
});

test("failures the open queue has shown are not told again, on this page or the next", async () => {
  const p = page();
  await p.watch.read();
  p.watch.take([job("a", "sfr")], true);
  expect([p.badge(), p.said()]).toEqual(["lamp busy 1", ["fleet"]]);
  p.set(job("a", "sff"));
  await p.tick(); // the queue is closed again: only the second failure is news
  expect([p.badge(), p.said()]).toEqual(["lamp failed 1", [`toast a ledger: 2 of 3 machines did not start: ${quota}`]]);
  // A new page counts what was not seen on the button, without a toast.
  const next = page(p.store);
  next.set(job("a", "sff"), job("b", "f"));
  await next.watch.read();
  expect([next.badge(), next.said()]).toEqual(["lamp failed 2", []]);
  next.watch.take([job("a", "sff"), job("b", "f")], true);
  const last = page(p.store);
  last.set(job("a", "sff"), job("b", "f"));
  await last.watch.read();
  expect([last.badge(), last.name(), last.said()]).toEqual(["", "Provisioning queue", []]);
  // What the server has forgotten is forgotten here too.
  last.watch.take([job("b", "f")], false);
  expect(JSON.parse(p.store.get("sortie-manager.queue-seen") ?? "")).toEqual({ b: 1 });
});

test("without room for site data, failures the queue has shown stay seen while the page is open", async () => {
  const p = page(undefined, false);
  await p.watch.read();
  p.watch.take([job("a", "sf")], true);
  p.set(job("a", "sf"));
  await p.watch.read();
  expect([p.badge(), p.store.size]).toEqual(["", 0]);
});

test("a launch that fails before the page first looks is still told, and a hidden page waits", async () => {
  const p = page();
  p.set(job("old", "f"), job("a", "f"));
  p.watch.submitted("a");
  await settle();
  expect(p.said()).toEqual([`toast a ledger: the machine did not start: ${quota}`, "line bad The machine from ledger did not start. The queue says why."]);
  p.set(job("a", "r"));
  await p.watch.read();
  p.see(false);
  const reads = p.reads();
  await p.tick();
  await p.tick();
  expect(p.reads()).toBe(reads);
  p.see(true);
  dom.document.fire("visibilitychange");
  await settle();
  expect(p.reads()).toBe(reads + 1);
});

test("the line about a batch the server no longer knows goes, and one that all started says so", async () => {
  const p = page();
  p.watch.submitted("gone");
  await settle();
  expect(p.said()).toEqual(["line good "]);
  p.watch.submitted("a");
  p.watch.take([job("a", "ss")], true);
  expect(p.said()).toEqual(["fleet", "line good seen All 2 machines from ledger started."]);
});

test("a failed read is tried again while a batch is on its way, with capped exponential backoff", async () => {
  const p = page();
  const warn = console.warn;
  console.warn = () => {};
  try {
    p.set(job("a", "r"));
    p.watch.submitted("a");
    await settle();
    p.set(null as unknown as Job);
    await p.tick(5000); // failure 1 -> retry in 5s
    const afterFirstFail = p.reads();
    await p.tick(5000);
    expect(p.reads()).toBe(afterFirstFail + 1); // failure 2 -> retry in 10s
    await p.tick(5000);
    expect(p.reads()).toBe(afterFirstFail + 1);
    await p.tick(5000);
    expect(p.reads()).toBe(afterFirstFail + 2); // failure 3 -> retry in 20s
    p.set(job("a", "s"));
    await p.tick(20_000);
  } finally { console.warn = warn; }
  expect(p.said()).toEqual(["fleet", "line good The machine from ledger started."]);
});

test("a reason is told only when all failures share it and it is short", () => {
  expect(failureText({ ...job("a", "ff"), copies: [{ state: "failed", message: "one." }, { state: "failed", message: "two" }] })).toBe("ledger: 2 of 2 machines did not start");
  expect(failureText(job("a", "f", "x".repeat(161)))).toBe("ledger: the machine did not start");
  expect(failureText(job("a", "f", "two\nlines"))).toBe("ledger: the machine did not start");
  expect(failureText(job("a", "sc", "Provisioning queue wait limit reached."))).toBe("ledger: 1 of 2 machines did not start: Provisioning queue wait limit reached");
  expect([resultText(job("a", "sr")), resultText(job("a", "s"))]).toEqual([null, "The machine from ledger started."]);
});

test("started copies with sortie warnings notify once when unseen and format warningText", () => {
  const p = page();
  const withWarn: Job = {
    id: "w1",
    from: "ledger",
    copies: [{ state: "started", session: "20261224-010101", warnings: ["Grok hold ended early."] }],
  };
  expect(warningText(withWarn)).toBe("ledger: started with a warning: Grok hold ended early");
  p.watch.take([withWarn], false);
  p.watch.take([withWarn], false); // repeat poll does not toast twice
  expect(p.said()).toEqual([]); // pre-existing warning on initial load does not toast
  const nextWarn: Job = {
    id: "w2",
    from: "ledger",
    copies: [{ state: "started", session: "20261224-010102", warnings: ["Grok hold ended early."] }],
  };
  p.watch.take([withWarn, nextWarn], false);
  p.watch.take([withWarn, nextWarn], false);
  expect(p.said()).toEqual(["warn w2 ledger: started with a warning: Grok hold ended early", "fleet"]);
});

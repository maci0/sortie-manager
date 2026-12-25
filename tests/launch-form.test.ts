import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyCount } from "../src/copies.ts";
import { launchArgv } from "../src/launch.ts";
import type { Schema } from "../src/sortie.ts";
import { mountLaunch, refusedField } from "../web/launch.ts";
import { FakeElement, installDom, settle } from "./fixtures/fake-dom.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";

// The launch form with the server and its socket answered by hand: it stays open until there is an answer, and the answer is told where the operator is.

class Socket {
  static readonly OPEN = 1;
  static all: Socket[] = [];
  readyState = 0;
  sent: string[] = [];
  readonly url: string;
  private readonly on: [string, (e: unknown) => void, AbortSignal | undefined][] = [];
  constructor(url: string) { this.url = url; Socket.all.push(this); }
  addEventListener(type: string, fn: (e: unknown) => void, opts?: { signal?: AbortSignal }) { this.on.push([type, fn, opts?.signal]); }
  send(frame: string) { this.sent.push(frame); }
  close() { this.readyState = 3; }
  async fire(type: string, event: unknown = {}) {
    if (type === "open") this.readyState = Socket.OPEN;
    for (const [t, fn, signal] of this.on) if (t === type && !signal?.aborted) fn(event);
    await settle();
  }
}

/** The fields of a form as the browser would send them. */
class Fields extends Map<string, string> {
  constructor(form: FakeElement) {
    super();
    for (const e of form.querySelectorAll("[name]")) {
      if (e.disabled || (e.type === "checkbox" && !(e as unknown as { checked: boolean }).checked)) continue;
      this.set(e.getAttribute("name") as string, e.type === "checkbox" ? "on" : e.value);
    }
  }
}

let dom: ReturnType<typeof installDom>;
/** What the tab stores for as long as it is open. */
const tab = new Map<string, string>();
beforeEach(() => {
  Socket.all = [];
  tab.clear();
  dom = installDom({
    WebSocket: Socket, FormData: Fields, CSSStyleSheet: class { replaceSync() {} },
    location: { origin: "http://127.0.0.1:7777" }, sessionStorage: { getItem: (k: string) => tab.get(k) ?? null, setItem: (k: string, v: string) => { tab.set(k, v); } },
  });
  dom.document.body.insertAdjacentHTML("beforeend", `<button id="open-launch"></button><p id="fleet-action-status"></p>`);
});
afterEach(() => dom.restore());

class Lost extends Error {}

type Machine = { id: string; machine: string; name: string };
/** `store` null is a browser without room for site data; `limit` the operator's longest lifetime. */
async function form(attach: boolean | null, { store = new Map<string, string>(), limit = 0 }: { store?: Map<string, string> | null; limit?: number } = {}) {
  const timers = fakeTimers();
  const machines: Machine[] = [];
  let open_ = "";
  const pane = dom.document.createElement("div");
  pane.tabIndex = -1;
  dom.document.body.append(pane);
  const posts: { key: string; body: string; answer: PromiseWithResolvers<unknown> }[] = [];
  const opened: { title: string; live: unknown; quiet: boolean; code: PromiseWithResolvers<number | null> }[] = [];
  const did: string[] = [];
  let keys = 0;
  const set = (id: string, text: string, tone = "") => { const e = dom.get(id); e.className = `status-line ${tone}`; e.textContent = text; };
  const { open, clone } = mountLaunch({
    api: <T>(_path: string, init?: RequestInit) => {
      const answer = Promise.withResolvers<unknown>();
      posts.push({ key: (init?.headers as Record<string, string>)["idempotency-key"] ?? "", body: String(init?.body), answer });
      return answer.promise as Promise<T>;
    },
    ask: async () => true, guard: async (p) => { await p; }, setStatus: set, setBusy: (b, on) => { b.disabled = on; b.setAttribute("aria-busy", String(on)); },
    storeGet: (k) => store?.get(k) ?? null, storeSet: (k, v) => Boolean(store?.set(k, v)),
    submitKey: (map, _scope, payload) => { if (map.payload !== payload || !map.key) Object.assign(map, { key: `k${++keys}`, payload }); return map.key; },
    clearSubmitKey: (map) => { Object.assign(map, { key: "", payload: "" }); },
    releaseSubmitKey: (map, _scope, e) => { if (!(e instanceof Lost)) Object.assign(map, { key: "", payload: "" }); },
    answerLost: (e) => e instanceof Lost,
    needMeta: async () => ({ profiles: ["gauntlet", "k0s", "shell"], backends: ["grok", "ssh"], sessionName: true, labels: true, rendezvous: ["tailcat"], ...(limit ? { workloadTTL: true, launchLimits: { maxTtlSeconds: limit } } : {}) }),
    readCustoms: async () => ({ builtin: [], custom: ["custom", "scr\u00e9e"].map((name) => ({ name, path: `/profiles/${name}.sh` })) }) as never,
    sshHostOf: () => "", fleet: () => machines as never, selected: () => open_ || null, select: (id) => { open_ = id; }, attach: (i) => { did.push(`attached ${i.id}`); }, refreshFleet: async () => { did.push("fleet read"); },
    dock: async () => ({
      open: (title: string, _path: string, _params: unknown, live: unknown, quiet: boolean) => {
        const code = Promise.withResolvers<number | null>();
        opened.push({ title, live, quiet, code });
        if (!quiet) pane.focus();
        return code.promise;
      },
      newest: pane,
    }) as never,
    openProvisioning: async () => { did.push("queue opened"); },
    submitted: (job, text) => { did.push(`${job}: ${text}`); },
    readQueue: () => { did.push("queue read"); },
    browserTimers: timers,
  });
  const show = async () => { await open(dom.get("open-launch") as unknown as HTMLElement); await settle(); };
  await show();
  const field = (name: string) => dom.get("launch-form").elements.namedItem(name) as FakeElement & { checked: boolean };
  if (attach !== null) { // else as the form opened
    field("attach").checked = attach;
    field("dir").value = "/src/ledger";
  }
  return {
    timers, posts, opened, did, field, show, clone, machines, pane, pick: (id: string) => { open_ = id; },
    plan: () => dom.get("launch-plan").textContent,
    dialog: dom.get("launch"),
    status: () => dom.get("launch-status").textContent,
    page: () => dom.get("fleet-action-status").textContent,
    draft: () => (JSON.parse(store?.get("sortie-manager.launch-draft") ?? "{}") as { dir?: string }).dir,
    async submit() { dom.get("launch-form").fire("submit"); await settle(); },
    async answer(v: unknown) { posts.at(-1)?.answer.resolve(v); await settle(); },
    async fail(e: Error) { posts.at(-1)?.answer.reject(e); await settle(); },
    socket: () => Socket.all.at(-1) as Socket,
  };
}
const frame = (f: object) => ({ data: JSON.stringify(f) });
const bytes = (text: string) => ({ data: new TextEncoder().encode(text).buffer });

test("a refused launch keeps the form open and says why at the field it is about", async () => {
  for (const attach of [false, true]) {
    dom.document.body.querySelector("#launch")?.remove();
    const f = await form(attach);
    await f.submit();
    expect([f.dialog.open, dom.get("launch-go").disabled, dom.get("launch-go").textContent]).toEqual([true, true, "Launching…"]);
    const why = "Checkout does not exist: /src/ledger";
    if (attach) {
      await f.socket().fire("open");
      expect(f.socket().sent).toEqual([JSON.stringify({ t: "r", c: 80, r: 24 })]); // the server closes a refused launch only then
      await f.socket().fire("message", bytes(why));
      await f.socket().fire("message", frame({ t: "exit", code: 2 }));
      await f.socket().fire("close", { code: 1008, reason: why });
    } else await f.fail(new Error(why));
    const dir = f.field("dir");
    expect([f.dialog.open, dom.get("launch-go").disabled, dom.get("launch-go").textContent]).toEqual([true, false, "Launch"]);
    expect(dom.get("launch-refusal").textContent).toBe(why);
    expect([dir.getAttribute("aria-invalid"), dir.getAttribute("aria-describedby")]).toEqual(["true", "launch-refusal launch-dir-hint"]);
    expect(dom.document.activeElement).toBe(dir);
    expect([f.status(), f.page(), f.opened.length]).toEqual(["Nothing was launched. Correct the marked field.", "", 0]);
    // The mark goes with the first change of the form: another field can be the cause. A preset's name is not part of the launch.
    dom.get("preset-name").fire("input");
    expect(dir.getAttribute("aria-invalid")).toBe("true");
    f.field("backend").fire("input");
    expect([dir.hasAttribute("aria-invalid"), dir.getAttribute("aria-describedby"), dom.document.getElementById("launch-refusal"), f.status()]).toEqual([false, "launch-dir-hint", null, ""]);
  }
});

test("a refusal about no field of the form is said beside Launch, with the focus", async () => {
  const f = await form(false);
  await f.submit();
  await f.fail(new Error("Provisioning queue is full. Try again after queued work finishes or job history expires."));
  expect([f.dialog.open, f.status()]).toEqual([true, "Nothing was launched: Provisioning queue is full. Try again after queued work finishes or job history expires."]);
  expect(dom.document.activeElement).toBe(dom.get("launch-status"));
  // Someone who has gone on to change the form keeps the focus, and an old value is not marked in the new one.
  await f.submit();
  f.field("dir").value = "/src/other";
  dom.get("launch-close").focus();
  await f.fail(new Error("Checkout does not exist: /src/ledger"));
  expect([f.status(), f.field("dir").hasAttribute("aria-invalid")]).toEqual(["Nothing was launched: Checkout does not exist: /src/ledger.", false]);
  expect(dom.document.activeElement).toBe(dom.get("launch-close"));
});

test("a queued launch closes the form once the server has it, forgets the draft and opens the queue", async () => {
  const f = await form(false);
  f.field("count").value = "3";
  await f.submit();
  expect([f.dialog.open, f.did]).toEqual([true, []]);
  await f.answer({ id: "j1" });
  expect(f.dialog.open).toBe(false);
  expect(f.did).toEqual(["j1: Submitted 3 machines from ledger to the queue", "queue opened"]);
  expect(f.draft()).toBeUndefined();
  // The same launch in progress adds nothing: that is no reason to close the form.
  await f.show();
  f.field("dir").value = "/src/ledger";
  await f.submit();
  await f.answer({ id: "j1", joined: true });
  expect([f.dialog.open, f.did.length]).toEqual([true, 2]);
  expect(f.status()).toContain("the same launch is still in progress");
});

test("a lost answer keeps the form, says that the launch may be running, and sends the same key again", async () => {
  const f = await form(false);
  await f.submit();
  await f.fail(new Lost("no connection"));
  expect(f.dialog.open).toBe(true);
  expect(f.status()).toBe("No answer about the launch from ledger, which may be running: no connection. Look at the queue. If it is not there, press Launch again with the form unchanged, which cannot start it twice.");
  expect(f.did).toEqual(["queue read"]);
  await f.submit();
  expect(f.posts.map((p) => p.key)).toEqual(["k1", "k1"]);
  await f.answer({ id: "j1" });
  dom.document.body.querySelector("#launch")?.remove();

  const t = await form(true);
  const idem = () => new URL(t.socket().url).searchParams.get("idem");
  await t.submit();
  await t.socket().fire("open");
  await t.socket().fire("close", { code: 1006, reason: "" });
  expect([t.dialog.open, idem()]).toEqual([true, "k1"]);
  expect(t.status()).toContain("No answer about the launch from ledger, which may be running.");
  // A connection that never opened started nothing.
  await t.submit();
  await t.socket().fire("close", { code: 1006, reason: "" });
  expect([t.dialog.open, idem()]).toEqual([true, "k1"]);
  expect(t.status()).toBe("Nothing was launched from ledger: the server did not answer. If it was restarted, sign in with its new link, then launch again.");
  expect(t.did).toEqual(["fleet read"]); // which finds out whether the page is signed out
  // The retry is held back by the first one, which runs: its key stays too.
  await t.submit();
  await t.socket().fire("open");
  await t.socket().fire("close", { code: 1008, reason: "launch already in progress" });
  expect(t.status()).toContain("Nothing new was launched: the same launch is still running or has just finished.");
  await t.submit();
  expect(idem()).toBe("k1");
  // One that ran nothing frees the key.
  await t.socket().fire("message", frame({ t: "exit", code: -1 }));
  await t.socket().fire("close", { code: 1011, reason: "cannot run sortie" });
  expect(t.status()).toBe("Nothing was launched: cannot run sortie.");
  await t.submit();
  expect(idem()).toBe("k2");
});

test("a slow answer is named, and the form can be closed: the page then says how it went", async () => {
  const f = await form(false);
  await f.submit();
  f.timers.advance(1999);
  expect(f.status()).toBe("");
  f.timers.advance(1);
  expect(f.status()).toBe("Still waiting for the server. You can close this form: the page says how the launch went.");
  dom.get("launch-close").click();
  expect([f.page(), f.draft()]).toEqual(["Launching ledger. The server has not answered yet.", "/src/ledger"]);
  await f.fail(new Error("Checkout does not exist: /src/ledger"));
  expect(f.page()).toBe("Could not launch ledger: Checkout does not exist: /src/ledger. Press Launch machine to correct the form.");
  expect(f.draft()).toBe("/src/ledger");
  // Taken after the form was closed: the queue does not open over what the operator does now.
  await f.show();
  await f.submit();
  dom.get("launch-close").click();
  await f.answer({ id: "j2" });
  expect(f.did).toEqual(["j2: Submitted 1 machine from ledger to the queue"]);
  expect(f.draft()).toBeUndefined();
});

test("a launch in a terminal closes the form when sortie runs, and one closed before leaves the keyboard alone", async () => {
  const f = await form(true);
  await f.submit();
  await f.socket().fire("open");
  expect([f.dialog.open, f.opened.length]).toEqual([true, 0]);
  await f.socket().fire("message", frame({ t: "started" }));
  expect([f.dialog.open, f.opened.map((o) => [o.title, o.live, o.quiet])]).toEqual([false, [["launch ledger", f.socket(), false]]]);
  expect(dom.get("launch-go").disabled).toBe(true); // one launch at a time, until its terminal has ended
  f.opened[0]?.code.resolve(2);
  await settle();
  expect(f.page()).toContain("Launch failed (exit 2). See the terminal output");
  await f.show();
  expect(f.field("dir").value).toBe("/src/ledger");
  await f.submit();
  dom.get("launch-close").click();
  await f.socket().fire("message", frame({ t: "started" }));
  expect([f.opened.at(-1)?.quiet, f.page()]).toEqual([true, "Launching ledger. Its output is in the terminal."]);
  f.opened.at(-1)?.code.resolve(0);
  await settle();
  expect(f.page()).toBe("Launched. The machine is not in the list yet. Open it from there to attach.");
});

test("a launch that sortie ended is a new one the next time, and one with an unknown end is the same", async () => {
  // The server refuses the key of a launch for 10 minutes after its end.
  for (const [code, key] of [[2, "k2"], [130, "k2"], [null, "k1"], [137, "k1"]] as const) {
    dom.document.body.querySelector("#launch")?.remove();
    tab.clear();
    const f = await form(true);
    const run = async () => {
      await f.submit();
      await f.socket().fire("open");
      await f.socket().fire("message", frame({ t: "started" }));
      return new URL(f.socket().url).searchParams.get("idem");
    };
    expect(await run()).toBe("k1");
    f.opened[0]?.code.resolve(code);
    await settle();
    await f.show();
    expect([code, await run()]).toEqual([code, key]);
  }
});

test("a clone of a machine that runs a script says what sortie does not tell about it", async () => {
  const f = await form(false);
  const clone = async (profile: string) => {
    await f.clone({ id: "grok-1", name: "scout", backend: "grok", profile, dir: "/src/ledger" } as never);
    return [f.field("profile").value, f.status()];
  };
  // sortie calls every script "custom", and one of yours may have that name.
  expect(await clone("custom")).toEqual(["gauntlet", "sortie does not say which script scout runs; pick a profile before launching"]);
  // The name of a Compose service, in the other Unicode form.
  expect(await clone("scre\u0301e")).toEqual(["custom:scr\u00e9e", "Cloning scout with your script scr\u00e9e. sortie lists only the name: check that it is the same script"]);
  expect((await clone("gone"))[1]).toBe("No profile or saved script is called gone; pick a profile before launching");
  expect(await clone("k0s")).toEqual(["k0s", "Cloning scout"]);
});

test("a launch without an answer keeps its key and its form across a reload", async () => {
  const store = new Map<string, string>();
  const f = await form(false, { store });
  f.field("name").value = "scout";
  await f.submit();
  const payload = f.posts[0]?.body;
  expect(tab.get("sortie-manager.launch-submit")).toBe(JSON.stringify({ key: "k1", payload }));
  tab.set("sortie-manager.launch-submit", JSON.stringify({ key: "k9", payload })); // each form of this test counts its keys from 1
  const reload = async () => { dom.document.body.querySelector("#launch")?.remove(); return form(null, { store }); };
  const r = await reload();
  expect([r.field("dir").value, r.field("name").value, r.field("attach").checked]).toEqual(["/src/ledger", "scout", false]);
  await r.submit();
  expect(r.posts.map((p) => [p.key, p.body])).toEqual([["k9", String(payload)]]);
  await r.answer({ id: "j1" });
  // One that was answered gives it up, and what is no key in there is not taken for one.
  expect(tab.get("sortie-manager.launch-submit")).toBe(JSON.stringify({ key: "", payload: "" }));
  tab.set("sortie-manager.launch-submit", "null");
  expect((await reload()).dialog.open).toBe(true);
});

test("without room for site data the form keeps what was typed while the page is open", async () => {
  const f = await form(false, { store: null });
  f.field("message").value = "review the ledger";
  dom.get("launch-close").click();
  await f.show();
  expect([f.field("dir").value, f.field("message").value]).toEqual(["/src/ledger", "review the ledger"]);
  await f.submit();
  await f.answer({ id: "j1" });
  await f.show();
  expect([f.field("dir").value, f.field("message").value]).toEqual(["/src/ledger", ""]); // the last launch, no longer the draft
});

test("a machine is attached to only while the keyboard is still with its launch", async () => {
  dom.document.body.insertAdjacentHTML("beforeend", `<input id="filter">`);
  const run = async (meanwhile: (f: Awaited<ReturnType<typeof form>>) => void) => {
    dom.document.body.querySelector("#launch")?.remove();
    tab.clear();
    const f = await form(true);
    await f.submit();
    await f.socket().fire("open");
    await f.socket().fire("message", frame({ t: "started" }));
    f.machines.push({ id: "grok-1", machine: "running", name: "scout" });
    meanwhile(f);
    f.opened[0]?.code.resolve(0);
    await settle();
    return [f.did.includes("attached grok-1"), f.page()];
  };
  expect(await run(() => {})).toEqual([true, ""]);
  expect(await run(() => { dom.document.activeElement = dom.document.body; })).toEqual([true, ""]);
  expect(await run(() => { dom.get("filter").focus(); })).toEqual([false, "Launched scout. Open it to attach."]);
  expect(await run((f) => { f.pick("grok-1"); dom.get("filter").focus(); })).toEqual([false, "Launched scout. Press Attach for its terminal."]);
});

test("the plan counts with the lifetime that the operator sets", async () => {
  const f = await form(false, { limit: 90 });
  f.field("dir").fire("input");
  expect(f.plan()).toBe("Queues one grok machine to run gauntlet in the checkout ledger. sortie asks for its removal when it ends, after 1m 30s at the latest.");
  f.field("ttlSeconds").value = "45";
  f.field("ttlSeconds").fire("input");
  expect(f.plan()).toEndWith("after 45s at the latest.");
  f.field("keep").checked = true;
  f.field("keep").fire("input");
  expect(f.plan()).toBe("A machine with a lifetime cannot be kept. Clear Keep the VM to launch.");
});

test("each refusal of the server that names a field of the form is shown at that field", () => {
  const schema: Schema = { version: "0.36.0", profiles: ["gauntlet", "k0s", "shell"], backends: ["agy", "grok", "provider", "ssh"], sessionName: true, labels: true, rendezvous: ["tailcat", "tailnet"], workloadTTL: true };
  const dir = import.meta.dir;
  const good = { dir, backend: "grok", profile: "k0s" };
  const cases: [string, object, { terminal?: boolean; count?: number }?][] = [
    ["dir", { ...good, dir: "" }], ["dir", { ...good, dir: "src" }], ["dir", { ...good, dir: "/nonexistent-sortie-manager" }], ["dir", { ...good, dir: import.meta.path }], ["dir", { ...good, dir: "/a\u0000" }],
    ["backend", { ...good, backend: "aws" }],
    ["host", { ...good, host: "box" }], ["host", { ...good, backend: "ssh", host: "a b" }],
    ["provider", { ...good, provider: "x" }], ["provider", { ...good, backend: "provider", provider: "X" }],
    ["profile", { dir, backend: "grok" }], ["profile", { ...good, profile: "nope" }], ["profile", { ...good, profile: "", profileFile: "/nonexistent-sortie-manager.sh" }],
    ["envFile", { ...good, envFile: "/nonexistent-sortie-manager.env" }], ["envFile", { ...good, profile: "shell", envFile: import.meta.path }],
    ["image", { ...good, profile: "gauntlet", image: "x" }],
    ["message", { ...good, backend: "ssh", message: "x" }], ["message", { ...good, message: "x".repeat(70_000) }],
    ["name", { ...good, name: "1" }],
    ["labels", { ...good, labels: ["a"] }], ["labels", { ...good, labels: ["a\u0000=b"] }],
    ["rendezvous", { ...good, rendezvous: "ntfy" }], ["rendezvous", { ...good, backend: "agy", rendezvous: "tailnet" }],
    ["ttlSeconds", { ...good, ttlSeconds: 0 }], ["ttlSeconds", { ...good, ttlSeconds: 60 }, { terminal: true }], ["profile", { ...good, profile: "shell", ttlSeconds: 60 }], ["keep", { ...good, keep: true, ttlSeconds: 60 }],
    ["args", { ...good, profile: "shell", args: ["x"] }], ["args", { ...good, args: ["\u0000"] }],
  ];
  for (const [field, spec, opts] of cases) {
    let said = "";
    try { launchArgv(spec, schema, { ttlLimit: undefined, ...opts }); } catch (e) { said = (e as Error).message; }
    expect([said !== "", refusedField(said)], said).toEqual([true, field]);
  }
  expect(() => copyCount(99)).toThrow("Machines must be");
  expect(refusedField("Machines must be a whole number from 1 to 20")).toBe("count");
  for (const other of ["Local machine budget is 2 saved sessions including pending launches", "Provider options must be a list of at most 64 items", "launch already in progress", ""]) expect(refusedField(other)).toBe("");
});

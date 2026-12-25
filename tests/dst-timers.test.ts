import { expect, test } from "bun:test";
import { clearTermStall, termStall, wsDesktopSend } from "../src/desktopws.ts";
import { PaseoTunnels } from "../src/paseo.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";

test("termStall and wsDesktopSend stall teardowns fire off the injected queue, not real time", () => {
  const fake = fakeTimers();
  const { advance } = fake;
  let stalls = 0;
  const d: { stallTimer?: unknown } = {};
  termStall(d, () => stalls++, 5000, fake);
  advance(4999);
  expect(stalls).toBe(0);
  advance(1);
  expect(stalls).toBe(1);

  // drain clears a stall armed on the fake queue through the remembered queue
  const d2: { stallTimer?: unknown } = {};
  let stalls2 = 0;
  termStall(d2, () => stalls2++, 5000, fake);
  clearTermStall(d2);
  advance(5000);
  expect(stalls2).toBe(0);
});

test("wsDesktopSend parks and stalls off the injected queue", async () => {
  const fake = fakeTimers();
  const { advance } = fake;
  let stalls = 0;
  const data: { id: string; resumeDesktop?: Array<() => void> } = { id: "20261211-122115" };
  const ws = {
    readyState: 1,
    data,
    sendBinary: () => -1,
    pause: () => {},
    resume: () => {},
  };
  const sent = wsDesktopSend(ws, new Uint8Array([1]), () => stalls++, undefined, fake);
  advance(30_000);
  await sent;
  expect(stalls).toBe(1);
});

test("PaseoTunnels readiness deadline stops a never-ready tunnel off the injected queue", async () => {
  const fake = fakeTimers();
  const { advance } = fake;
  const tunnels = new PaseoTunnels("/no/such/sortie", 100, undefined, fake);
  let remoteDone = false;
  const started = tunnels.start("20261211-122115", 5901, async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 5000));
    remoteDone = true;
    return 5901;
  });
  advance(100);
  expect(await started).toBe(false);
  expect(remoteDone).toBe(false);
  tunnels.stopAll();
});

test("background log lines stamp the process-default clock, so one seed replays them", async () => {
  const { bindProcessContext, clearProcessContext, currentLogClock, runInRequest } = await import("../src/requestctx.ts");
  const { logLine } = await import("../src/log.ts");
  const at = Date.parse("2027-01-01T00:00:00Z");
  const clock = () => at;
  bindProcessContext(null, undefined, clock);
  try {
    expect(currentLogClock()).toBe(clock);
    const lines: string[] = [];
    logLine("warn", "background line", {}, (l) => lines.push(l));
    logLine("warn", "background line", {}, (l) => lines.push(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(lines[1]);
    expect((JSON.parse(lines[0] ?? "{}") as Record<string, unknown>).ts).toBe("2027-01-01T00:00:00.000Z");
    // An ALS store without a clock still wins over the process default (no clock), like the registry fallback.
    const inner: string[] = [];
    runInRequest("rid-no-clock", null, () => logLine("warn", "inner", {}, (l) => inner.push(l)));
    expect(currentLogClock()).toBe(clock);
    expect(inner[0]).not.toBe(lines[0]);
  } finally {
    clearProcessContext(null, undefined, clock);
  }
  expect(currentLogClock()).toBeUndefined();
});

test("Activity toasts dismiss off the injected queue, not real time", async () => {
  const { Activity } = await import("../web/alerts.ts");
  const fake = fakeTimers();
  type Listener = () => void;
  const mkEl = () => {
    const el = {
      listeners: new Map<string, Listener>(),
      children: [] as unknown[],
      hidden: false,
      disabled: false,
      checked: false,
      title: "",
      textContent: "",
      className: "",
      type: "",
      dataset: {} as Record<string, string>,
      removed: false,
      addEventListener(name: string, fn: Listener) { el.listeners.set(name, fn); },
      getAttribute: () => null,
      setAttribute: () => {},
      querySelector: () => mkEl(),
      replaceChildren: (...kids: unknown[]) => { el.children = kids; },
      append: (...kids: unknown[]) => { el.children.push(...kids); },
      remove: () => { el.removed = true; },
      contains: () => false,
      focus: () => {},
    };
    return el;
  };
  const els = new Map<string, ReturnType<typeof mkEl>>();
  const toastsBox = mkEl();
  const g = globalThis as unknown as Record<string, unknown>;
  const origDocument = g.document;
  const origWindow = g.window;
  const origMatchMedia = g.matchMedia;
  const origNotification = g.Notification;
  g.document = {
    title: "",
    hidden: false,
    activeElement: null,
    addEventListener: () => {},
    createElement: () => mkEl(),
    getElementById: (id: string) => {
      if (id === "toasts") return toastsBox;
      let el = els.get(id);
      if (!el) { el = mkEl(); els.set(id, el); }
      return el;
    },
  };
  g.window = globalThis;
  g.matchMedia = () => ({ matches: false });
  g.localStorage = { getItem: () => null, setItem: () => {} };
  delete g.Notification;
  try {
    const act = new Activity(() => {}, () => 0, fake);
    act.toast("boom", "failed");
    expect(toastsBox.children).toHaveLength(1);
    const toastEl = toastsBox.children[0] as { removed: boolean };
    fake.advance(19_999);
    expect(toastEl.removed).toBe(false);
    fake.advance(1);
    expect(toastEl.removed).toBe(true);
  } finally {
    g.document = origDocument;
    g.window = origWindow;
    g.matchMedia = origMatchMedia;
    g.Notification = origNotification;
    delete g.localStorage;
  }
});

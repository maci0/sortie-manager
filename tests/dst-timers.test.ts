import { expect, test } from "bun:test";
import { clearTermStall, termStall, wsDesktopSend } from "../src/desktopws.ts";
import { PaseoTunnels } from "../src/paseo.ts";

/** Simulated timer queue: advancing `now` fires due callbacks, like the committed fakes in spawn-clocks/provisioning/collector. */
function fakeQueue() {
  type Timer = { at: number; fn: () => void; cleared: boolean };
  let now = 0;
  const timers: Timer[] = [];
  const fake = {
    setTimeout: (fn: () => void, ms: number) => {
      const t: Timer = { at: now + ms, fn, cleared: false };
      timers.push(t);
      return t as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (t: ReturnType<typeof setTimeout>) => {
      (t as unknown as Timer).cleared = true;
    },
  };
  const advance = (ms: number) => {
    now += ms;
    for (const t of [...timers].sort((a, b) => a.at - b.at)) {
      if (!t.cleared && t.at <= now) {
        t.cleared = true;
        t.fn();
      }
    }
  };
  return { fake, advance };
}

test("termStall and wsDesktopSend stall teardowns fire off the injected queue, not real time", () => {
  const { fake, advance } = fakeQueue();
  let stalls = 0;
  const d: { stallTimer?: unknown } = {};
  termStall(d, () => {}, () => stalls++, 5000, fake);
  advance(4999);
  expect(stalls).toBe(0);
  advance(1);
  expect(stalls).toBe(1);

  // drain clears a stall armed on the fake queue through the remembered queue
  const d2: { stallTimer?: unknown } = {};
  let stalls2 = 0;
  termStall(d2, () => {}, () => stalls2++, 5000, fake);
  clearTermStall(d2);
  advance(5000);
  expect(stalls2).toBe(0);
});

test("wsDesktopSend parks and stalls off the injected queue", async () => {
  const { fake, advance } = fakeQueue();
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
  const { fake, advance } = fakeQueue();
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

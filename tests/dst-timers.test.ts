import { expect, test } from "bun:test";
import { clearTermStall, termStall, wsDesktopSend } from "../src/desktopws.ts";
import { PaseoTunnels } from "../src/paseo.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";

test("termStall and wsDesktopSend stall teardowns fire off the injected queue, not real time", () => {
  const fake = fakeTimers();
  const { advance } = fake;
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

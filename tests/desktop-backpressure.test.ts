import { expect, test } from "bun:test";
import { wsDesktopSend } from "../src/desktopws.ts";

type FakeWs = {
  readyState: number;
  data: { kind: "desktop"; id: string; viewOnly: boolean; carry: Uint8Array; resumeDesktop?: Array<() => void> | undefined };
  sent: Uint8Array[];
  pauses: number;
  resumes: number;
  closed: boolean;
  send(data: string): number;
  sendBinary(data: Uint8Array): number;
  pause(): void;
  resume(): void;
  close(): void;
};

function fakeWs(sendResult: () => number): FakeWs {
  const ws: FakeWs = {
    readyState: WebSocket.OPEN,
    data: { kind: "desktop", id: "20261211-122115", viewOnly: true, carry: new Uint8Array(0) },
    sent: [],
    pauses: 0,
    resumes: 0,
    closed: false,
    send() { return 0; },
    sendBinary(data: Uint8Array) { ws.sent.push(data); return sendResult(); },
    pause() { ws.pauses++; },
    resume() { ws.resumes++; },
    close() { ws.closed = true; },
  };
  return ws;
}

test("wsDesktopSend delivers immediately when the socket queues the frame", async () => {
  const ws = fakeWs(() => 4);
  let stalled = false;
  await wsDesktopSend(ws, new Uint8Array([1, 2, 3, 4]), () => { stalled = true; });
  expect(ws.sent.length).toBe(1);
  expect(ws.pauses).toBe(0);
  expect(stalled).toBe(false);
  expect(ws.data.resumeDesktop).toBeUndefined();
});

test("wsDesktopSend pauses on a -1 (buffer full) send and resolves on drain via resumeDesktop", async () => {
  const ws = fakeWs(() => -1);
  let stalled = false;
  const pending = wsDesktopSend(ws, new Uint8Array([9]), () => { stalled = true; });
  expect(ws.pauses).toBe(1);
  expect(ws.data.resumeDesktop).toHaveLength(1);
  for (const finish of [...(ws.data.resumeDesktop ?? [])]) finish();
  await pending;
  expect(stalled).toBe(false);
  expect(ws.data.resumeDesktop).toBeUndefined();
});

test("wsDesktopSend resolves at once and never stalls when the socket is already gone", async () => {
  const ws = fakeWs(() => -1);
  ws.readyState = WebSocket.CLOSED;
  let stalled = 0;
  await wsDesktopSend(ws, new Uint8Array([1]), () => { stalled++; });
  expect(ws.sent.length).toBe(0);
  expect(ws.pauses).toBe(0);
  expect(stalled).toBe(0);
});

test("wsDesktopSend tears down through the stall path on a throwing send (logged, not delivered)", async () => {
  const ws = fakeWs(() => { throw new Error("peer gone"); });
  let stalled = false;
  await wsDesktopSend(ws, new Uint8Array([1]), () => { stalled = true; });
  expect(stalled).toBe(true);
  expect(ws.data.resumeDesktop).toBeUndefined();
});

test("wsDesktopSend tears down on stall only once, and a late drain is a no-op", async () => {
  const ws = fakeWs(() => -1);
  let stalls = 0;
  const pending = wsDesktopSend(ws, new Uint8Array([1]), () => { stalls++; });
  const parked = ws.data.resumeDesktop;
  expect(parked).toHaveLength(1);
  // Close path: releasing the parked waiter clears the stall timer, so no teardown follows.
  for (const finish of [...(parked ?? [])]) finish();
  await pending;
  expect(stalls).toBe(0);
  expect(ws.data.resumeDesktop).toBeUndefined();
  // A second drain after resolution must not re-fire anything.
  for (const finish of [...(parked ?? [])]) finish();
  expect(stalls).toBe(0);
});

test("wsDesktopSend parks concurrent stalled sends in a queue a drain releases together", async () => {
  // The bug: a second stalled send overwrote the single resumeDesktop slot, so the
  // drain released only the newest waiter and the first hung until its stall timer
  // tore down a healthy stream.
  const ws = fakeWs(() => -1);
  let stalls = 0;
  const first = wsDesktopSend(ws, new Uint8Array([1]), () => { stalls++; });
  const second = wsDesktopSend(ws, new Uint8Array([2]), () => { stalls++; });
  expect(ws.data.resumeDesktop).toHaveLength(2);
  for (const finish of [...(ws.data.resumeDesktop ?? [])]) finish();
  await Promise.all([first, second]);
  expect(stalls).toBe(0);
  expect(ws.data.resumeDesktop).toBeUndefined();
});

test("wsDesktopSend resumes the socket it paused when drain releases the waiter", async () => {
  const ws = fakeWs(() => -1);
  let stalled = false;
  const pending = wsDesktopSend(ws, new Uint8Array([9]), () => { stalled = true; });
  expect(ws.pauses).toBe(1);
  expect(ws.resumes).toBe(0);
  for (const finish of [...(ws.data.resumeDesktop ?? [])]) finish();
  await pending;
  // pause() stops socket reading (client input); leaving it paused drops every
  // later input frame for the session while display continues.
  expect(ws.resumes).toBe(1);
  expect(stalled).toBe(false);
});

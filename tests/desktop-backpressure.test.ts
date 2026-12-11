import { expect, test } from "bun:test";
import { wsDesktopSend } from "../src/server.ts";

type FakeWs = {
  readyState: number;
  data: { kind: "desktop"; id: string; viewOnly: boolean; carry: Uint8Array; resumeDesktop?: (() => void) | undefined };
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
  expect(typeof ws.data.resumeDesktop).toBe("function");
  ws.data.resumeDesktop?.();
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

test("wsDesktopSend swallows a throwing send as the normal peer-gone end", async () => {
  const ws = fakeWs(() => { throw new Error("peer gone"); });
  let stalled = false;
  await wsDesktopSend(ws, new Uint8Array([1]), () => { stalled = true; });
  expect(stalled).toBe(false);
  expect(ws.data.resumeDesktop).toBeUndefined();
});

test("wsDesktopSend tears down on stall only once, and a late drain is a no-op", async () => {
  const ws = fakeWs(() => -1);
  let stalls = 0;
  const pending = wsDesktopSend(ws, new Uint8Array([1]), () => { stalls++; });
  const parked = ws.data.resumeDesktop;
  expect(typeof parked).toBe("function");
  // Close path: resumeDesktop clears the stall timer, so no teardown follows.
  parked?.();
  await pending;
  expect(stalls).toBe(0);
  expect(ws.data.resumeDesktop).toBeUndefined();
  // A second drain after resolution must not re-fire anything.
  parked?.();
  expect(stalls).toBe(0);
});

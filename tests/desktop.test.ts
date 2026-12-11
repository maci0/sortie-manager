import { expect, test } from "bun:test";
import { viewOnlyFilter, viewOnlyMessageLen } from "../src/desktop.ts";

const u8 = (...a: number[]) => Uint8Array.from(a);
// KeyEvent (4): down=1, pad x2, keysym 0x61 -> 8 bytes.
const keyDown = u8(4, 1, 0, 0, 0, 0, 0, 0x61);
// FramebufferUpdateRequest (3): incremental=1, x,y,w,h -> 10 bytes.
const fbReq = u8(3, 1, 0, 0, 0, 0, 0, 10, 0, 10);
// PointerEvent (5): mask, pad? body is mask(1)+x(2)+y(2) after type -> 6 bytes total.
const ptr = u8(5, 1, 0, 5, 0, 5);
// ClientCutText (6): pad x3, uint32 len=2, "hi" -> 10 bytes.
const cut = u8(6, 0, 0, 0, 0, 0, 0, 2, 0x68, 0x69);

test("view-only filter drops keys, pointer and clipboard, passes display requests", () => {
  const { fwd, carry } = viewOnlyFilter(u8(...fbReq, ...keyDown, ...ptr, ...cut, ...fbReq), u8());
  expect([...fwd]).toEqual([...fbReq, ...fbReq]);
  expect(carry.length).toBe(0);
});

test("view-only filter holds a partial message across chunks", () => {
  const first = viewOnlyFilter(u8(...keyDown.slice(0, 3)), u8());
  expect(first.fwd.length).toBe(0);
  expect(first.carry.length).toBe(3);
  const second = viewOnlyFilter(u8(...keyDown.slice(3), ...fbReq), first.carry);
  expect([...second.fwd]).toEqual([...fbReq]);
  expect(second.carry.length).toBe(0);
});

test("view-only filter frames a genuine noVNC SetExtendedDesktopSize (screen count at byte 7)", () => {
  // noVNC setDesktopSize wire form: type, pad, width u16, height u16, number-of-screens u8, pad u8, then 16 bytes per screen.
  const one = u8(251, 0, 0, 200, 0, 100, 0, 1, ...new Array(16).fill(0));
  expect(viewOnlyMessageLen(one, 251)).toBe(24);
  const m251 = new Uint8Array(40);
  m251[0] = 251;
  m251[7] = 2;
  m251.set(keyDown, 16); // payload bytes that look like a KeyEvent stay inert inside the message
  const fb = u8(...fbReq);
  const { fwd, carry } = viewOnlyFilter(u8(...m251, ...fb), u8());
  expect([...fwd]).toEqual([...m251, ...fb]);
  expect(carry.length).toBe(0);
  expect(viewOnlyMessageLen(m251, 251)).toBe(40);
});

test("view-only lens handle count-prefixed and extended forms", () => {
  expect(viewOnlyMessageLen(u8(2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0), 2)).toBe(12);
  expect(viewOnlyMessageLen(u8(5, 0x81, 0, 1, 0, 1, 0), 5)).toBe(7);
  expect(viewOnlyMessageLen(u8(5, 0x01, 0, 1, 0, 1), 5)).toBe(6);
  expect(viewOnlyMessageLen(u8(6, 0, 0, 0, 0xff, 0xff, 0xff, 0xfe, 1, 2), 6)).toBe(10);
  expect(viewOnlyMessageLen(u8(99, 0, 0, 0), 99)).toBe(0);
});

test("view-only filter frames multi-screen SetExtendedDesktopSize whole, so payload cannot land on a KeyEvent boundary", () => {
  // 251 with 2 screens is 40 bytes; framing it as 24 desyncs the VNC server, which then reads the
  // next allowed message's payload as a new message. The payload KeyEvent must stay inert payload.
  const m251 = new Uint8Array(40);
  m251[0] = 251;
  m251[7] = 2;
  const enc = new Uint8Array(36);
  enc[0] = 2;
  enc[3] = 8;
  enc.set(keyDown, 16);
  const { fwd, carry } = viewOnlyFilter(u8(...m251, ...enc), u8());
  expect(fwd[40]).toBe(2);
  expect([...fwd]).toEqual([...m251, ...enc]);
  expect(carry.length).toBe(0);
  expect(viewOnlyMessageLen(m251, 251)).toBe(40);
  expect(viewOnlyMessageLen(u8(251, 0, 0, 200, 0, 100, 0, 1, ...new Array(16).fill(0)), 251)).toBe(24);
  expect(viewOnlyMessageLen(u8(248, 0, 0, 0, 0, 0, 0, 2, 5, 65, 66, 67, 68, 69), 248)).toBe(14);
});

test("view-only filter copies the held tail instead of pinning the whole chunk buffer", () => {
  // A 16 MiB WS chunk (Bun's max payload) holding one allowed message then unknown
  // bytes: the <=4096-byte carry must not keep the 16 MiB buffer alive for the
  // socket's life, nor let later messages grow it.
  const chunk = new Uint8Array(16 * 1024 * 1024 + 10);
  chunk.set([3, 1, 0, 0, 0, 0, 0, 10, 0, 10], 0);
  chunk.fill(99, 10);
  const { fwd, carry } = viewOnlyFilter(chunk, new Uint8Array(0));
  expect(fwd).toEqual(new Uint8Array([3, 1, 0, 0, 0, 0, 0, 10, 0, 10]));
  expect(carry.length).toBe(4096);
  expect(carry.buffer.byteLength).toBe(4096);
});

test("view-only filter does not grow the carry without bound on unknown or oversized messages", () => {
  const cutHead = u8(6, 0, 0, 0, 0x80, 0, 0, 0);
  let held = viewOnlyFilter(cutHead, u8()).carry;
  for (let i = 0; i < 10000; i++) held = viewOnlyFilter(u8(65), held).carry;
  expect(held.length).toBeLessThanOrEqual(8 + 255 * 16 + 8);
  const small = u8(6, 0, 0, 0, 0, 0, 0, 2, 0x68, 0x69);
  expect(viewOnlyFilter(small, u8()).fwd.length).toBe(0);
  expect(viewOnlyFilter(small, u8()).carry.length).toBe(0);
});

test("view-only filter holds a split variable-length message whole instead of forwarding a zero-padded prefix", () => {
  // SetEncodings (2) with one encoding is 8 bytes; the 4-byte head alone must hold,
  // never forward with invented zero payload the server would frame as the next message.
  const enc = u8(2, 0, 0, 1, 0xaa, 0xbb, 0xcc, 0xdd);
  expect(viewOnlyMessageLen(enc.subarray(0, 4), 2)).toBe(0);
  const first = viewOnlyFilter(enc.subarray(0, 4), u8());
  expect(first.fwd.length).toBe(0);
  expect([...first.carry]).toEqual([2, 0, 0, 1]);
  const second = viewOnlyFilter(enc.subarray(4), first.carry);
  expect([...second.fwd]).toEqual([...enc]);
  expect(second.carry.length).toBe(0);
});

test("view-only filter does not frame an extended pointer event from its short prefix", () => {
  // PointerEvent (5) with the 0x80 marker is 7 bytes; its 6-byte prefix is the short form.
  // Framing it as 6 would let the 7th byte (here a KeyEvent type) start the next message.
  const ext = u8(5, 0x81, 0, 1, 0, 1, 0);
  expect(viewOnlyMessageLen(ext.subarray(0, 6), 5)).toBe(0);
  expect(viewOnlyMessageLen(ext, 5)).toBe(7);
  const stream = u8(...ext, 3, 1, 0, 0, 0, 0, 0, 10, 0, 10);
  const bytewise: number[] = [];
  let carry: Uint8Array = u8();
  for (const b of stream) {
    const r = viewOnlyFilter(u8(b), carry);
    bytewise.push(...r.fwd);
    carry = r.carry;
  }
  expect(bytewise).toEqual([3, 1, 0, 0, 0, 0, 0, 10, 0, 10]);
});

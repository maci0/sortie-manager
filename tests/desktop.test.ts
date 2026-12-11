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

test("view-only lens handle count-prefixed and extended forms", () => {
  expect(viewOnlyMessageLen(u8(2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0), 2)).toBe(12);
  expect(viewOnlyMessageLen(u8(5, 0x81, 0, 1, 0, 1, 0), 5)).toBe(7);
  expect(viewOnlyMessageLen(u8(5, 0x01, 0, 1, 0, 1), 5)).toBe(6);
  expect(viewOnlyMessageLen(u8(6, 0, 0, 0, 0xff, 0xff, 0xff, 0xfe, 1, 2), 6)).toBe(10);
  expect(viewOnlyMessageLen(u8(99, 0, 0, 0), 99)).toBe(0);
});

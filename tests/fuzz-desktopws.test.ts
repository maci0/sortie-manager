/**
 * Seeded fuzzing for sending to desktop and terminal sockets (`wsDesktopSend`,
 * `termStall`, `clearTermStall`, `src/desktopws.ts`). The browser pauses,
 * drains and closes a socket whenever it wants, and the bytes come from a
 * remote VNC server or PTY. A send that fails or waits, a late drain or a
 * second stall must leave no waiter behind, start no second timer, tear down
 * once, and never pause the input of the page.
 *
 * The outcomes of the sends, and the order of drain, close and time, are
 * generated and compared with a model on one `fakeTimers()` queue;
 * `tests/desktop-backpressure.test.ts` has fixed cases. Set FUZZ_SEED /
 * FUZZ_ITERS to replay or extend. A failure prints seed and iteration.
 */
import { expect, test } from "bun:test";
import { TERM_STALL_MS, clearTermStall, termStall, wsDesktopSend } from "../src/desktopws.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";
import { fakeTimers } from "./fixtures/fake-timers.ts";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(500);

/** The stall limit of a desktop in production, which `wsDesktopSend` does not export. */
const DESKTOP_STALL_MS = 30_000;

type Outcome = "queued" | "full" | "throw";

function outcome(rand: () => number): Outcome {
  const r = rand();
  return r < 0.35 ? "queued" : r < 0.7 ? "full" : "throw";
}

/**
 * A fake desktop socket. `sendBinary` gives the outcomes in order and repeats
 * the last one, and every effect goes into `events`. `resumeDesktop` holds the
 * waiters that the server's drain and close handlers release.
 */
function fakeSocket(outcomes: readonly Outcome[], events: string[]) {
  let sends = 0;
  const ws = {
    readyState: WebSocket.OPEN as number,
    data: { id: "20261211-122115", resumeDesktop: undefined as Array<() => void> | undefined },
    sendBinary(data: Uint8Array) {
      events.push(`send:${data.length}`);
      const o = outcomes[Math.min(sends++, outcomes.length - 1)];
      if (o === "throw") throw new Error("peer gone");
      return o === "queued" ? data.length : -1;
    },
    pause() {
      events.push("pause");
    },
    resume() {
      events.push("resume");
    },
  };
  return ws;
}

/** What a sequence of `wsDesktopSend` calls does on an open socket. */
function model(outcomes: readonly Outcome[], sends: number) {
  const at = (i: number): Outcome => outcomes[Math.min(i, outcomes.length - 1)] ?? "queued";
  const parkedIdx = Array.from({ length: sends }, (_, i) => i).filter((i) => at(i) === "full");
  const thrown = Array.from({ length: sends }, (_, i) => i).filter((i) => at(i) === "throw");
  const immediate = sends - parkedIdx.length;
  return { parked: parkedIdx.length, thrown: thrown.length, immediate };
}

test("fuzz: wsDesktopSend settles once per frame and leaves no waiter behind", async () => {
  const rand = rng(SEED);
  for (let i = 0; i < ITERS; i++) {
    const where = `iter ${i} seed ${SEED}`;
    const timers = fakeTimers();
    const cap = captureStderr();
    try {
      const open = rand() < 0.85;
      const sends: number = 1 + Math.floor(rand() * 4);
      const outcomes = Array.from({ length: sends }, () => outcome(rand)) as Outcome[];
      const events: string[] = [];
      const ws = fakeSocket(outcomes, events);
      if (!open) ws.readyState = WebSocket.CLOSED;
      let stalls = 0;
      const onStall = () => {
        stalls++;
      };
      let settled = 0;
      const pending: Promise<void>[] = [];
      for (let s = 0; s < sends; s++) {
        const p = wsDesktopSend(ws, new Uint8Array([s + 1]), onStall, undefined, timers);
        pending.push(p.then(() => {
          settled++;
        }));
      }
      if (!open) {
        await Promise.all(pending);
        expect(settled, `${where} closed settles all`).toBe(sends);
        expect(events, `${where} closed never sends`).toEqual([]);
        expect(stalls, `${where} closed never stalls`).toBe(0);
        expect(ws.data.resumeDesktop, `${where} closed parks nothing`).toBeUndefined();
        continue;
      }
      const m = model(outcomes, sends);
      // A send that throws stalls and resolves at once, a queued one resolves
      // at once, and a full one waits. The socket goes on reading input.
      const parked = [...(ws.data.resumeDesktop ?? [])];
      expect(parked.length, `${where} one waiter per full send`).toBe(m.parked);
      expect(events, `${where} only sends`).toEqual(Array.from({ length: sends }, () => "send:1"));
      if (m.parked === 0) {
        await settleAll(pending, where);
        expect(settled, `${where} immediate settles`).toBe(sends);
        expect(ws.data.resumeDesktop, `${where} nothing parked`).toBeUndefined();
        expect(stalls, `${where} one stall per throwing send`).toBe(m.thrown);
        // No timer may run for such a frame.
        timers.advance(DESKTOP_STALL_MS * 2);
        expect(stalls, `${where} no late stall`).toBe(m.thrown);
        continue;
      }
      // A waiting frame resolves with the drain, the close or the stall.
      await flush();
      expect(settled, `${where} parked frames unsettled`).toBe(m.immediate);
      expect(stalls, `${where} throws stalled at once`).toBe(m.thrown);
      const action = pick(rand, ["drain", "stall", "partial"] as const);
      if (action === "drain") {
        for (const finish of parked) finish();
        await settleAll(pending, where);
        expect(events, `${where} drain leaves the socket alone`).toHaveLength(sends);
        expect(settled, `${where} drain settles all`).toBe(sends);
        expect(stalls, `${where} drain adds no stall`).toBe(m.thrown);
        expect(ws.data.resumeDesktop, `${where} drain unparks`).toBeUndefined();
        // A second drain and the cleared timers do nothing.
        for (const finish of parked) finish();
        timers.advance(DESKTOP_STALL_MS * 2);
        expect(stalls, `${where} late drain never stalls`).toBe(m.thrown);
        expect(settled, `${where} settled once`).toBe(sends);
      } else if (action === "stall") {
        timers.advance(DESKTOP_STALL_MS);
        await settleAll(pending, where);
        expect(settled, `${where} stall settles all`).toBe(sends);
        expect(stalls, `${where} one stall per parked waiter plus throws`).toBe(m.thrown + parked.length);
        expect(ws.data.resumeDesktop, `${where} stall unparks`).toBeUndefined();
        for (const finish of parked) finish();
        expect(stalls, `${where} late drain no second stall`).toBe(m.thrown + parked.length);
      } else {
        timers.advance(DESKTOP_STALL_MS - 1);
        await flush();
        expect(settled, `${where} before the bound parked stay unsettled`).toBe(m.immediate);
        expect(stalls, `${where} before the bound no new stall`).toBe(m.thrown);
        timers.advance(1);
        await settleAll(pending, where);
        expect(settled, `${where} at the bound all settle`).toBe(sends);
        expect(stalls, `${where} at the bound one stall per waiter`).toBe(m.thrown + parked.length);
      }
    } finally {
      cap.restore();
    }
  }
});

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

/** Awaits every frame; none may reject. */
async function settleAll(pending: Promise<void>[], where: string): Promise<void> {
  const results = await Promise.allSettled(pending);
  expect(results.every((r) => r.status === "fulfilled"), `${where} every frame fulfils`).toBe(true);
}

test("fuzz: termStall starts one timer per stall, clearTermStall stops it, and the teardown runs once", () => {
  const rand = rng(SEED ^ 0x7e57);
  for (let i = 0; i < ITERS; i++) {
    const where = `iter ${i} seed ${SEED ^ 0x7e57}`;
    const timers = fakeTimers();
    const d: { stallTimer?: unknown } = {};
    let stalls = 0;
    const ms = pick(rand, [0, 1, 5, 50, TERM_STALL_MS] as const);
    // The time at which the timer must fire, on the fake clock.
    let simNow = 0;
    let deadline: number | null = null;
    let expectedStalls = 0;
    const steps = 1 + Math.floor(rand() * 8);
    for (let s = 0; s < steps; s++) {
      const op = pick(rand, ["stall", "stall", "clear", "advance"] as const);
      if (op === "stall") {
        const before = d.stallTimer;
        termStall(d, () => {
          stalls++;
        }, ms, timers);
        if (deadline === null) {
          deadline = simNow + ms;
          expect(d.stallTimer, `${where} first arm sets the timer`).not.toBeUndefined();
          expect(d.stallTimer, `${where} first arm installs a handle`).not.toBe(before);
        } else {
          expect(d.stallTimer, `${where} re-arm keeps the armed timer`).toBe(before);
        }
      } else if (op === "clear") {
        clearTermStall(d, timers);
        if (deadline !== null) {
          deadline = null;
          expect(d.stallTimer, `${where} clear nulls the handle`).toBeNull();
        }
      } else {
        const by = pick(rand, [0, 1, 5, 50, TERM_STALL_MS] as const);
        simNow += by;
        const due = deadline !== null && deadline <= simNow;
        timers.advance(by);
        if (due) {
          expectedStalls++;
          deadline = null;
          expect(d.stallTimer, `${where} firing nulls the handle`).toBeNull();
        }
        expect(stalls, `${where} stall count is the model count`).toBe(expectedStalls);
      }
    }
    if (deadline !== null) {
      timers.advance(Math.max(0, deadline - simNow));
      expectedStalls++;
    }
    expect(stalls, `${where} final stall count`).toBe(expectedStalls);
    expect(d.stallTimer === undefined || d.stallTimer === null, `${where} no live handle at rest`).toBe(true);
    clearTermStall(d, timers);
    timers.advance(TERM_STALL_MS * 2);
    expect(stalls, `${where} nothing fires after rest`).toBe(expectedStalls);
  }
});

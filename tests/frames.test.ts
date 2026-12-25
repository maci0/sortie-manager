import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { FrameSplitter, splitFrames } from "../src/frames.ts";

// The collector, the probes and the gauntlet journal share splitFrames. Frames and rest
// are compared whole: `frames[0]` being defined misses a leaked terminator, a dropped last
// section, a tail counted as a frame, and a lone CR read as a line break.

test("splitFrames returns complete frames and keeps an unterminated tail as rest", () => {
  const { frames, rest } = splitFrames("@@a\n1\n2\n@@end\n@@b\n3\n");
  expect(frames).toHaveLength(1);
  expect(frames[0]).toEqual(new Map([["a", ["1", "2"]]]));
  expect(rest).toBe("@@b\n3\n");
  // An empty frame is a frame (an empty map).
  const empty = splitFrames("@@end\n");
  expect(empty.frames).toHaveLength(1);
  expect(defined(empty.frames[0]).size).toBe(0);
  expect(empty.rest).toBe("");
  // Without a terminator the whole buffer is rest.
  expect(splitFrames("@@a\n1\n")).toEqual({ frames: [], rest: "@@a\n1\n" });
  expect(splitFrames("")).toEqual({ frames: [], rest: "" });
});

test("splitFrames groups lines under their @@ section in order, without blank lines and lines before a section", () => {
  const { frames } = splitFrames("noise before\n@@uptime\n100 9000\n\n@@loadavg\n1 1 1 1/1 1\n@@end\n");
  expect(frames).toHaveLength(1);
  expect(defined(frames[0]).get("uptime")).toEqual(["100 9000"]);
  expect(defined(frames[0]).get("loadavg")).toEqual(["1 1 1 1/1 1"]);
  // A repeated section name replaces the earlier one.
  const dup = splitFrames("@@a\n1\n@@a\n2\n@@end\n");
  expect(defined(dup.frames[0]).get("a")).toEqual(["2"]);
  const spaced = splitFrames("@@ a \n1\n@@end\n");
  expect(defined(spaced.frames[0]).get("a")).toEqual(["1"]);
});

test("splitFrames turns CRLF into a line break and keeps a lone CR as content", () => {
  const crlf = splitFrames("@@a\r\n1\r\n@@end\r\n@@b\r\n2\r\n@@end\r\n");
  expect(crlf.frames).toHaveLength(2);
  expect(defined(crlf.frames[0]).get("a")).toEqual(["1"]);
  expect(defined(crlf.frames[1]).get("b")).toEqual(["2"]);
  expect(crlf.rest).toBe("");
  // A progress bar overwrites its line with a lone CR.
  const lone = splitFrames("@@a\n1\r2\n@@end\n");
  expect(defined(lone.frames[0]).get("a")).toEqual(["1\r2"]);
});

test("splitFrames ends a frame only at an @@end that starts a line", () => {
  // Remote content (a log line, a comm, a JSON payload) can contain `@@end`.
  // Section headers are read only at the start of a line too.
  const { frames, rest } = splitFrames("@@runlog\nplain\nprefix @@end\n suffix\n@@end\n");
  expect(frames).toHaveLength(1);
  expect(defined(frames[0]).get("runlog")).toEqual(["plain", "prefix @@end", " suffix"]);
  expect(rest).toBe("");
  const after = splitFrames("@@a\nx@@end\n@@end\n");
  expect(defined(after.frames[0]).get("a")).toEqual(["x@@end"]);
  const whole = "@@runlog\nprefix @@end\n suffix\n@@end\n@@part";
  const full = splitFrames(whole);
  for (let cut = 0; cut <= whole.length; cut++) {
    const head = splitFrames(whole.slice(0, cut));
    const joined = splitFrames(head.rest + whole.slice(cut));
    expect([...head.frames, ...joined.frames], `cut ${cut}`).toEqual(full.frames);
    expect(joined.rest, `cut ${cut} rest`).toBe(full.rest);
  }
});

test("splitFrames yields the same frames wherever the input is cut", () => {
  const whole = "@@info\nx\ny\n@@end\n@@uptime\n100 9000\n@@end\n@@part";
  const full = splitFrames(whole);
  expect(full.frames).toHaveLength(2);
  for (let cut = 0; cut <= whole.length; cut++) {
    const head = splitFrames(whole.slice(0, cut));
    const joined = splitFrames(head.rest + whole.slice(cut));
    expect([...head.frames, ...joined.frames], `cut ${cut}`).toEqual(full.frames);
    expect(joined.rest, `cut ${cut} rest`).toBe(full.rest);
  }
});

test("FrameSplitter matches splitFrames across arbitrary cuts, CRLF splits, and lone CRs", () => {
  const whole = "@@a\r\n1\r2\r\nprefix @@end\r\n@@end\r\n@@b\r\n3\n@@end\n@@tail";
  const full = splitFrames(whole);
  for (let cut = 0; cut <= whole.length; cut++) {
    const sp = new FrameSplitter();
    const got = [...sp.push(whole.slice(0, cut)), ...sp.push(whole.slice(cut))];
    expect(got, `cut ${cut}`).toEqual(full.frames);
    expect(sp.rest, `cut ${cut} rest`).toBe(full.rest);
  }
  const byteSp = new FrameSplitter();
  const byteFrames = [];
  for (const ch of whole) byteFrames.push(...byteSp.push(ch));
  expect(byteFrames).toEqual(full.frames);
  expect(byteSp.rest).toBe(full.rest);
  const capped = new FrameSplitter(8);
  expect(capped.push("a\rb".repeat(20))).toEqual([]);
  expect(capped.rest.length).toBe(8);
  expect(capped.push("\n@@end\n")).toHaveLength(1);
});

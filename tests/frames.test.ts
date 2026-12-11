import { expect, test } from "bun:test";
import { splitFrames } from "../src/frames.ts";

// Goal: pin splitFrames' framing contract directly, instead of the vacuous
// `expect(splitFrames("@@end\n").frames[0]).toBeDefined()` that used to sit in
// collector.test.ts's finally block. That assertion passes for any return
// shape (even a frame with the terminator leaked as a section), so a framing
// regression — dropping the last section, keeping a partial tail as a frame,
// treating a lone CR as a line break — shipped green everywhere it is used
// (collector, probes, gauntlet journal).
// Method: exact frame/rest equality for each framing rule in the doc comment.

test("splitFrames returns complete frames and keeps an unterminated tail as rest", () => {
  const { frames, rest } = splitFrames("@@a\n1\n2\n@@end\n@@b\n3\n");
  expect(frames).toHaveLength(1);
  expect(frames[0]).toEqual(new Map([["a", ["1", "2"]]]));
  expect(rest).toBe("@@b\n3\n");
  // An empty frame is still a frame (empty map), and nothing is left over.
  const empty = splitFrames("@@end\n");
  expect(empty.frames).toHaveLength(1);
  expect(empty.frames[0]!.size).toBe(0);
  expect(empty.rest).toBe("");
  // No terminator at all: no frames, the whole buffer is rest.
  expect(splitFrames("@@a\n1\n")).toEqual({ frames: [], rest: "@@a\n1\n" });
  expect(splitFrames("")).toEqual({ frames: [], rest: "" });
});

test("splitFrames groups lines under their @@ section, in order, dropping blanks and pre-section lines", () => {
  const { frames } = splitFrames("noise before\n@@uptime\n100 9000\n\n@@loadavg\n1 1 1 1/1 1\n@@end\n");
  expect(frames).toHaveLength(1);
  expect(frames[0]!.get("uptime")).toEqual(["100 9000"]);
  expect(frames[0]!.get("loadavg")).toEqual(["1 1 1 1/1 1"]);
  // A repeated section name replaces the earlier one (Map.set), it does not append.
  const dup = splitFrames("@@a\n1\n@@a\n2\n@@end\n");
  expect(dup.frames[0]!.get("a")).toEqual(["2"]);
  // Section names are trimmed.
  const spaced = splitFrames("@@ a \n1\n@@end\n");
  expect(spaced.frames[0]!.get("a")).toEqual(["1"]);
});

test("splitFrames normalizes CRLF pairs only: a lone CR stays content, not a line break", () => {
  const crlf = splitFrames("@@a\r\n1\r\n@@end\r\n@@b\r\n2\r\n@@end\r\n");
  expect(crlf.frames).toHaveLength(2);
  expect(crlf.frames[0]!.get("a")).toEqual(["1"]);
  expect(crlf.frames[1]!.get("b")).toEqual(["2"]);
  expect(crlf.rest).toBe("");
  // Lone CR (progress overwrite) must not split the line or end the section.
  const lone = splitFrames("@@a\n1\r2\n@@end\n");
  expect(lone.frames[0]!.get("a")).toEqual(["1\r2"]);
});

test("splitFrames only ends a frame at a line-start @@end, never mid-line content", () => {
  // Remote content (a run-log line, a comm, a JSON payload) may contain the literal
  // @@end mid-line: only a terminator at a line start ends the frame, as section
  // headers only start at a line start. Mid-line @@end\n stays content.
  const { frames, rest } = splitFrames("@@runlog\nplain\nprefix @@end\n suffix\n@@end\n");
  expect(frames).toHaveLength(1);
  expect(frames[0]!.get("runlog")).toEqual(["plain", "prefix @@end", " suffix"]);
  expect(rest).toBe("");
  const after = splitFrames("@@a\nx@@end\n@@end\n");
  expect(after.frames[0]!.get("a")).toEqual(["x@@end"]);
  const whole = "@@runlog\nprefix @@end\n suffix\n@@end\n@@part";
  const full = splitFrames(whole);
  for (let cut = 0; cut <= whole.length; cut++) {
    const head = splitFrames(whole.slice(0, cut));
    const joined = splitFrames(head.rest + whole.slice(cut));
    expect([...head.frames, ...joined.frames], `cut ${cut}`).toEqual(full.frames);
    expect(joined.rest, `cut ${cut} rest`).toBe(full.rest);
  }
});

test("splitFrames is chunk-safe: splitting at every byte boundary yields the same frames", () => {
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

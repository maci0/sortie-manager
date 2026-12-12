import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { splitFrames } from "../src/frames.ts";

// Check exact frame/rest equality for every documented splitFrames rule used by collector,
// probes and gauntlet journal. The old collector.test.ts finally assertion
// `expect(splitFrames("@@end\n").frames[0]).toBeDefined()` missed leaked terminators,
// dropped final sections, partial tails counted as frames and lone CRs treated as line
// breaks.

test("splitFrames returns complete frames and keeps an unterminated tail as rest", () => {
  const { frames, rest } = splitFrames("@@a\n1\n2\n@@end\n@@b\n3\n");
  expect(frames).toHaveLength(1);
  expect(frames[0]).toEqual(new Map([["a", ["1", "2"]]]));
  expect(rest).toBe("@@b\n3\n");
  // An empty frame is still a frame (empty map), and nothing is left over.
  const empty = splitFrames("@@end\n");
  expect(empty.frames).toHaveLength(1);
  expect(defined(empty.frames[0]).size).toBe(0);
  expect(empty.rest).toBe("");
  // No terminator at all: no frames, the whole buffer is rest.
  expect(splitFrames("@@a\n1\n")).toEqual({ frames: [], rest: "@@a\n1\n" });
  expect(splitFrames("")).toEqual({ frames: [], rest: "" });
});

test("splitFrames groups lines under their @@ section, in order, dropping blanks and pre-section lines", () => {
  const { frames } = splitFrames("noise before\n@@uptime\n100 9000\n\n@@loadavg\n1 1 1 1/1 1\n@@end\n");
  expect(frames).toHaveLength(1);
  expect(defined(frames[0]).get("uptime")).toEqual(["100 9000"]);
  expect(defined(frames[0]).get("loadavg")).toEqual(["1 1 1 1/1 1"]);
  // A repeated section name replaces the earlier one (Map.set), it does not append.
  const dup = splitFrames("@@a\n1\n@@a\n2\n@@end\n");
  expect(defined(dup.frames[0]).get("a")).toEqual(["2"]);
  // Section names are trimmed.
  const spaced = splitFrames("@@ a \n1\n@@end\n");
  expect(defined(spaced.frames[0]).get("a")).toEqual(["1"]);
});

test("splitFrames normalizes CRLF pairs only: a lone CR stays content, not a line break", () => {
  const crlf = splitFrames("@@a\r\n1\r\n@@end\r\n@@b\r\n2\r\n@@end\r\n");
  expect(crlf.frames).toHaveLength(2);
  expect(defined(crlf.frames[0]).get("a")).toEqual(["1"]);
  expect(defined(crlf.frames[1]).get("b")).toEqual(["2"]);
  expect(crlf.rest).toBe("");
  // Lone CR (progress overwrite) must not split the line or end the section.
  const lone = splitFrames("@@a\n1\r2\n@@end\n");
  expect(defined(lone.frames[0]).get("a")).toEqual(["1\r2"]);
});

test("splitFrames only ends a frame at a line-start @@end, never mid-line content", () => {
  // Remote content (a run-log line, a comm, a JSON payload) may contain the literal
  // @@end mid-line: only a terminator at a line start ends the frame, as section
  // headers only start at a line start. Mid-line @@end\n stays content.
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

/**
 * `@@name` sections terminated by `@@end`: the framing every remote probe script
 * prints and every parser here reads (telemetry collector, profile probes,
 * gauntlet journal). One splitter, so a framing change lands everywhere at once.
 */

export type Sections = Map<string, string[]>;

/** Splits collector output into complete frames and the unconsumed tail. */
export function splitFrames(buf: string): { frames: Sections[]; rest: string } {
  // Normalize CRLF pairs only: a lone CR is content (progress overwrites), not a line break.
  if (buf.includes("\r")) buf = buf.replaceAll("\r\n", "\n");
  const frames: Sections[] = [];
  let start = 0;
  for (;;) {
    // The terminator counts only at a line start (buffer start or after "\n"), like a
    // section header: remote content containing a mid-line "@@end" is data, not framing.
    let end = -1;
    for (let from = start; ;) {
      const at = buf.indexOf("@@end\n", from);
      if (at < 0) break;
      if (at === start || buf[at - 1] === "\n") { end = at; break; }
      from = at + 1;
    }
    if (end < 0) break;
    const sections: Sections = new Map();
    let cur: string[] | undefined;
    // Walk lines in place: slicing the frame and splitting again copies every sample.
    let pos = start;
    while (pos < end) {
      const nl = buf.indexOf("\n", pos);
      const lineEnd = nl < 0 || nl > end ? end : nl;
      const line = buf.slice(pos, lineEnd);
      if (line.startsWith("@@")) {
        cur = [];
        sections.set(line.slice(2).trim(), cur);
      } else if (cur && line !== "") {
        cur.push(line);
      }
      pos = lineEnd + 1;
    }
    frames.push(sections);
    start = end + "@@end\n".length;
  }
  return { frames, rest: buf.slice(start) };
}

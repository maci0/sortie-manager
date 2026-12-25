/**
 * Telemetry collectors, profile probes and gauntlet journals share one splitter for remote
 * `@@name` sections terminated by `@@end`.
 */

export type Sections = Map<string, string[]>;

function extractFrames(buf: string, scanFrom = 0): { frames: Sections[]; rest: string } {
  const frames: Sections[] = [];
  let start = 0;
  let from = scanFrom;
  for (;;) {
    // The terminator counts only at a line start (buffer start or after "\n"), like a
    // section header: remote content containing a mid-line "@@end" is data, not framing.
    let end = -1;
    for (; ;) {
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
    from = start;
  }
  return { frames, rest: buf.slice(start) };
}

/** Splits collector output into complete frames and the unconsumed tail. */
export function splitFrames(buf: string): { frames: Sections[]; rest: string } {
  // Normalize CRLF pairs only: a lone CR is content (progress overwrites), not a line break.
  if (buf.includes("\r") && buf.includes("\r\n")) buf = buf.replaceAll("\r\n", "\n");
  return extractFrames(buf);
}

const END_MARKER_LEN = "@@end\n".length;

/** Incremental frame splitter that normalizes each chunk once and scans only near the new boundary. */
export class FrameSplitter {
  private buf = "";
  private readonly maxRest: number;
  private readonly trim: (s: string, max: number) => string;

  constructor(maxRest: number = Number.POSITIVE_INFINITY, trim: (s: string, max: number) => string = (s, max) => s.slice(-max)) {
    this.maxRest = maxRest;
    this.trim = trim;
  }

  push(chunk: string): Sections[] {
    if (!chunk) return [];
    const norm = chunk.includes("\r") && chunk.includes("\r\n") ? chunk.replaceAll("\r\n", "\n") : chunk;
    let joined: string;
    let boundary: number;
    if (this.buf.endsWith("\r") && norm.startsWith("\n")) {
      boundary = this.buf.length - 1;
      joined = this.buf.slice(0, -1) + norm;
    } else {
      boundary = this.buf.length;
      joined = this.buf + norm;
    }
    const { frames, rest } = extractFrames(joined, Math.max(0, boundary - END_MARKER_LEN));
    this.buf = rest.length > this.maxRest ? this.trim(rest, this.maxRest) : rest;
    return frames;
  }

  get rest(): string {
    return this.buf;
  }
}

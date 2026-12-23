import { errFields, logLine } from "./log.ts";
import { ridField } from "./requestctx.ts";
import { SESSION_ID } from "./session.ts";
import { redact } from "./redact.ts";
import { hasLoneSurrogate, lastLines, tailChars, truncateUtf8, utf8ByteLengthCapped } from "./text.ts";

const DOWNLOAD_MAX_BYTES = 4 * 1024 * 1024;
const PREVIEW_MAX_BYTES = 32 * 1024;
/** How much of a rejected answer's last line is redacted for the log: a torn one is megabytes on one line. */
const LOG_SCAN_CHARS = 4096;
type Entry = { path: string; size: number };
type ArtifactResult =
  | { entries: Entry[]; truncated: boolean }
  | { text: string; truncated: boolean }
  | { bytes: Uint8Array<ArrayBuffer> }
  | { error: string; status: number };
type Probe = (script: string, input: string) => Promise<{ out: string; code: number }>;

function validPath(path: unknown): path is string {
  // A lone surrogate (a `\udcXX` JSON escape for a non-UTF-8 filename byte) is not U+FFFD, so
  // the regex alone would pass it to the wire, where `encodeURIComponent` throws and
  // `URLSearchParams` silently mangles it to U+FFFD: reject unpaired halves explicitly.
  // A literal U+FFFD stays admissible: it is a genuine filename character (bytes EF BF BD,
  // which the python reader lists and `os.fsdecode` round-trips), distinct from the
  // surrogateescape halves rejected above, and dropping it would silently hide a legal file.
  // eslint-disable-next-line no-control-regex -- match control bytes explicitly at the input boundary
  return typeof path === "string" && utf8ByteLengthCapped(path, 512) <= 512 && !hasLoneSurrogate(path) && !/[\u0000-\u001f\u007f]/.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== "..");
}

/**
 * Last `max` characters of `line` for the log, redacted before the cut: a cut between a credential's name
 * and its value leaves the value unrecognized. A longer line is scanned from LOG_SCAN_CHARS before its end,
 * without the word the scan starts in, whose name may lie before it.
 */
function redactedTail(line: string, max: number): string {
  const scan = line.length > LOG_SCAN_CHARS ? tailChars(line, LOG_SCAN_CHARS).replace(/^\S+/, "") : line;
  return tailChars(redact(scan), max);
}

const reader = `
import base64, json, os, stat, sys, unicodedata
from contextlib import ExitStack

def emit(**fields):
    print(json.dumps(fields, ensure_ascii=True))

def valid(path):
    # fsencode, not encode("utf-8"): a non-UTF-8 filename byte arrives as a
    # surrogateescape character, which strict UTF-8 encoding refuses (dropping
    # the entry or raising uncaught on the request path) while fsencode maps
    # it back to its original byte, the length the filesystem enforces.
    return len(os.fsencode(path)) <= 512 and all(
        len(part) and part not in (".", "..") for part in path.split("/")
    ) and all(ord(c) >= 32 and ord(c) != 127 for c in path)

def spellings(name):
    # The name as given first (APFS and byte-exact matches open it directly),
    # then its NFC and NFD forms: a byte-exact filesystem holds one spelling,
    # and the browser may send the other (a typed or NFC-folded path for an
    # NFD on-disk name). Duplicates collapse, order kept.
    seen = []
    for cand in (name, unicodedata.normalize("NFC", name), unicodedata.normalize("NFD", name)):
        if cand not in seen:
            seen.append(cand)
    return seen

def opened_under(fd, name, flags):
    # Open name under parent fd, trying each normalization spelling: the
    # first that opens wins, and only a name missing under every spelling
    # raises. Spellings are per component, so a mixed NFC dir / NFD file (or
    # the reverse) resolves; a spelling that opens but is the wrong kind is
    # still the named entry (kind checks downstream decide), never a fallback.
    last = None
    for cand in spellings(name):
        try:
            return os.open(cand, flags, dir_fd=fd)
        except FileNotFoundError as err:
            last = err
    raise last

directory = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
fileflags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
entries = []
visited = 0
truncated = False

def scan(fd, prefix, depth):
    global visited, truncated
    with os.scandir(fd) as it:
        for item in it:
            visited += 1
            if len(entries) >= 250 or visited > 20000:
                truncated = True
                return
            path = prefix + item.name
            try:
                if not valid(path):
                    continue
                info = item.stat(follow_symlinks=False)
                if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                    entries.append(dict(path=path, size=info.st_size))
                if stat.S_ISDIR(info.st_mode):
                    if depth == 16:
                        truncated = True
                        continue
                    sub = os.open(item.name, directory, dir_fd=fd)
                    try:
                        scan(sub, path + "/", depth + 1)
                    finally:
                        os.close(sub)
            except (OSError, UnicodeError):
                continue

def run():
    mode, path = json.loads(sys.stdin.readline(4096))
    with ExitStack() as stack:
        def opened(name, flags, parent=None):
            fd = os.open(name, flags, dir_fd=parent)
            stack.callback(os.close, fd)
            return fd
        fd = opened(os.path.expanduser("~"), os.O_RDONLY | os.O_DIRECTORY)
        for part in (".sortie", sys.argv[1]):
            fd = opened(part, directory, fd)
        try:
            fd = opened("artifacts", directory, fd)
        except FileNotFoundError:
            if mode != "list":
                raise
            emit(entries=[], truncated=False)
            return
        if mode == "list":
            scan(fd, "", 1)
            emit(entries=sorted(entries, key=lambda row: row["path"]), truncated=truncated)
            return
        if not valid(path) or len(path.split("/")) > 16:
            emit(error="missing")
            return
        parts = path.split("/")
        for part in parts[:-1]:
            fd = opened_under(fd, part, directory)
            stack.callback(os.close, fd)
        fd = opened_under(fd, parts[-1], fileflags)
        stack.callback(os.close, fd)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            emit(error="missing")
            return
        limit = ${PREVIEW_MAX_BYTES} if mode == "preview" else ${DOWNLOAD_MAX_BYTES}
        if mode == "download" and info.st_size > limit:
            emit(error="large")
            return
        with os.fdopen(fd, "rb", closefd=False) as stream:
            data = stream.read(limit + 1)
        if mode == "download" and len(data) > limit:
            emit(error="large")
            return
        emit(data=base64.b64encode(data[:limit]).decode("ascii"), truncated=len(data) > limit)

try:
    run()
except OSError:
    emit(error="missing")
`;

/** `ts` stamps failure log lines with the server's injected wall clock (ALS-bound per-request clock still wins inside a request via logLine); default is the real clock. */
export async function readArtifacts(id: string, query: URLSearchParams, probe: Probe, ts: () => number = () => Date.now()): Promise<ArtifactResult> {
  const mode = query.get("mode") ?? "list";
  const path = query.get("path");
  if (!SESSION_ID.test(id) || !(mode === "list" ? path === null : (mode === "preview" || mode === "download") && validPath(path))) {
    return { error: "Invalid artifact selection", status: 400 };
  }
  // Some images ship only `python` (no `python3` name); probe both names
  // rather than failing the whole browse with 127. The `-I` flag needs
  // Python 3.4+; an older `python` without it fails closed (502).
  const script = `py=python3; command -v python3 >/dev/null 2>&1 || py=python; "$py" -I -c '${reader.replaceAll("'", "'\\''")}' ${id}`;
  const { out, code } = await probe(script, `${JSON.stringify([mode, path])}\n`);
  if (code !== 0) {
    // `probe` is sshProbe here (stdout only); the nonzero exit alone named no cause, so
    // a missing python3/python or a wedged ssh read identically as "check SSH".
    logLine("warn", "artifact probe failed", { ...ridField(), id, mode, exitCode: code, ...errFields(new Error(`artifact probe exited ${code}`)) }, undefined, ts);
    return { error: "Could not read session artifacts. Check SSH and remote Python 3.", status: 502 };
  }
  try {
    const payload = JSON.parse(out);
    if (payload.error === "missing") return { error: "Artifact unavailable", status: 404 };
    if (payload.error === "large") return { error: "Artifact exceeds 4 MiB. Use sortie artifacts pull for larger files.", status: 413 };
    if (mode === "list") {
      if (!Array.isArray(payload.entries)) throw new Error("artifact list reply has no entries array");
      const entries: Entry[] = [];
      for (const raw of payload.entries.slice(0, 250)) {
        if (typeof raw !== "object" || raw === null) continue;
        const candidate: Record<string, unknown> = raw; // typeof-narrowed above; the annotation only adds the index signature
        const entryPath = candidate.path;
        const size = candidate.size;
        if (typeof entryPath === "string" && validPath(entryPath) && typeof size === "number" && Number.isSafeInteger(size) && size >= 0) entries.push({ path: entryPath, size });
      }
      return { entries, truncated: payload.truncated === true };
    }
    const limit = mode === "preview" ? PREVIEW_MAX_BYTES : DOWNLOAD_MAX_BYTES;
    if (typeof payload.data !== "string" || payload.data.length > 4 * Math.ceil(limit / 3)) throw new Error(`artifact ${mode} reply data is missing or oversize`);
    const bytes = Uint8Array.fromBase64(payload.data, { lastChunkHandling: "strict" });
    if (bytes.length > limit) throw new Error(`artifact ${mode} reply exceeds the ${limit}-byte limit`);
    if (mode === "download") {
      if (payload.truncated !== false) throw new Error("artifact download reply is truncated");
      return { bytes };
    }
    let text = "";
    try {
      const decoder = new TextDecoder("utf-8", { fatal: true });
      // Back off to the last newline so a truncated preview never shows half a line.
      // A chunk with no newline at all (one long line past the cap) has nothing to back
      // off to: `lastIndexOf` is -1 there and `end` 0 previewed the file as empty, so
      // show the whole chunk instead, trimming only a trailing sequence the cap split.
      let end = payload.truncated === true ? bytes.lastIndexOf(10) + 1 : bytes.length;
      if (payload.truncated === true && end === 0) end = bytes.length;
      let decoded: string | null = null;
      try {
        decoded = decoder.decode(bytes.subarray(0, end));
      } catch (e) {
        // Only the cap-split tail may be trimmed (up to 3 bytes of a 4-byte sequence);
        // a decode fault deeper in the chunk is not UTF-8 text and still refuses below.
        if (payload.truncated !== true || end <= 0) throw e;
        for (let trim = 1; trim <= 3 && decoded === null; trim++) {
          try { decoded = decoder.decode(bytes.subarray(0, end - trim)); } catch { if (trim === 3) throw e; }
        }
      }
      if (decoded === null) throw new Error("artifact preview is not UTF-8 text");
      text = decoded;
      if (text.includes("\0")) throw new Error("artifact preview contains NUL");
    } catch {
      return { error: "Preview requires a UTF-8 text file", status: 415 };
    }
    // eslint-disable-next-line no-control-regex -- match control bytes explicitly at the input boundary
    const clean = redact(Bun.stripANSI(text).replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f]/g, ""));
    const preview = truncateUtf8(clean, PREVIEW_MAX_BYTES);
    return { text: preview, truncated: payload.truncated === true || preview !== clean };
  } catch (e) {
    // The 502 stands, but which shape broke (unparseable stdout, bad entries, bad
    // base64, oversize data) must reach the operator log, not only "invalid".
    logLine("warn", "artifact response invalid", { ...ridField(), id, mode, exitCode: code, stdoutTail: redactedTail(lastLines(out, 1), 500) || null, ...errFields(e) }, undefined, ts);
    return { error: "Invalid artifact response", status: 502 };
  }
}

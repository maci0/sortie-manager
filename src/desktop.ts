/**
 * Desktop: a machine's VNC server (RFB) carried over `sortie ssh` stdio. Grok VMs run TigerVNC on
 * loopback with no password (`-localhost -SecurityTypes None`), so the SSH session is the only way in.
 */
import { dirname } from "node:path";
import { IS_EMBEDDED } from "./embedded.ts";

/** The noVNC package directory; `/novnc/` serves its modules from here (empty in AOT standalone builds, where modules are embedded). */
export const NOVNC_ROOT: string = IS_EMBEDDED ? "" : dirname(dirname(Bun.resolveSync("@novnc/novnc", import.meta.dir)));
/** The only paths `/novnc/` serves: noVNC's own modules and the pako it vendors. */
export const NOVNC_MODULE: RegExp = /^\/novnc\/((?:core|vendor)(?:\/[\w-]+)+\.js)$/;

/**
 * RFB client-to-server messages a view-only desktop may send. Every other type is input and is
 * dropped server-side, so a modified client cannot inject keys, pointer, clipboard, or desktop
 * control into a thumbnail. Message lengths follow the RFB spec: types 0, 2, 3 and 150 are
 * fixed or count-prefixed display requests; 4 (KeyEvent), 5 (PointerEvent), 6 (ClientCutText),
 * 250 (XVP) and 255 (QEMUExtendedKeyEvent) are input or control; 248 (ClientFence) is a barrier
 * with a payload rather than input to the desktop session, and 251 (SetDesktopSize) is allowed
 * only as a display resize request, never as pointer input.
 */
const VIEW_ONLY_FIXED: Readonly<Record<number, number>> = {
  0: 20, // SetPixelFormat
  3: 10, // FramebufferUpdateRequest
  4: 8, // KeyEvent
  250: 4, // XVP operation
  150: 10, // EnableContinuousUpdates
  255: 12, // QEMUExtendedKeyEvent
};

/**
 * Length in bytes of the client message starting at `type` in `buf`, or 0 when more bytes are needed.
 * 251 (SetExtendedDesktopSize) is variable: 8-byte head (type, pad, width, height, number-of-screens at byte 6, pad), then 16 bytes per screen.
 * Framing it as a fixed 24 would desync filter and VNC server by 16*(n-1) bytes, letting payload bytes of a later
 * allowed message land on a KeyEvent boundary at the server. Unknown types return 0 (held, never forwarded).
 */
export function viewOnlyMessageLen(buf: Uint8Array, type: number): number {
  if (type === 251) {
    if (buf.length < 8) return 0;
    const len = 8 + (buf[6] ?? 0) * 16;
    return buf.length >= len ? len : 0;
  }
  if (type === 2) {
    if (buf.length < 4) return 0;
    const n = ((buf[2] ?? 0) << 8) | (buf[3] ?? 0);
    const len = 4 + n * 4;
    return buf.length >= len ? len : 0;
  }
  if (type === 6) {
    // ClientCutText: 3 padding + uint32 length (signed for extended clipboard) + payload.
    if (buf.length < 8) return 0;
    const len = ((buf[4] ?? 0) << 24) | ((buf[5] ?? 0) << 16) | ((buf[6] ?? 0) << 8) | (buf[7] ?? 0);
    const payload = len < 0 ? -len : len;
    const total = 8 + payload;
    return buf.length >= total ? total : 0;
  }
  if (type === 248) {
    // ClientFence: type, 3 pad, uint32 flags, uint8 payload length (index 8), payload.
    if (buf.length < 9) return 0;
    const len = 9 + (buf[8] ?? 0);
    return buf.length >= len ? len : 0;
  }
  if (type === 5) {
    // Extended pointer events set the marker bit (0x80) in the button mask and carry one extra byte.
    // Decide only once the longer form fits: on a 6-byte prefix with the marker set, returning 6
    // frames the first byte of the 7th as a new type, so key/display bytes desync to the server.
    if (buf.length < 2) return 0;
    const len = (buf[1] ?? 0) & 0x80 ? 7 : 6;
    return buf.length >= len ? len : 0;
  }
  const fixed = VIEW_ONLY_FIXED[type];
  if (fixed === undefined) return 0;
  return buf.length >= fixed ? fixed : 0;
}

/**
 * Largest RFB client message the filter frames whole. SetExtendedDesktopSize carries
 * 16 bytes per screen (at most 255 screens in its one-byte count), ClientCutText is the
 * only unbounded one, so its payload is capped here: a larger clipboard message is held
 * whole and never forwarded piecemeal, and the cap is what bounds the hold.
 */
const VIEW_ONLY_MAX_MESSAGE_BYTES = 8 + 255 * 16 + 8;

/** Held bytes once the handshake is over. Any other carry is the start of the stream. */
class MessageCarry extends Uint8Array {}

/**
 * The client's RFB handshake at the start of `buf`: `ready` bytes may be forwarded, `total` complete it.
 * ProtocolVersion (12 bytes), the chosen security type (absent in 3.3, where the server picks), ClientInit.
 * Other versions, and security types other than None (`login`), add bytes of their own and are held.
 */
function handshake(buf: Uint8Array): { ready: number; total: number; login: boolean } {
  const version = /^RFB 003\.00([378])\n$/.exec(String.fromCharCode(...buf.subarray(0, 12)));
  const total = version?.[1] === "3" ? 13 : 14;
  if (!version) return { ready: 0, total, login: false };
  if (total === 14 && buf.length > 12 && buf[12] !== 1) return { ready: 12, total, login: true };
  return { ready: Math.min(buf.length, total), total, login: false };
}

/**
 * Drops input messages (keys, pointer, clipboard, XVP, QEMUExtendedKeyEvent) from RFB
 * client-to-server bytes for a view-only desktop. The opening handshake, display and fence messages
 * pass through. A chunk that ends mid-message holds its tail in `carry` for the next chunk; an unknown
 * type holds the whole remainder (it cannot be framed). Start with an empty `carry` and pass each
 * returned one back: it also records that the handshake is over. Returns the bytes to forward, and
 * `login` when the client chose a security type other than None: the stream then never gets further.
 */
export function viewOnlyFilter(chunk: Uint8Array, carry: Uint8Array): { fwd: Uint8Array; carry: Uint8Array; login?: boolean } {
  const buf = new Uint8Array(carry.length + chunk.length);
  buf.set(carry, 0);
  buf.set(chunk, carry.length);
  if (!buf.length) return { fwd: buf, carry };
  let off = 0;
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (!(carry instanceof MessageCarry) && buf[0] === 0x52) { // "R" of "RFB ": no message type
    const opening = handshake(buf);
    const sent = handshake(carry).ready;
    if (opening.ready < opening.total) {
      return { fwd: buf.slice(sent, opening.ready), carry: buf.slice(0, VIEW_ONLY_MAX_MESSAGE_BYTES), login: opening.login };
    }
    chunks.push(buf.subarray(sent, opening.total));
    total = opening.total - sent;
    off = opening.total;
  }
  while (off < buf.length) {
    const type = buf[off] ?? 0;
    const len = viewOnlyMessageLen(buf.subarray(off), type);
    // Incomplete, unknown, or over the cap: hold the remainder. A peer that only ever
    // sends an unknown type or an oversized clipboard message would otherwise grow
    // `carry` (and this buffer, copied per chunk) without bound for the socket's life,
    // so the hold is trimmed to the cap below: bytes past it can never complete a
    // message this filter forwards, and keeping them only repeats the copying.
    if (!len || len > VIEW_ONLY_MAX_MESSAGE_BYTES) break;
    const allowed = type === 0 || type === 2 || type === 3 || type === 248 || type === 150 || type === 251;
    if (allowed) {
      chunks.push(buf.subarray(off, off + len)); // view, not a per-byte copy: chunks are copied once, sized by total
      total += len;
    }
    off += len;
  }
  const fwd = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    fwd.set(c, at);
    at += c.length;
  }
  // Copy the held tail: a subarray would pin the whole chunk's buffer (one WS
  // message, up to Bun's 16 MB payload cap) behind at most
  // VIEW_ONLY_MAX_MESSAGE_BYTES of carry for the socket's life.
  const heldEnd = Math.min(buf.length, off + VIEW_ONLY_MAX_MESSAGE_BYTES);
  const carryOut = new MessageCarry(heldEnd - off);
  carryOut.set(buf.subarray(off, heldEnd));
  return { fwd, carry: carryOut };
}

/** TigerVNC's port for display :1, used when neither a command line nor the kernel names another. */
const DEFAULT_RFB_PORT = 5901;

/**
 * Remote command joining stdio to the VNC port. The port is the running server's own
 * `-rfbport`, else the lowest from 5900 to 5999 (hex 170C to 176F in `/proc/net/tcp`) that listens
 * on 127.0.0.1 or every address, as `sortie screenshot` picks it. Both are discovered in the outer
 * (login) shell, which runs everywhere; one `grep -l`
 * picks the candidate cmdlines, since a `tr` fork per process cost ~2 s on 1,450. Words come
 * from `$(…)`, which every shell splits: zsh leaves a bare `$a` whole. Only the
 * connector is branch-local, chosen by capability probe: bash's /dev/tcp where bash is
 * present (these machines carry no nc or socat), else a python socket pump — a musl
 * image may ship python without bash (and only as `python`, no `python3` name), where
 * naming either unconditionally 127s the whole desktop. With neither, the python leg's
 * exec failure closes the stream, never a hang. The bash connector ends within a second of
 * either side closing; it polls because `wait -n` needs bash 4.3.
 */
export const DESKTOP_SCRIPT: string = `port=; for f in $(grep -l -e -rfbport /proc/[0-9]*/cmdline 2>/dev/null); do a=$(tr "\\000" " " 2>/dev/null < $f); case "$a" in *vnc*-rfbport*) prev=; for w in $(printf "%s" "$a"); do [ "$prev" = -rfbport ] && [ "$w" -gt 0 ] 2>/dev/null && port=$w; prev=$w; done;; esac; done; [ -n "$port" ] || { p=$(cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | LC_ALL=C awk '$4=="0A" {split($2,a,":"); if ((a[1]=="0100007F" || a[1]~/^0+$/) && a[2]~/^17[0-6][0-9A-F]$/ && a[2]>="170C" && (p=="" || a[2]<p)) p=a[2]} END {print p}' 2>/dev/null); port=${DEFAULT_RFB_PORT}; [ -z "$p" ] || port=$((0x$p)); }; if command -v bash >/dev/null 2>&1; then bash -c 'exec 3<>/dev/tcp/127.0.0.1/$1 || { echo "no VNC server on port $1" >&2; exit 1; }; exec 4<&0; cat <&3 & r=$!; cat <&4 >&3 & w=$!; while kill -0 $r && kill -0 $w; do sleep 1; done 2>/dev/null; kill $r $w 2>/dev/null; exit 0' _ "$port"; else py=$(command -v python3 || command -v python || true); if [ -z "$py" ]; then echo "desktop: bash or python3/python required" >&2; exit 127; fi; exec $py -c 'import socket,sys,threading,os\ns=socket.create_connection(("127.0.0.1",int(sys.argv[1])))\ndef pump():\n while True:\n  try: d=os.read(0,65536)\n  except OSError: break\n  if not d: break\n  try: s.sendall(d)\n  except OSError: break\n try: s.shutdown(socket.SHUT_WR)\n except OSError: pass\nthreading.Thread(target=pump,daemon=True).start()\nwhile True:\n try: d=s.recv(65536)\n except OSError: break\n if not d: break\n try:\n  while d: d=d[os.write(1,d):]\n except OSError: break' "$port"; fi`;

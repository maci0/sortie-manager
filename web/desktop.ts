/** A machine's desktop: noVNC speaking RFB to `/ws/desktop`, which the server pipes to the machine's VNC server. */
import type { RFB } from "./novnc.d.ts";
import { COLORS } from "./viz/model.ts";

/** JPEG quality 0 to 9 and zlib level 0 to 9 (noVNC's scales): a thumbnail trades sharpness for bytes. */
const THUMB_QUALITY = 1;
const THUMB_COMPRESSION = 9;
/** Served by the server from the noVNC package. A variable keeps it out of the page bundle, where noVNC's top-level await fails. */
const NOVNC_URL = "/novnc/core/rfb.js";

/**
 * Draws machine `id`'s desktop into `target`, scaled to fit. `thumbnail` is view-only and low quality.
 * Returns the function that ends the connection.
 */
export function showDesktop(target: HTMLElement, id: string, thumbnail: boolean): () => void {
  const note = document.createElement("p");
  note.className = "desktop-note";
  note.textContent = "connecting";
  const screen = document.createElement("div");
  screen.className = "desktop-screen";
  let open = true;
  let rfb: RFB | null = null;
  const ended = (text: string) => {
    open = false;
    note.hidden = false;
    note.textContent = text;
  };
  const tool = (label: string, title: string, run: (client: RFB) => void) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.title = title;
    b.addEventListener("click", () => rfb && run(rfb));
    return b;
  };
  const reconnect = document.createElement("button");
  reconnect.type = "button";
  reconnect.textContent = "Reconnect";
  reconnect.title = "Connect again after the desktop stream ended";
  reconnect.addEventListener("click", () => !open && connect());
  const refused = document.createElement("span");
  refused.className = "hint";
  refused.setAttribute("role", "status");
  const bar = document.createElement("div");
  bar.className = "desktop-bar";
  bar.append(
    tool("Fullscreen", "Fill the screen with this desktop; Escape leaves", () => {
      target.requestFullscreen().catch(() => (refused.textContent = "the browser refused fullscreen"));
    }),
    tool("Ctrl+Alt+Del", "Send Ctrl+Alt+Del to the machine", (c) => c.sendCtrlAltDel()),
    tool("Send clipboard", "Copy this computer's clipboard text to the machine's clipboard", (c) => {
      navigator.clipboard.readText().then(
        (text) => c.clipboardPasteFrom(text),
        () => (refused.textContent = "the browser refused to read the clipboard"),
      );
    }),
    tool("Screenshot", "Save the desktop as a PNG", (c) =>
      c.toBlob((blob) => {
        if (!blob) return;
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `desktop-${id}.png`;
        a.click();
        URL.revokeObjectURL(a.href);
      }, "image/png"),
    ),
    refused,
  );
  bar.prepend(reconnect);
  target.replaceChildren(...(thumbnail ? [] : [bar]), screen, note);
  /** Bumped per connect and on teardown: a slow module load from a superseded connect must not open a second client. */
  let gen = 0;
  const connect = () => {
    const mine = ++gen;
    open = true;
    note.hidden = false;
    note.textContent = "connecting";
    screen.replaceChildren();
    rfb?.disconnect();
    rfb = null;
    (import(NOVNC_URL) as Promise<{ default: typeof RFB }>).then(
    ({ default: Client }) => {
      if (!open || mine !== gen) return;
      rfb = new Client(screen, `${location.origin.replace(/^http/, "ws")}/ws/desktop?id=${encodeURIComponent(id)}`, { shared: true });
      rfb.scaleViewport = true;
      rfb.background = COLORS.night;
      rfb.viewOnly = thumbnail;
      if (thumbnail) {
        rfb.qualityLevel = THUMB_QUALITY;
        rfb.compressionLevel = THUMB_COMPRESSION;
      }
      rfb.addEventListener("connect", () => {
        note.hidden = true;
        if (!thumbnail) rfb?.focus();
      });
      rfb.addEventListener("disconnect", () => ended("no desktop: the machine's VNC server did not answer, or the connection ended"));
    },
    () => {
      if (mine === gen) ended("the VNC client did not load");
    },
    );
  };
  connect();
  return () => {
    gen++;
    if (open) rfb?.disconnect();
    rfb = null;
    open = false;
  };
}

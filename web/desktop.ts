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
  target.replaceChildren(screen, note);
  let open = true;
  let rfb: RFB | null = null;
  const ended = (text: string) => {
    open = false;
    note.hidden = false;
    note.textContent = text;
  };
  (import(NOVNC_URL) as Promise<{ default: typeof RFB }>).then(
    ({ default: Client }) => {
      if (!open) return;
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
    () => ended("the VNC client did not load"),
  );
  return () => {
    if (open) rfb?.disconnect();
    open = false;
  };
}

/** A machine's desktop: noVNC speaking RFB to `/ws/desktop`, which the server pipes to the machine's VNC server. */
import { adoptStyles, dropPeriod } from "./dom.ts";
import styles from "./desktop.css" with { type: "text" };
import type { RFB } from "./novnc.d.ts";
import { COLORS } from "./viz/model.ts";
import { REAL_BROWSER_TIMERS, type BrowserTimers } from "./timers.ts";

adoptStyles(styles);

/** JPEG quality 0 to 9 and zlib level 0 to 9 (noVNC's scales): a thumbnail trades sharpness for bytes. */
const THUMB_QUALITY = 1;
const THUMB_COMPRESSION = 9;
/** Served by the server from the noVNC package. A variable keeps it out of the page bundle, where noVNC's top-level await fails. */
const NOVNC_URL = "/novnc/core/rfb.js";
/** For all of it: signing in over SSH, finding the server and its handshake. */
const CONNECT_MS = 60_000;

let desktopSeq = 0;

/**
 * Draws machine `id`'s desktop into `target`, scaled to fit. `thumbnail` is view-only and low quality.
 * `told` hears how the connection stands, as a lamp class with the words behind it. Returns the function that ends the connection.
 */
export function showDesktop(target: HTMLElement, id: string, thumbnail: boolean, timers: BrowserTimers = REAL_BROWSER_TIMERS, told: (state: string, words: string) => void = () => {}): () => void {
  const seq = ++desktopSeq;
  const note = document.createElement("p");
  note.className = "desktop-note";
  note.setAttribute("role", "status");
  note.id = `desktop-note-${id}-${seq}`;
  note.textContent = `Connecting to the desktop of ${id}…`;
  const screen = document.createElement("div");
  screen.className = "desktop-screen";
  // The tile button names the silent thumbnail preview. Its stream has no text alternative.
  // The full pane contains noVNC's keyboard-operable canvas and must be a labeled group,
  // never role=img (WCAG 4.1.2).
  // The remote desktop is a bitmap with no text alternative (WCAG 1.1.1): a
  // visually-hidden sentence in the description says so and points at the text
  // paths. Kept outside `screen` — connect() clears the screen for noVNC.
  const altNote = thumbnail ? null : document.createElement("p");
  if (altNote) {
    altNote.className = "visually-hidden";
    altNote.id = `desktop-alt-${id}-${seq}`;
    altNote.textContent = `The desktop of machine ${id} is shown as an image. Its contents have no text alternative and are not announced. Use Shell or Logs for text access to this machine.`;
  }
  if (thumbnail) {
    screen.setAttribute("aria-hidden", "true");
    screen.tabIndex = -1;
    // noVNC appends a focusable canvas inside; aria-hidden must not hide focusable content (WCAG 4.1.2).
    screen.inert = true;
  } else {
    screen.setAttribute("role", "group");
    screen.setAttribute("aria-label", `Desktop of machine ${id}`);
    screen.setAttribute("aria-describedby", `${note.id} ${altNote?.id}`);
  }
  let rfb: RFB | null = null;
  let disposed = false;
  // Bumped on every connect and on dispose: a late import or a stale client's events belong to a dead attempt.
  let attempt = 0;
  const ended = (text: string) => {
    note.hidden = false;
    note.textContent = text;
    const held = bar.contains(document.activeElement);
    setToolsEnabled(false);
    if (thumbnail) return;
    reconnect.disabled = false;
    // A disabled tool drops the keyboard focus it holds (WCAG 2.4.3).
    if (held) reconnect.focus({ preventScroll: true });
  };
  const tools: HTMLButtonElement[] = [];
  // Connection-dependent tools start disabled with a visible reason in `note`; noVNC
  // connects asynchronously, so enable them only on `connect` (WCAG 4.1.3, 3.3.1).
  const setToolsEnabled = (on: boolean) => {
    for (const b of tools) {
      b.disabled = !on;
    }
  };
  const tool = (label: string, run: (client: RFB) => void, needsClient = true) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    // Disabled-tools reason lives in the visible status note, not title alone (WCAG 3.3.1).
    b.setAttribute("aria-describedby", note.id);
    if (needsClient) {
      b.disabled = true;
      tools.push(b);
    }
    b.addEventListener("click", () => rfb && run(rfb));
    return b;
  };
  const reconnect = document.createElement("button");
  reconnect.type = "button";
  reconnect.textContent = "Reconnect";
  reconnect.setAttribute("aria-describedby", note.id);
  // Reconnect is only actionable once an attempt has ended; while Connecting…
  // shows it reads as a second way to start the same connection.
  reconnect.disabled = true;
  const setReconnect = (on: boolean) => { reconnect.disabled = !on; };
  const refused = document.createElement("span");
  refused.className = "hint";
  refused.setAttribute("role", "alert");
  const bar = document.createElement("div");
  bar.className = "desktop-bar";
  // noVNC takes its canvas out of the tab order and then keeps every key, Tab too: a button leads in, a chord leads out.
  // Its canvas is no text field, so a touch device keeps its on-screen keyboard closed.
  const typingNote = `${matchMedia("(hover: none) and (pointer: coarse)").matches ? "Typing on a connected keyboard goes to the desktop; the on-screen keyboard does not open for it." : "Typing goes to the desktop."} Press Ctrl+Alt+Shift to come back here.`;
  const keyboard = tool("Keyboard", (c) => { refused.textContent = typingNote; c.focus(); });
  // The keys themselves, as their meaning may be another: where Alt+Shift switches the layout, the second one is no Alt or Shift.
  const down = new Set<string>();
  const modifier = (e: KeyboardEvent) => /^(Control|Alt|Shift|Meta)(?=Left$|Right$|$)/.exec(e.code || e.key)?.[0];
  let leaving = false;
  screen.addEventListener("keydown", (e) => {
    const key = modifier(e);
    if (key) down.add(key);
    // AltGr counts as Ctrl+Alt on Windows.
    leaving = Boolean(key) && down.size === 3 && !down.has("Meta") && !e.getModifierState("AltGraph");
  }, true);
  screen.addEventListener("keyup", (e) => {
    down.delete(modifier(e) ?? "");
    if (!leaving || down.size) return;
    leaving = false;
    // After noVNC has passed on the last key going up: the machine would hold it down.
    timers.setTimeout(() => keyboard.focus({ preventScroll: true }), 0);
  }, true);
  // Kept when noVNC takes its canvas away with the focus, which then has nowhere to go.
  let typing = false;
  screen.addEventListener("focusin", () => { typing = true; });
  screen.addEventListener("focusout", (e) => {
    if (e.relatedTarget) typing = false;
    leaving = false;
    down.clear(); // a key that goes up elsewhere is not told here
    if (document.hasFocus() && refused.textContent === typingNote) refused.textContent = ""; // with another window in front, it stays here
  });
  let connect = () => {};
  reconnect.addEventListener("click", () => {
    if (!disposed && !rfb) connect();
  });
  bar.append(
    tool("Fullscreen", () => {
      if (document.fullscreenEnabled === false) { refused.textContent = "Fullscreen is disabled in this browser. Use the browser window instead. Nothing was sent."; return; }
      target.requestFullscreen().catch((e: unknown) => { console.warn("sortie-manager: desktop fullscreen refused", e); refused.textContent = "The browser refused fullscreen. The desktop stays in its pane. Press Fullscreen to try again."; });
    }),
    keyboard,
    tool("Ctrl+Alt+Del", (c) => c.sendCtrlAltDel()),
    tool("Send clipboard", (c) => {
      navigator.clipboard.readText().then(
        (text) => {
          if (rfb !== c) { refused.textContent = "The desktop disconnected before the clipboard was read. Nothing was sent. Press Reconnect, then Send clipboard."; return; }
          if (!text) { refused.textContent = "The clipboard holds no text. Nothing was sent."; return; }
          c.clipboardPasteFrom(text);
          refused.textContent = `Clipboard text sent to the machine.${/[^\0-\xff]/.test(text) ? " A VNC server that takes only Western European characters gets ? for the others." : ""}`;
        },
        (e: unknown) => { console.warn("sortie-manager: desktop clipboard read refused", e); refused.textContent = "The browser refused to read the clipboard. Nothing was sent. Allow clipboard access, then press Send clipboard to try again."; },
      );
    }),
    tool("Screenshot", (c) =>
      c.toBlob((blob) => {
        if (!blob) { refused.textContent = "No screenshot: the desktop gave no image. Press Screenshot to try again once connected."; return; }
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `desktop-${id}.png`;
        // Revoke on the next tick, not inline: the download fetch may read the
        // blob URL after click() returns, and an inline revoke can abort the
        // save the status line below then claims succeeded. Armed in `finally`
        // so a `click()` throw cannot leak the URL either.
        try { a.click(); } finally { timers.setTimeout(() => URL.revokeObjectURL(a.href), 1000); }
        refused.textContent = `Screenshot saved as desktop-${id}.png.`;
      }, "image/png"),
    ),
    refused,
  );
  bar.prepend(reconnect);
  target.replaceChildren(...(thumbnail ? [] : [bar]), screen, note, ...(altNote ? [altNote] : []));
  connect = () => {
    if (disposed) return;
    const mine = ++attempt;
    note.hidden = false;
    note.textContent = `Connecting to the desktop of ${id}…`;
    // Reconnect is about to be disabled: keep its keyboard focus in the pane.
    if (document.activeElement === reconnect) target.focus({ preventScroll: true });
    setReconnect(false);
    setToolsEnabled(false);
    told("busy", "Connecting");
    screen.replaceChildren();
    rfb?.disconnect();
    rfb = null;
    (import(NOVNC_URL) as Promise<{ default: typeof RFB }>).then(
      ({ default: Client }) => {
        if (disposed || mine !== attempt) return;
        const socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws/desktop?id=${encodeURIComponent(id)}${thumbnail ? "&viewOnly=1" : ""}`);
        let connected = false;
        let opened = false;
        let heard = false;
        socket.addEventListener("open", () => { opened = true; });
        socket.addEventListener("message", () => { heard = true; }, { once: true });
        // noVNC's disconnect event has no reason. The server names one in its close frame.
        let why = "";
        socket.addEventListener("close", (e) => { why ||= e.reason; });
        const client = new Client(screen, socket, { shared: true });
        rfb = client;
        // A server that accepts and then says nothing would leave "Connecting…" for good.
        const deadline = timers.setTimeout(() => {
          if (heard) why ||= "the VNC server did not finish connecting within a minute";
          client.disconnect();
        }, CONNECT_MS);
        client.scaleViewport = true;
        client.background = COLORS.night;
        client.viewOnly = thumbnail;
        if (thumbnail) {
          client.qualityLevel = THUMB_QUALITY;
          client.compressionLevel = THUMB_COMPRESSION;
        }
        client.addEventListener("connect", () => {
          if (mine !== attempt) return;
          connected = true;
          timers.clearTimeout(deadline);
          // Clear the stale "Connecting to the desktop of …" text: described-by on the disabled tools
          // must not keep announcing a connection state that has passed (WCAG 4.1.2).
          note.textContent = "";
          note.hidden = true;
          setReconnect(false);
          setToolsEnabled(true);
          told("running", "Connected");
          // No focus steal: Keyboard hands the desktop the keys (WCAG 2.4.3, 3.2.1).
        });
        client.addEventListener("credentialsrequired", () => {
          why = "the VNC server asks for a password, which this page cannot send";
          client.disconnect();
        });
        client.addEventListener("serververification", () => {
          why = "the VNC server asks to confirm its key, which this page cannot do";
          client.disconnect();
        });
        client.addEventListener("securityfailure", (e) => { why ||= (e as CustomEvent<{ reason?: string }>).detail.reason ?? ""; });
        client.addEventListener("disconnect", () => {
          timers.clearTimeout(deadline);
          if (mine !== attempt) return;
          if (rfb === client) rfb = null; // ended attempts stay available for Reconnect, and hold no reference here
          // The pane, not Reconnect: the next Space or Enter was meant for the desktop.
          if (typing && (!document.activeElement || document.activeElement === document.body)) target.focus({ preventScroll: true });
          typing = false;
          const cause = dropPeriod(why);
          told(connected ? "caution" : "failed", connected ? "Disconnected" : "No desktop");
          if (!connected) ended(`No desktop${thumbnail ? " preview" : ""}: ${cause || (heard ? "the VNC server uses a login or a version this page does not support" : opened ? "the machine's VNC server did not answer" : "sortie-manager did not accept the connection")}.${thumbnail ? "" : " Press Reconnect to try again."}`);
          else ended(thumbnail ? "Preview ended." : `Desktop disconnected${cause && `: ${cause}`}. Press Reconnect to reconnect.`);
        });
      },
      () => {
        if (mine !== attempt) return;
        ended("The VNC client did not load. Reload the page to try again.");
        told("failed", "No desktop");
      },
    );
  };
  connect();
  return () => {
    disposed = true;
    attempt++;
    rfb?.disconnect();
    rfb = null;
  };
}

/**
 * Keep page bytes here so `src/server.ts` contains no inline HTML/CSS/JS.
 * Auth, routing and relaxed CSP headers (`loginHeaders`) stay there.
 *
 * The printed `/login#<token>` keeps the credential out of requests for the page, logs and
 * Referer headers, unlike query login. The inline script reads `location.hash`, clears the
 * fragment and posts the token in one same-origin fetch to `/login`, which sets the cookie
 * and redirects to `/`. Nonce-free `script-src 'self'` would block it. Only this page allows
 * `script-src 'unsafe-inline'`, retaining `default-src 'none'` and bans on framing and
 * objects.
 *
 * The page is one drawing in the mark's 32-unit grid. The gaps in the mark are the route to the
 * manager: `wait` lights it to its end, `ask` and `bad` stop it at a ring or a diamond, the
 * shapes of the unknown and failed lamps. Colors repeat `web/style.css`, which this page does
 * not load; no font may load either, so the name is drawn as B612 outlines.
 */

/** The mark on a 32-unit grid: levels 4, 8, 18, 20, 28 and four parallel edges that rise 14 for every 11 across. `web/index.html` and `docs/assets/brand/` repeat it. */
export const MARK = "M2 18 13 4h17L19 18h-7l7.857-10h-3L9 18zM7.429 20h10l-6.286 8h-10z";
/** "Sortie" (700) and "Manager" (400) set in B612, 400 units per em, cap height 300. */
const SORTIE = "M159 64q-10-5-17-9-8-4-14-7-6-2-12-4-6-1-11-1-8 0-15 2-7 2-12 5-6 4-9 10-3 6-3 15 0 8 4 14 3 7 10 12 6 5 14 9 8 4 17 8 10 4 21 9 10 5 19 11 10 6 18 13 9 7 15 16 6 9 10 19 4 11 4 24 0 24-10 41-10 17-26 29-15 12-36 18-21 5-43 5-25 0-46-7-22-7-43-20l28-46q5 4 12 8 8 5 16 8 8 4 17 6 8 3 16 3 9 0 17-2 9-3 16-7 6-5 10-13 4-8 4-19 0-11-4-19-5-8-13-14-8-7-18-12-10-5-20-10-15-6-29-14-14-7-25-16-11-9-18-21-6-12-6-27 0-21 9-36 8-16 23-27 15-10 33-16 19-5 38-5 23 0 45 7 21 7 44 22zM326 303q-24 0-44-8-20-9-34-24-14-16-22-36-8-21-8-46 0-24 7-45 8-20 22-35 14-15 34-24 20-8 45-8 24 0 44 8 20 9 34 24 14 15 22 35 8 21 8 45 0 25-8 46-7 20-21 36-14 15-34 24-20 8-45 8zM369 194q0-13-3-26-2-14-7-24-6-11-14-17-8-6-20-6-11 0-19 5-8 6-13 15-5 9-8 21-2 11-2 24 0 14 2 27 3 13 8 23 5 11 14 17 8 6 19 6 11 0 19-5 8-6 14-15 5-9 7-21 3-11 3-24zM600 127q-4-2-7-4-4-1-7-2-3-1-6-1-4 0-9 0-5 0-11 3-6 2-11 7-5 5-10 10-4 6-7 13v147h-65v-219l65-6v46l19-41q3-1 9-2 6-1 11-1 11 0 18 1 7 2 14 5zM708 222q0 11 1 18 0 6 2 11 1 4 4 6 2 1 6 1 4 0 8 0 4-1 7-2 3-1 6-3l19 33q-2 2-7 5-5 3-12 6-6 3-14 4-8 2-17 2-22 0-35-7-13-6-20-18-7-12-9-27-2-16-2-33v-93h-30v-45h30v-36l62-37v73h58l-5 45h-52zM860 300h-63v-210l63-6zM796 0h66v46h-66zM1089 268q-7 8-16 14-8 7-19 11-10 5-22 8-13 2-28 2-29 0-49-9-20-10-33-25-13-16-19-36-6-21-6-43 0-14 3-28 3-14 8-26 6-13 14-24 9-11 20-18 12-8 26-13 14-4 32-4 24 0 41 7 18 7 29 20 12 12 17 30 6 18 6 40 0 5-1 14-1 9-2 19h-134q1 11 5 20 4 10 11 17 7 7 16 12 9 4 20 4 9 0 17-2 8-2 14-5 7-3 12-6 5-3 8-5zM1036 166q0-10-1-18-2-8-6-14-3-7-10-10-6-4-17-4-8 0-15 3-6 3-11 7-5 5-8 10-3 5-4 9l-18 20 34-3z";
const MANAGER = "M246 300v-200l9-64h-1l-20 60-83 178h-14l-74-158-26-80h-2l11 84v180h-40v-258l-6-42 47-4 88 188 11 52 11-52 86-184 45-4v304zM505 300h-42v-32l-19 22q-3 3-8 5-4 2-8 4-5 2-10 3-4 1-8 1-15 0-28-4-14-5-24-14-11-9-17-23-6-13-6-31 0-18 7-32 8-14 20-23 11-9 26-14 14-4 28-4 11 0 20 1 9 1 15 3 7 2 12 4v-7q0-12-1-21-2-10-6-16-4-7-12-10-9-3-22-3-11 0-21 1-10 2-18 3-9 3-17 5l-14-27q9-4 20-7 10-3 23-5 13-2 29-2 23 0 38 6 15 6 24 17 8 11 12 27 3 16 3 35v102zM463 193q-6 0-12-1-5-1-12-1-7-1-15-1-11 0-20 2-10 2-17 7-6 5-10 13-4 8-4 19 0 9 3 16 3 8 8 13 5 6 12 8 8 3 16 3 4 0 8-1 4-1 8-3 5-1 9-4 4-2 8-5 9-5 18-13zM604 300h-38v-220l38-4v37l12-22q4-2 9-5 6-2 13-4 7-3 15-4 8-1 16-1 16 0 27 5 11 5 17 14 7 10 10 24 3 13 3 30v150h-38v-150q0-11-2-19-1-7-5-13-3-5-10-7-6-2-15-2-7 0-14 2-7 2-14 5-6 3-12 7-7 4-12 8zM945 300h-42v-32l-19 22q-3 3-8 5-4 2-8 4-5 2-10 3-4 1-8 1-15 0-28-4-14-5-24-14-11-9-17-23-6-13-6-31 0-18 7-32 8-14 20-23 11-9 26-14 14-4 28-4 11 0 20 1 9 1 15 3 7 2 12 4v-7q0-12-1-21-2-10-6-16-4-7-12-10-9-3-22-3-11 0-21 1-10 2-18 3-9 3-17 5l-14-27q9-4 20-7 10-3 23-5 13-2 29-2 23 0 38 6 15 6 24 17 8 11 12 27 3 16 3 35v102zM903 193q-6 0-12-1-5-1-12-1-7-1-15-1-11 0-20 2-10 2-17 7-6 5-10 13-4 8-4 19 0 9 3 16 3 8 8 13 5 6 12 8 8 3 16 3 4 0 8-1 4-1 8-3 5-1 9-4 4-2 8-5 9-5 18-13zM1128 273l-17 22q-2 1-5 3-4 1-9 2-4 2-11 2-6 1-14 1-18 0-34-9-16-8-27-24-12-15-18-36-7-20-7-43 0-23 6-44 6-21 18-37 12-15 30-24 18-9 41-9 8 0 15 0 7 1 13 3l19 28v-32l38 4v229q0 20-7 37-6 17-19 30-13 13-31 20-18 7-41 7-15 0-27-4-12-4-21-8-9-6-16-13l19-22q6 4 13 8 7 3 15 5 8 2 18 2 12 0 23-5 11-5 19-14 8-8 12-20 5-12 5-26zM1128 133q-5-7-13-12-6-5-15-9-8-3-20-3-12 0-21 3-8 4-15 11-6 6-10 15-4 8-6 18-2 9-3 19-1 9-1 18 0 17 4 32 3 14 10 24 7 11 16 16 10 6 21 6 10 0 18-2 8-2 15-6 6-4 11-8 5-5 9-10zM1394 274q-6 7-13 12-8 5-17 9-9 4-20 6-11 2-24 2-27 0-45-9-19-9-31-25-12-16-18-36-5-21-5-43 0-14 3-28 2-14 7-27 6-12 13-23 8-11 19-19 10-7 23-12 13-4 29-4 22 0 37 7 16 7 27 19 10 13 15 30 5 18 5 39 0 7 0 14-1 7-2 14h-138q0 15 4 28 4 13 12 23 7 9 17 15 11 5 24 5 13 0 22-1 10-2 17-5 6-3 11-6 4-2 6-4zM1361 170q0-2 0-4 0-3 0-5 0-11-2-21-3-9-8-16-5-8-14-12-8-4-19-4-13 0-23 5-9 4-16 11-6 6-10 14-4 8-6 16l-11 21 36-5zM1550 110q-8 0-16 4-7 3-15 8-7 6-13 13-7 7-12 15v150h-38v-220l38-4v45l20-35q3-2 6-3 4-2 9-3 5-2 11-2 6-1 12-1 9 0 15 1 6 2 9 3l-2 33q-3-1-9-2-6-2-15-2z";

type State = "wait" | "ask" | "bad";

const page = (state: State, body: string): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>sortie manager sign-in</title>
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#0b0e16">
<link rel="icon" href="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2032%2032'%3E%3Cstyle%3E@media(prefers-color-scheme:light)%7Bpath%7Bfill:%235655d9%7D%7D%3C/style%3E%3Cpath%20fill='%239eabff'%20d='${MARK.replaceAll(" ", "%20")}'/%3E%3C/svg%3E">
<style>
body { margin: 0; background: #0b0e16; color: #f2f5ff; font: 1.0625rem/1.55 "B612", system-ui, sans-serif; }
main { --u: min(1.39vw, 2.3vh, 1.75rem); display: grid; grid-template-rows: minmax(calc(17 * var(--u)), 1fr) 0 minmax(55vh, max-content); box-sizing: border-box; min-height: 100svh; padding: 0 8vw; overflow: hidden; }
.route { grid-row: 2; position: relative; }
.route svg { position: absolute; left: 0; top: calc(-19 * var(--u)); width: calc(60 * var(--u)); height: calc(32 * var(--u)); overflow: visible; }
.route .stop { --s: min(2.25rem, 5 * var(--u)); left: calc(var(--s) / -4.5); top: calc(var(--s) / -2); width: var(--s); height: var(--s); background: #0b0e16; }
.route g path { fill: none; stroke: #7c879f; stroke-width: 1.5; vector-effect: non-scaling-stroke; transition: stroke 200ms, stroke-width 200ms; }
.route .wing { fill: #24294a; stroke: none; }
.route .out { stroke: #343a48; }
.route .in, .wait .way { stroke: #9eabff; stroke-width: 4; }
.route .pulse { stroke: #f2f5ff; stroke-width: 4; stroke-dasharray: 48 4000; stroke-dashoffset: 48; animation: go 1.6s 0.6s linear infinite; }
@keyframes go { to { stroke-dashoffset: -1700; } }
.say { grid-row: 3; position: relative; max-width: clamp(24rem, calc(27 * var(--u)), 33rem); padding: 2.25rem 0 2rem; }
h1 { margin: 0 0 0.625rem; font-size: 1.875rem; line-height: 1.2; letter-spacing: -0.02em; text-wrap: balance; }
p { margin: 0; color: #a6b0c6; text-wrap: pretty; }
#signin-status { white-space: pre-line; }
.help { margin-top: 2rem; }
code { font: 0.9375rem/1.6 ui-monospace, monospace; color: #f2f5ff; user-select: all; -webkit-user-select: all; }
.help > code { display: block; margin: 0.5rem 0; padding: 0.5rem 0.875rem; background: #121621; border: 1px solid #282e3e; border-radius: 0.5rem; }
.wait .stop, .ask .bad-stop, .bad .ask-stop, main:not(.wait) .pulse, .wait .help, .lost .help { display: none; }
button, .say a { display: inline-block; box-sizing: border-box; min-height: 2.375rem; margin-top: 1.25rem; padding: 0.4375rem 1rem; border: 0; border-radius: 0.5rem; background: #9eabff; color: #0b0e16; font: 700 0.9375rem/1.5 "B612", system-ui, sans-serif; text-decoration: none; cursor: pointer; }
[hidden] { display: none; }
a:focus-visible, button:focus-visible { outline: 2px solid #f8c46a; outline-offset: 1px; }
button:hover, .say a:hover { background: #bbc5ff; }
::selection { background: #24294a; color: #f2f5ff; }
::-webkit-scrollbar { width: 0.5rem; height: 0.5rem; }
::-webkit-scrollbar-thumb { background: #929db5; }
::-webkit-scrollbar-track { background: transparent; }
/* Larger text in the same window: below the wing, not across it. */
@media (max-width: 62rem) { .say { padding-top: calc(9 * var(--u) + 2rem); } }
@media (max-width: 48rem) {
  main { --u: min(1.9vw, 2.3vh); padding: 0 1.25rem; grid-template-rows: calc(17 * var(--u) + 2.5rem) 0 1fr; }
  .say { max-width: none; padding-top: calc(9 * var(--u) + 2rem); }
}
/* A phone on its side, or large text in a low window: a smaller drawing, so that the headline shows without scrolling. */
@media (max-height: 26rem) {
  main { --u: min(1.39vw, 1vh); grid-template-rows: calc(17 * var(--u) + 1.25rem) 0 1fr; }
  .say { padding-top: calc(9 * var(--u) + 1rem); }
}
@media (pointer: coarse) { button, .say a { min-height: 2.75rem; padding: 0.625rem 1.25rem; } }
@media (prefers-reduced-motion: reduce) { .route .pulse { display: none; } .route g path { transition: none; } }
@media (prefers-contrast: more) { p { color: #f2f5ff; } .route .out { stroke: #929db5; } }
@media print { body, p, code { color: CanvasText; } .route { display: none; } }
@media (forced-colors: active) {
  button, .say a { border: 1px solid; }
  a:focus-visible, button:focus-visible { outline: 2px solid Highlight; }
  .route .stop { background: Canvas; }
  .route .stop > *, .route svg > path { fill: CanvasText; }
  .route .ask-stop { fill: none; stroke: CanvasText; }
  .route g path, .route .in { stroke: CanvasText; }
  .route .wing { fill: Canvas; stroke: CanvasText; }
}
</style>
</head>
<body>
<main id="signin" class="${state}">
<div class="route">
<svg role="img" aria-label="Sortie Manager" viewBox="0 0 60 32">
<path fill="#f2f5ff" transform="translate(0 4)scale(.015833)" d="${SORTIE}"/>
<path fill="#a6b0c6" transform="translate(0 10.75)scale(.015833)" d="${MANAGER}"/>
<g transform="translate(28)"><path class="out" d="M28.43 6H32l33-42M26.07 9H32l33-42M23.71 12H32l33-42M21.36 15H32l33-42M16.64 21H32l33-42M14.29 24H32l33-42M11.93 27H32l33-42"/><path class="wing" d="${MARK}"/><path class="way" d="M-28 19H9.714L18.357 8"/><path class="in" d="M-99 19h71"/><path class="pulse" d="M-34 19H9.714L18.357 8"/></g>
</svg>
<svg class="stop" aria-hidden="true" viewBox="0 0 36 36"><path class="bad-stop" fill="#ff8896" d="M18 7l11 11-11 11L7 18z"/><circle class="ask-stop" cx="18" cy="18" r="8" fill="none" stroke="#f8c46a" stroke-width="4"/></svg>
</div>
<div class="say">
${body}
</div>
</main>
`;

const HELP = `<div class="help">
<p>To restart sortie-manager, press Ctrl-C in its terminal, then run</p>
<code>sortie manager</code>
<p>or, in a source checkout, <code>make run</code></p>
</div>`;

export const LOGIN_PAGE: string = `${page("wait", `<div role="status" aria-live="polite">
<h1 id="signin-title">Signing in…</h1>
<p id="signin-status"></p>
</div>
<noscript><style>[role="status"] { display: none; }</style><h1>Signing in needs JavaScript</h1><p>Allow it for this address, then reload this page.</p></noscript>
<button type="button" id="signin-retry" hidden>Try again</button>
${HELP}`)}<script>
(function () {
  var t = "";
  try { t = decodeURIComponent((location.hash || "").slice(1)); } catch (e) { t = (location.hash || "").slice(1); }
  // Only this script still has the token: it is gone from the address bar, so a reload could not send it again.
  var retryBtn = document.getElementById("signin-retry");
  function show(state, title, msg) {
    document.getElementById("signin").className = state;
    document.getElementById("signin-title").textContent = title;
    document.getElementById("signin-status").textContent = msg;
  }
  // The headline says what failed: on a short screen focus must not scroll it away.
  function fail(title, msg) {
    show("bad", title, msg);
    retryBtn.hidden = false; retryBtn.focus({ preventScroll: true });
  }
  retryBtn.addEventListener("click", signIn);
  // A startup link pasted into this tab's address bar only changes the fragment, which
  // loads nothing: reload so the new token is read, and cleared from the address bar.
  addEventListener("hashchange", function () { location.reload(); });
  // Clear the fragment token from the address bar before it can be copied or
  // left in history; a strip failure leaves a credential in the URL, so it is
  // named in the status line instead of swallowed.
  try { history.replaceState(null, "", location.pathname); } catch (e) {
    show("bad lost", "Close this tab", "Could not clear the sign-in token from the address bar. Close this tab and use a fresh startup link.");
    return;
  }
  if (!t) { show("ask", "This address has no token", "Paste the whole link that sortie-manager printed at startup into the address bar, with its token: /login#…token…"); return; }
  signIn();
  function signIn() {
    retryBtn.hidden = true;
    show("wait", "Signing in…", "");
    // Bounded like every /api call: a wedged server must fail as a network error
    // naming the retry, not hang on "Signing in…" forever or misname the refusal.
    var ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
    if (ctl) setTimeout(function () { ctl.abort(); }, 15000);
    fetch("/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ t: t }),
      signal: ctl ? ctl.signal : undefined
    }).then(function (r) {
      if (r.redirected || r.ok) { location.replace("/"); return; }
      // The same 401 while the server refuses all sign-ins after too many wrong ones.
      fail("This link was refused", "This sign-in link has expired or was mistyped. Open the link printed at startup, or restart sortie-manager and open its new one.\\n\\nAfter ten failed attempts the right link is refused as well: wait a minute, then press Try again.");
    }).catch(function () {
      fail("No answer from sortie-manager", "Could not reach sortie-manager to sign in. Check that it is still running, then press Try again. If it was restarted, open its new link.");
    });
  }
})();
</script>
</body>
</html>
`;

type Refusal = "signedOut" | "sessionOver" | "crossSite";
const REFUSED: Record<Refusal, readonly [title: string, status: string, next: string]> = {
  signedOut: ["Sign in with the printed link", "To sign in, open the link that sortie-manager printed at startup.", HELP],
  sessionOver: ["This session is over", "Sign-ins end after 7 days. Restart sortie-manager and open the new link it prints.", HELP],
  crossSite: ["This visit came from another site", "A link on another site led here. Nothing was opened or changed.", '<a href="/">Open sortie manager</a>'],
};

/** What a browser shows for a refused visit to `/`, in place of the JSON that scripts get. */
export const refusedPage = (why: Refusal): string => {
  const [title, status, next] = REFUSED[why];
  return `${page("ask", `<h1>${title}</h1>
<p id="signin-status">${status}</p>
${next}`)}</body>
</html>
`;
};

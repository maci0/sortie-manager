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
 */
const TOP = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>sortie manager sign-in</title>
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#0b0e16">
<link rel="icon" href="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2030%2030'%3E%3Cpath%20fill='%239eabff'%20d='M1%2017%2012%203h17L18%2017h-7l7-9h-3l-7%209zM1%2027l6-7h10l-6%207z'/%3E%3C/svg%3E">
<style>
/* Same cockpit tokens as web/style.css: night plate, B612, periwinkle only for the mark. Sign-in carries
   the palette without loading it: one line, no font fetch, same night plate as the app it opens onto. Flat:
   no shadow, no gradient. */
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0e16; color: #f2f5ff; font: 0.9375rem/1.4 "B612", system-ui, sans-serif; }
main { box-sizing: border-box; width: min(26rem, 92vw); padding: 2.25rem; border-radius: 1rem; background: #121621; border: 1px solid #7c879f; }
h1 { display: flex; align-items: center; gap: 0.3rem; margin: 0 0 1.25rem; font-size: 1.5rem; letter-spacing: -0.02em; text-transform: capitalize; }
h1 svg { flex: none; color: #9eabff; margin-right: 0.25rem; }
h1 span { color: #a6b0c6; font-weight: 400; }
#signin-status { margin: 0; color: #a6b0c6; font-size: 0.9375rem; }
a { color: #9eabff; }
/* Retry is the first focus stop on a failed sign-in: always ≥24px, labeled, keyboard-reachable (WCAG 2.1.1, 2.5.8, 2.4.7). */
#signin-retry { border-radius: 0.5rem; margin-top: 0.75rem; min-height: 1.5rem; min-width: 1.5rem; padding: 0.3125rem 0.75rem; font: inherit; color: #f2f5ff; background: #1d2331; border: 1px solid #929db5; cursor: pointer; }
::selection { background: #24294a; color: #f2f5ff; }
/* Visible focus on the only stop a failed sign-in offers: Retry (WCAG 2.4.7). */
a:focus-visible, button:focus-visible { outline: 2px solid #f8c46a; outline-offset: 1px; }
::-webkit-scrollbar { width: 0.5rem; height: 0.5rem; }
::-webkit-scrollbar-thumb { background: #929db5; }
::-webkit-scrollbar-track { background: transparent; }
@media (forced-colors: active) { a:focus-visible, button:focus-visible { outline: 2px solid Highlight; } }
@media (pointer: coarse) { #signin-retry { min-height: 2.75rem; min-width: 2.75rem; } }
</style>
</head>
<body>
<main>
<h1><svg aria-hidden="true" width="30" height="30" viewBox="0 0 30 30" fill="currentColor"><path d="M1 17 12 3h17L18 17h-7l7-9h-3l-7 9zM1 27l6-7h10l-6 7z"/></svg>sortie <span>manager</span></h1>
`;

export const LOGIN_PAGE: string = `${TOP}<p id="signin-status" role="status" aria-live="polite">Signing in…</p>
<button type="button" id="signin-retry" hidden>Try again</button>
</main>
<script>
(function () {
  var t = "";
  try { t = decodeURIComponent((location.hash || "").slice(1)); } catch (e) { t = (location.hash || "").slice(1); }
  // Only this script still has the token: it is gone from the address bar, so a reload could not send it again.
  var retryBtn = document.getElementById("signin-retry");
  function fail(msg, again) {
    var st = document.getElementById("signin-status");
    if (st) st.textContent = msg;
    if (again && retryBtn) { retryBtn.hidden = false; retryBtn.focus(); }
  }
  if (retryBtn) retryBtn.addEventListener("click", signIn);
  // A startup link pasted into this tab's address bar only changes the fragment, which
  // loads nothing: reload so the new token is read, and cleared from the address bar.
  addEventListener("hashchange", function () { location.reload(); });
  // Clear the fragment token from the address bar before it can be copied or
  // left in history; a strip failure leaves a credential in the URL, so it is
  // named in the status line instead of swallowed.
  try { history.replaceState(null, "", location.pathname); } catch (e) {
    fail("Could not clear the sign-in token from the address bar. Close this tab and use a fresh startup link.");
    return;
  }
  if (!t) { fail("Paste the whole link that sortie-manager printed at startup into the address bar, with its token: /login#…token…"); return; }
  signIn();
  function signIn() {
    if (retryBtn) retryBtn.hidden = true;
    var st = document.getElementById("signin-status");
    if (st) st.textContent = "Signing in…";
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
      if (r.redirected || r.ok) { location.href = "/"; return; }
      // The same 401 while the server refuses all sign-ins after too many wrong ones.
      fail("This sign-in link has expired or was mistyped. Open the link printed at startup, or restart sortie-manager and open its new one. After ten failed attempts the right link is refused as well: wait a minute, then press Try again.", true);
    }).catch(function () {
      fail("Could not reach sortie-manager to sign in. Check that it is still running, then press Try again. If it was restarted, open its new link.", true);
    });
  }
})();
</script>
</body>
</html>
`;

/** What a browser shows for a refused visit to `/`, in place of the JSON that scripts get. `html` is ours, never request text. */
export const refusedPage = (html: string): string => `${TOP}<p id="signin-status">${html}</p>
</main>
</body>
</html>
`;

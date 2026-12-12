/**
 * The fragment login page (`/login#<token>`): presentation only. Auth, routing
 * and the relaxed CSP headers stay in `src/server.ts` (`loginHeaders`); this
 * module owns the page bytes so the entry file carries no inline HTML/CSS/JS.
 */
/**
 * Fragment login page: the printed link is `/login#<token>`. Fragments are never sent to a
 * server, logged, or put in a Referer, so the credential stays out of every sink the query
 * form hit. The page reads the fragment, clears it from the address bar, and posts the token
 * to `/login`, which sets the cookie and redirects to `/`. No inline script in the app bundle
 * sense: this page's own CSP still allows only same-origin scripts, and the script here is
 * inline, so the page carries a nonce-free `script-src 'self'` would block it — hence the
 * relaxed policy on this page only (`script-src 'unsafe-inline'`, still `default-src 'none'`,
 * no framing, no objects). The script touches only `location.hash` and one same-origin fetch.
 */
export const LOGIN_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>sortie-manager sign-in</title>
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#0a1424">
<style>
/* Same glass-cockpit tokens as web/style.css: night plate, B612, magenta only for the mark. Sign-in carries
   the palette without loading it: one line, no font fetch, same night plate as the app it opens onto. Flat:
   no shadow, no gradient. */
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0a1424; color: #d7e2f0; font: 0.9375rem/1.4 "B612", system-ui, sans-serif; }
main { width: min(26rem, 92vw); padding: 1.25rem 1.5rem; background: #12203a; border: 1px solid rgba(79, 216, 232, 0.16); border-left: 0.25rem solid #e26ad4; }
h1 { margin: 0 0 0.75rem; font-size: 1.125rem; letter-spacing: 0.04em; color: #e26ad4; }
h1 span { color: #8fa4bf; font-weight: 400; }
#signin-status { margin: 0; color: #8fa4bf; font-size: 0.8125rem; }
::selection { background: #3a1f4a; color: #d7e2f0; }
</style>
</head>
<body>
<main>
<h1>sortie <span>manager</span></h1>
<p id="signin-status" role="status" aria-live="polite">Signing in…</p>
</main>
<script>
(function () {
  var t = "";
  try { t = decodeURIComponent((location.hash || "").slice(1)); } catch (e) { t = (location.hash || "").slice(1); }
  // Clear the fragment token from the address bar before it can be copied or
  // left in history; a strip failure leaves a credential in the URL, so it is
  // named in the status line instead of swallowed.
  try { history.replaceState(null, "", location.pathname); } catch (e) {
    var st = document.getElementById("signin-status");
    if (st) st.textContent = "Could not clear the sign-in token from the address bar. Close this tab and use a fresh startup link.";
    return;
  }
  if (!t) { document.getElementById("signin-status").textContent = "Open the link sortie-manager printed at startup."; return; }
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
    document.getElementById("signin-status").textContent = "That sign-in link has expired or was mistyped. Use the link printed at startup, or restart sortie-manager and use its new link.";
  }).catch(function () {
    document.getElementById("signin-status").textContent = "Could not reach sortie-manager to sign in. Check that it is still running, then open its startup link again.";
  });
})();
</script>
</body>
</html>
`;

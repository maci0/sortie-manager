/**
 * Bounded route labels for RED metrics and access logs (`routeOf`). Extracted from `src/log.ts`:
 * the label allowlist is routing knowledge — it enumerates this server's API shapes — not log-sink
 * behaviour, so the sink stays a sink and only `src/server.ts` (and `src/registry.ts` series via the
 * server) names routes. Session ids collapse to `:id` so cardinality stays bounded however
 * malformed the path is. Anything else is `other`.
 */
const SESSION_ROUTE = /^\/api\/sessions\/(?:\d{8}|\d{4})-\d{6}(?:\/(probe|pull|release|components|kill|paseo|artifacts|timeline))?$/;
// Bounded length, not PROFILE_NAME's exact length: an over-long name is answered by the
// route's own validation failure (400), and labelling it "other" would hide that failure
// from the route's series. The cap keeps cardinality bounded however malformed the path.
const PROFILE_ROUTE = /^\/api\/profiles\/([a-z0-9][a-z0-9-]{0,63})$/;
// Fixed single-segment routes: the label is the path itself, one `Set` lookup
// instead of testing every pattern against every request path.
const FIXED_ROUTES = new Set(["/api/history", "/api/logs", "/api/nomad", "/api/meta", "/api/perf", "/api/sessions", "/api/prune", "/api/gauntlet", "/api/otlp/v1/traces", "/api/doctor", "/api/launch", "/api/provisioning", "/api/profiles"]);

/** Bounded RED-metric and access-log label for `pathname`: session ids collapse to `:id`, profile names to `:name`, anything unrecognised to `other`, so cardinality stays bounded however malformed the path is. */
export function routeOf(pathname: string): string {
  if (pathname === "/metrics") return "/metrics";
  if (FIXED_ROUTES.has(pathname)) return pathname;
  const session = SESSION_ROUTE.exec(pathname);
  if (session) return session[1] ? `/api/sessions/:id/${session[1]}` : "/api/sessions/:id";
  if (/^\/api\/provisioning\/[a-f0-9-]{36}$/.test(pathname)) return "/api/provisioning/:id";
  if (PROFILE_ROUTE.test(pathname)) return "/api/profiles/:name";
  return "other";
}

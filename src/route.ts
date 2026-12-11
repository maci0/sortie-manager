/**
 * Bounded route labels for RED metrics and access logs (`routeOf`). Extracted from `src/log.ts`:
 * the label allowlist is routing knowledge — it enumerates this server's API shapes — not log-sink
 * behaviour, so the sink stays a sink and only `src/server.ts` (and `src/registry.ts` series via the
 * server) names routes. Session ids collapse to `:id` so cardinality stays bounded.
 */

/**
 * Route label for metrics and logs: an allowlist of endpoint shapes with
 * session ids collapsed to `:id`, so cardinality stays bounded however
 * malformed the path is. Anything else is `other`.
 */
const SESSION_ROUTE = /^\/api\/sessions\/(?:\d{8}|\d{4})-\d{6}(?:\/(probe|pull|release|components|kill))?$/;
const PROFILE_ROUTE = /^\/api\/profiles\/([a-z0-9][a-z0-9-]{0,39})$/;
// Fixed single-segment routes, answered by one `Map` lookup instead of testing every
// pattern against every request path (routeOf runs once per /api + /metrics request).
const FIXED_ROUTES = new Map([
  ["/api/meta", "/api/meta"],
  ["/api/perf", "/api/perf"],
  ["/api/sessions", "/api/sessions"],
  ["/api/prune", "/api/prune"],
  ["/api/gauntlet", "/api/gauntlet"],
  ["/api/doctor", "/api/doctor"],
  ["/api/launch", "/api/launch"],
  ["/api/profiles", "/api/profiles"],
]);

export function routeOf(pathname: string): string {
  if (pathname === "/metrics") return "/metrics";
  const fixed = FIXED_ROUTES.get(pathname);
  if (fixed) return fixed;
  const session = SESSION_ROUTE.exec(pathname);
  if (session) return session[1] ? `/api/sessions/:id/${session[1]}` : "/api/sessions/:id";
  if (PROFILE_ROUTE.test(pathname)) return "/api/profiles/:name";
  return "other";
}

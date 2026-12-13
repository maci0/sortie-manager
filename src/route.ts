/**
 * `routeOf` supplies bounded RED and access-log labels. Keep the API allowlist out of the
 * `src/log.ts` sink. Only `src/server.ts` names routes, including for `src/registry.ts`
 * series. Collapse session IDs to `:id` and map unknown paths to `other` to bound even
 * malformed input.
 */
const SESSION_ROUTE = /^\/api\/sessions\/(?:\d{8}|\d{4})-\d{6}(?:\/(probe|pull|release|components|kill|paseo|artifacts|timeline))?$/;
// One fixed provisioning shape: the list and create paths above, plus a job id.
const PROVISIONING_ROUTE = /^\/api\/provisioning\/[a-f0-9-]{36}$/;
// No length bound, not PROFILE_NAME's exact length: an over-long name is answered by the
// route's own validation failure (400), and labelling it "other" would hide that failure
// from the route's series. The label is one constant, so cardinality stays bounded at any
// length; the scan is linear in the segment the server already split.
const PROFILE_ROUTE = /^\/api\/profiles\/[a-z0-9][a-z0-9-]*$/;
// Fixed single-segment routes: the label is the path itself, one `Set` lookup
// instead of testing every pattern against every request path.
const FIXED_ROUTES = new Set(["/api/history", "/api/logs", "/api/nomad", "/api/meta", "/api/perf", "/api/sessions", "/api/prune", "/api/gauntlet", "/api/otlp/v1/traces", "/api/doctor", "/api/launch", "/api/provisioning", "/api/profiles"]);

/** Bounded RED-metric and access-log label for `pathname`: session ids collapse to `:id`, profile names to `:name`, anything unrecognized to `other`, so cardinality stays bounded however malformed the path is. */
export function routeOf(pathname: string): string {
  if (pathname === "/metrics") return "/metrics";
  if (pathname === "/healthz") return "/healthz";
  // WebSocket upgrade paths are fixed strings: naming them keeps a denied
  // `/ws/term` (400/401/403) apart from a denied page route on /metrics,
  // instead of folding both to `other`. Query ids never reach a label.
  if (pathname === "/ws/term" || pathname === "/ws/stats" || pathname === "/ws/launch" || pathname === "/ws/desktop") return pathname;
  if (FIXED_ROUTES.has(pathname)) return pathname;
  const session = SESSION_ROUTE.exec(pathname);
  if (session) return session[1] ? `/api/sessions/:id/${session[1]}` : "/api/sessions/:id";
  if (PROVISIONING_ROUTE.test(pathname)) return "/api/provisioning/:id";
  if (PROFILE_ROUTE.test(pathname)) return "/api/profiles/:name";
  return "other";
}

/**
 * Labels for request metrics and the access log, for `src/server.ts` only: the list of API
 * routes stays out of the log sink (`src/log.ts`) and `src/registry.ts`.
 */
const SESSION_ROUTE = /^\/api\/sessions\/(?:\d{8}|\d{4})-\d{6}(?:\/(probe|pull|release|components|kill|paseo|artifacts|timeline|pause|resume|git-login|rename|usage|recover))?$/;
// One provisioning job; the list and create path is in FIXED_ROUTES.
const PROVISIONING_ROUTE = /^\/api\/provisioning\/[a-f0-9-]{36}$/;
// No length limit here: an over-long name gets the route's own 400, and the label `other`
// would hide that failure from the route's series. The label is one constant, so cardinality
// stays bounded.
const PROFILE_ROUTE = /^\/api\/profiles\/[a-z0-9][a-z0-9-]*$/;
// Paths that are their own label: one `Set` lookup before any pattern runs.
const FIXED_ROUTES = new Set(["/api/history", "/api/logs", "/api/nomad", "/api/meta", "/api/perf", "/api/sessions", "/api/prune", "/api/gauntlet", "/api/otlp/v1/traces", "/api/doctor", "/api/recover", "/api/launch", "/api/provisioning", "/api/profiles"]);

/** Label for `pathname`: session ids become `:id`, profile names `:name`, anything unknown `other`, so cardinality stays bounded however malformed the path is. */
export function routeOf(pathname: string): string {
  if (pathname === "/metrics") return "/metrics";
  if (pathname === "/healthz") return "/healthz";
  // Named so that a refused `/ws/term` (400, 401, 403) does not count with a refused page
  // route. The label holds no query ids.
  if (pathname === "/ws/term" || pathname === "/ws/stats" || pathname === "/ws/launch" || pathname === "/ws/desktop") return pathname;
  if (FIXED_ROUTES.has(pathname)) return pathname;
  const session = SESSION_ROUTE.exec(pathname);
  if (session) return session[1] ? `/api/sessions/:id/${session[1]}` : "/api/sessions/:id";
  if (PROVISIONING_ROUTE.test(pathname)) return "/api/provisioning/:id";
  if (PROFILE_ROUTE.test(pathname)) return "/api/profiles/:name";
  return "other";
}

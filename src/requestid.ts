/** HTTP request ids: takes or mints the `x-request-id` and stamps it on a response. The request-scoped context that carries it is in `src/requestctx.ts`. */

/**
 * The request's id: a valid inbound `x-request-id`, else a fresh one. Bounded so a header cannot
 * flood the log. `mint` makes the fresh id: `Bun.randomUUIDv7` by default (time-ordered, and
 * never a credential: the session token comes from `crypto.getRandomValues`); a test passes a
 * counter so a replayed run carries the same ids.
 */
export function requestId(headers: Headers, mint: () => string = () => Bun.randomUUIDv7()): string {
  const inbound = headers.get("x-request-id") ?? "";
  return /^[A-Za-z0-9._-]{1,64}$/.test(inbound) ? inbound : mint();
}

export function withRequestId(res: Response, id: string): Response {
  res.headers.set("x-request-id", id);
  return res;
}

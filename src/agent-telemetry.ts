import { defined } from "../defined.ts";
import { pastMs } from "./clock.ts";
import { SESSION_ID } from "./session.ts";

const RETENTION_MS = 30 * 60 * 1000;
const MAX_SPANS = 8192;
/** Per-request ingest walk caps. The 512 KiB body cap bounds bytes, not structure: a body of
 * tiny spans or empty containers still walks unbounded arrays (and a flood of accepted spans
 * evicts legitimate ones FIFO). Past a cap the rest of that request is counted dropped, so the
 * refusal stays visible on `sortie_manager_otlp_spans_total{outcome="dropped"}` instead of
 * silently truncating. Legitimate exporters batch well under these. */
const MAX_REQUEST_RESOURCES = 64;
const MAX_REQUEST_SCOPE_SPANS = 64;
const MAX_REQUEST_SPANS = 1024;
/** Per-minute ingest rate cap. The store holds 8,192 spans for 30 minutes; a fleet exporting
 *  review spans at human review rates lands far under this, but an uncapped bearer could
 *  refill the whole store in seconds (8 requests of 1,024) and FIFO-evict legitimate spans.
 *  One minute of accepted spans past the cap counts dropped instead of evicting: rebuilds
 *  stay possible (the cap resets each minute), a flood erases nothing it did not arrive
 *  before. Span-weighted, not request-weighted: tiny-span requests cannot buy headroom. */
const MAX_MINUTE_SCOPED_SPANS = 8192;
const MINUTE_MS = 60_000;

type Span = { session: string; trace: string; id: string; parent: string | null; kind: "review" | "agent"; seenAt: number };
export type AgentTelemetry = { reviews: number | null; microagentRuns: number | null; linkedRuns: number | null };

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** A span or trace id in lowercase, null when malformed or all zeros. OTLP/JSON ids are hex in either case, so one id must fold to one key. */
function hexId(value: unknown, length: number): string | null {
  return typeof value === "string" && value.length === length && /^[0-9a-f]+$/i.test(value) && /[1-9a-f]/i.test(value) ? value.toLowerCase() : null;
}

function spanKey(session: string, trace: string, id: string): string {
  return [session, trace, id].join("/");
}

export class AgentTraces {
  private readonly spans = new Map<string, Span>();
  // Cumulative ingest outcomes since construction (never sampled, never reset outside tests): an
  // exporter whose spans all drop (wrong scope name, zeroed ids, missing session attribute) made
  // the fleet read `null` with no operator-visible reason — `accepted` vs `dropped` is that reason.
  // `deduped` counts re-deliveries inside the retention window, which are expected on OTLP retry.
  // `ignored` counts the other spans of gauntlet and microagent (tool calls, model requests), which
  // every healthy export carries.
  accepted = 0;
  dropped = 0;
  ignored = 0;
  deduped = 0;
  // Accepted spans in the current minute window (MAX_MINUTE_SCOPED_SPANS cap, see ingest).
  private windowStart = Number.NaN;
  private windowAccepted = 0;

  ingest(payload: unknown, now: number): boolean {
    const resources = field(payload, "resourceSpans");
    if (!Array.isArray(resources)) return false;
    // Rate cap (MAX_MINUTE_SCOPED_SPANS): roll the minute window before walking, so a window
    // past the cap is a fresh minute. A non-finite or backwards stamp keeps the current
    // window (a stepped-back clock must not reset the cap early); the walk below still
    // stamps spans with `now` as given.
    if (!Number.isFinite(this.windowStart) || (Number.isFinite(now) && now - this.windowStart >= MINUTE_MS)) {
      this.windowStart = Number.isFinite(now) ? now : this.windowStart;
      this.windowAccepted = 0;
    }
    // Expired-span sweep on ingest (the only mutating path; `summary` stays read-only
    // so a stepped-back read still counts): without it the map pins at MAX_SPANS once
    // filled, and FIFO eviction at the cap drops live spans ahead of expired ones a
    // later span refreshed past them. `pastMs` reads a backwards step as inside
    // retention, so no span a later read could still count is removed. Insertion order
    // is arrival order, so expired entries cluster at the head: stop at the first live
    // head instead of scanning the whole store per request.
    if (Number.isFinite(now)) {
      for (const [key, span] of this.spans) {
        if (!pastMs(now, span.seenAt, RETENTION_MS)) break;
        this.spans.delete(key);
      }
    }
    let examined = 0;
    // Spans in a resource or scope past its walk cap are never examined, but they are
    // still dropped spans: count every span a skipped container carries, or an exporter
    // flooding containers reads accepted-only on the outcome series. Counting walks only
    // the container arrays (spans.length, no per-span field reads), so the cap's walk
    // bound stands; a non-array spans field carries no spans to count.
    const unexamined = (resource: unknown): number => {
      let n = 0;
      for (const scope of list(field(resource, "scopeSpans"))) n += list(field(scope, "spans")).length;
      return n;
    };
    for (const skipped of resources.slice(MAX_REQUEST_RESOURCES)) this.dropped += unexamined(skipped);
    for (const resource of resources.slice(0, MAX_REQUEST_RESOURCES)) {
      const attrs = list(field(field(resource, "resource"), "attributes"));
      const sessions = attrs.filter((attr) => field(attr, "key") === "sortie.session.id");
      const session = field(field(sessions[0], "value"), "stringValue");
      if (sessions.length !== 1 || typeof session !== "string" || !SESSION_ID.test(session)) { this.dropped += unexamined(resource); continue; }
      const scopeList = list(field(resource, "scopeSpans"));
      for (const skipped of scopeList.slice(MAX_REQUEST_SCOPE_SPANS)) this.dropped += list(field(skipped, "spans")).length;
      for (const scope of scopeList.slice(0, MAX_REQUEST_SCOPE_SPANS)) {
        const source = field(field(scope, "scope"), "name");
        for (const span of list(field(scope, "spans"))) {
          if (examined >= MAX_REQUEST_SPANS) { this.dropped++; continue; }
          examined++;
          const name = field(span, "name");
          const kind = source === "gauntlet" && typeof name === "string" && name.startsWith("invoke_agent ")
            ? "review"
            : source === "microagent" && name === "invoke_agent microagent" ? "agent" : null;
          const trace = hexId(field(span, "traceId"), 32);
          const id = hexId(field(span, "spanId"), 16);
          if (trace === null || id === null || (source !== "gauntlet" && source !== "microagent")) { this.dropped++; continue; }
          if (!kind) { this.ignored++; continue; }
          const key = spanKey(session, trace, id);
          const incomingParent = hexId(field(span, "parentSpanId"), 16);
          const previous = this.spans.get(key);
          // Rate cap: a new span arriving past the minute budget counts dropped instead of
          // FIFO-evicting a stored one — the flood erases only spans it never arrives before.
          // Re-deliveries below still dedup past the cap (they add nothing), and a refresh of
          // an expired span is a new span, so it pays the cap like any other.
          if (this.windowAccepted >= MAX_MINUTE_SCOPED_SPANS && !previous) { this.dropped++; continue; }
          // `pastMs` reads a backwards step as inside retention (see src/clock.ts).
          if (previous && !pastMs(now, previous.seenAt, RETENTION_MS)) {
            // A re-delivery is the same span (same kind and parent) under one id. A colliding
            // id carrying a different kind/parent is a distinct (or hostile) span: never dedup
            // it as a replay, and never overwrite the stored span — the first arrival wins and
            // the collision counts dropped, so arrival order cannot flip which span is counted.
            if (previous.kind === kind && previous.parent === incomingParent) { this.deduped++; continue; }
            this.dropped++; continue;
          }
          if (this.windowAccepted >= MAX_MINUTE_SCOPED_SPANS) { this.dropped++; continue; }
          this.spans.delete(key);
          this.spans.set(key, { session, trace, id, parent: incomingParent, kind, seenAt: now });
          this.accepted++;
          this.windowAccepted++;
          if (this.spans.size > MAX_SPANS) this.spans.delete(defined(this.spans.keys().next().value));
        }
      }
    }
    return true;
  }

  summary(ids: readonly string[], now: number): Record<string, AgentTelemetry> {
    // Null prototype: an id spelled "__proto__" is data, not a prototype to mutate (same rule as gauntlet byAgent/log rows).
    const result: Record<string, AgentTelemetry> = Object.create(null) as Record<string, AgentTelemetry>;
    for (const id of ids) result[id] = { reviews: null, microagentRuns: null, linkedRuns: null };
    // Read-only summary: expired spans are skipped here, never deleted, so a read at a
    // later `now` cannot erase a span a read at an earlier (stepped-back) `now` still
    // counts. Deletion stays with the ingest path (its expired-head sweep).
    for (const span of this.spans.values()) {
      if (pastMs(now, span.seenAt, RETENTION_MS)) continue;
      const counts = result[span.session];
      if (!counts) continue;
      if (span.kind === "review") {
        counts.reviews = (counts.reviews ?? 0) + 1;
      } else {
        counts.microagentRuns = (counts.microagentRuns ?? 0) + 1;
        const parent = span.parent && this.spans.get(spanKey(span.session, span.trace, span.parent));
        const linked = parent && parent.kind === "review" && !pastMs(now, parent.seenAt, RETENTION_MS);
        counts.linkedRuns = (counts.linkedRuns ?? 0) + (linked ? 1 : 0);
      }
    }
    return result;
  }
}

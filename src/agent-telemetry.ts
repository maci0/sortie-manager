import { defined } from "../defined.ts";
import { pastMs } from "./clock.ts";
import { SESSION_ID } from "./session.ts";

const RETENTION_MS = 30 * 60 * 1000;
const MAX_SPANS = 8192;
/** Caps on what one request may make `ingest` walk: the 512 KiB body cap still admits long arrays of
 * tiny spans or empty containers. The spans past a cap count as
 * `sortie_manager_otlp_spans_total{outcome="dropped"}`. Real exporters batch well under these. */
const MAX_REQUEST_RESOURCES = 64;
const MAX_REQUEST_SCOPE_SPANS = 64;
const MAX_REQUEST_SPANS = 1024;
/** Accepted spans per minute. The store holds 8,192 spans for 30 minutes and evicts the oldest:
 *  without a rate cap a holder of the bearer could replace them all in seconds (8 requests of
 *  1,024). New spans past the cap count as dropped. Real fleets stay far under it. */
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
  // Ingest outcomes since construction. When every span of an exporter is dropped (wrong scope name,
  // zeroed ids, missing session attribute) the fleet shows `null`, and `dropped` is what tells why.
  // `deduped` counts re-deliveries inside the retention window, which are expected on OTLP retry.
  // `ignored` counts the other spans of gauntlet and microagent (tool calls, model requests), which
  // every healthy export carries.
  accepted = 0;
  dropped = 0;
  ignored = 0;
  deduped = 0;
  private windowStart = Number.NaN;
  private windowAccepted = 0;

  ingest(payload: unknown, now: number): boolean {
    const resources = field(payload, "resourceSpans");
    if (!Array.isArray(resources)) return false;
    // The minute window of the rate cap. A clock that steps back must not start a new one early.
    if (!Number.isFinite(this.windowStart) || (Number.isFinite(now) && now - this.windowStart >= MINUTE_MS)) {
      this.windowStart = Number.isFinite(now) ? now : this.windowStart;
      this.windowAccepted = 0;
    }
    // Drop expired spans, or the store stays full once it has filled. The map is in order of
    // arrival, so the expired ones are at its head: stop at the first live one.
    if (Number.isFinite(now)) {
      for (const [key, span] of this.spans) {
        if (!pastMs(now, span.seenAt, RETENTION_MS)) break;
        this.spans.delete(key);
      }
    }
    let examined = 0;
    // Spans in a skipped resource or scope count as dropped too. Only array lengths are read, so
    // the walk stays short.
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
          // Past the rate cap, re-deliveries still count as deduped below: they add nothing. A span
          // that comes again after it expired is a new one.
          if (this.windowAccepted >= MAX_MINUTE_SCOPED_SPANS && !previous) { this.dropped++; continue; }
          if (previous && !pastMs(now, previous.seenAt, RETENTION_MS)) {
            // A re-delivery has the same kind and parent. The same id with another kind or parent is
            // a different or hostile span: it is dropped and never overwrites the stored one.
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
    // Null prototype: an id spelled "__proto__" is data.
    const result: Record<string, AgentTelemetry> = Object.create(null) as Record<string, AgentTelemetry>;
    for (const id of ids) result[id] = { reviews: null, microagentRuns: null, linkedRuns: null };
    // Expired spans are skipped, not deleted: after the clock steps back a read counts them again.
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

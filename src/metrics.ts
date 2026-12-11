/**
 * Fleet Prometheus page: each running gauntlet serves Prometheus text on the machine's loopback;
 * this reads it over `sortie ssh`, adds `machine` and `repo` labels, and merges every machine
 * into one page, grouped by metric family as the exposition format requires.
 */
import { SESSION_ID } from "./sortie.ts";

/** gauntlet's scrape port when the run's env file sets none (the OpenTelemetry Prometheus exporter default). */
const GAUNTLET_METRICS_PORT = 9464;
/** Upper bound on one machine's page; a larger answer fails the scrape. */
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
/** curl's own deadline for the loopback request, in seconds. */
const SCRAPE_TIMEOUT_S = 5;

/**
 * One machine's scrape. The port is the last OTEL_EXPORTER_PROMETHEUS_PORT in the run's env file
 * (`~/.sortie/<id>/env`, which sortie exports to gauntlet), else the default. pipefail makes a
 * refused, failed or oversized transfer fail the call instead of answering a short page.
 */
export function scrapeScript(id: string): string {
  // The ID is spliced into a shell command: only sortie's digit-and-hyphen format passes.
  if (!SESSION_ID.test(id)) throw new Error("invalid session id");
  return [
    "set -o pipefail;",
    `p=$(sed -n 's/^OTEL_EXPORTER_PROMETHEUS_PORT=//p' ~/.sortie/${id}/env 2>/dev/null | tail -n 1 | tr -d ' \\t');`,
    `case $p in "" | *[!0-9]*) p=${GAUNTLET_METRICS_PORT} ;; esac;`,
    `curl -fsS --max-time ${SCRAPE_TIMEOUT_S} "http://127.0.0.1:$p/metrics" | head -c ${MAX_PAGE_BYTES}`,
  ].join(" ");
}

const TYPES = new Set(["counter", "gauge", "histogram", "summary", "untyped"]);
/** Suffixes a histogram or summary family's samples carry beyond the family name. */
const FAMILY_SUFFIXES = ["_bucket", "_sum", "_count", "_total", "_created"];
const SAMPLE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(?:\s*[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\\n]|\\.)*"\s*,?)*\s*\})?\s+(\S+)(\s+-?\d+)?$/;
const LABEL = /\s*([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\\n]|\\.)*)"\s*(?:,|$)/y;
/** A sample value Prometheus parses: a float, ±Inf or NaN. */
const VALUE = /^(?:[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|[+-]?Inf|NaN)$/;

type Sample = { name: string; labels: [string, string][]; value: string; ts: string };

/** One sample line, label values still escaped; null for anything Prometheus would reject. */
function parseSample(line: string): Sample | null {
  const m = SAMPLE.exec(line);
  if (!m) return null;
  const [, name = "", braces = "{}", value = "", ts = ""] = m;
  const inner = braces.slice(1, -1);
  const labels: [string, string][] = [];
  LABEL.lastIndex = 0;
  while (inner.slice(LABEL.lastIndex).trim()) {
    const l = LABEL.exec(inner);
    if (!l?.[1] || labels.some(([k]) => k === l[1])) return null; // a missing comma or a repeated name
    labels.push([l[1], l[2] ?? ""]);
  }
  return VALUE.test(value) ? { name, labels, value, ts } : null;
}

export type Family = { help?: string; type?: string; samples: string[] };
export type Page = Map<string, Family>;

const escapeLabel = (v: string) => v.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");

/**
 * Adds one machine's page to `into`. Lines that are not valid exposition are dropped, and a label the
 * page already carries under one of `labels`' names becomes `exported_<name>` (as Prometheus renames
 * a conflicting target label), so one bad machine cannot break the page.
 */
export function addPage(into: Page, text: string, labels: Record<string, string>): void {
  const extra = Object.entries(labels).map(([k, v]) => `${k}="${escapeLabel(v)}"`);
  const lines = text.split("\n");
  if (!text.endsWith("\n")) lines.pop(); // a torn last line
  let current = "";
  const fam = (name: string) => {
    let f = into.get(name);
    if (!f) into.set(name, (f = { samples: [] }));
    return f;
  };
  for (const line of lines) {
    const meta = /^#\s+(HELP|TYPE)\s+([a-zA-Z_:][a-zA-Z0-9_:]*)\s*(.*)$/.exec(line);
    if (meta) {
      const [, kind, name = "", rest = ""] = meta;
      const f = fam(name);
      if (kind === "HELP") f.help ??= rest;
      else if (TYPES.has(rest)) {
        f.type ??= rest;
        current = name;
      }
      continue;
    }
    const s = parseSample(line);
    if (!s) continue;
    const owner = current && (s.name === current || FAMILY_SUFFIXES.some((x) => s.name === current + x)) ? current : s.name;
    const own = s.labels.map(([k, v]) => `${Object.hasOwn(labels, k) ? `exported_${k}` : k}="${v}"`);
    fam(owner).samples.push(`${s.name}{${[...extra, ...own].join(",")}} ${s.value}${s.ts}`);
  }
}

/** Renders a merged page in exposition format 0.0.4. */
export function render(page: Page): string {
  const out: string[] = [];
  for (const [name, f] of page) {
    if (!f.samples.length) continue;
    if (f.help !== undefined) out.push(`# HELP ${name} ${f.help}`);
    out.push(`# TYPE ${name} ${f.type ?? "untyped"}`);
    out.push(...f.samples);
  }
  return out.length ? `${out.join("\n")}\n` : "";
}

/** Sum of a counter's samples on one machine's page whose labels include every `where` pair (values as the page escapes them); null when it has none. */
export function counterSum(text: string, name: string, where: Record<string, string>): number | null {
  let sum: number | null = null;
  for (const line of text.split("\n")) {
    const s = parseSample(line);
    if (s?.name !== name || !Object.entries(where).every(([k, v]) => s.labels.some(([lk, lv]) => lk === k && lv === v))) continue;
    const v = Number(s.value);
    if (Number.isFinite(v)) sum = (sum ?? 0) + v;
  }
  return sum;
}

export type Reading = { at: number; tokens: number };

/**
 * Counter increase per second, as Prometheus's increase(): from the newest reading at least
 * `spanMs` older than the last one, to the last. A counter that falls restarted from 0
 * (gauntlet re-executed itself). Null until the readings span `spanMs`.
 */
export function ratePerS(r: Reading[], spanMs: number): number | null {
  const last = r.at(-1);
  if (!last) return null;
  const from = r.findLastIndex((x) => last.at - x.at >= spanMs);
  const start = r[from];
  if (!start) return null;
  let gained = 0;
  let prev = start.tokens;
  for (const x of r.slice(from + 1)) {
    gained += x.tokens >= prev ? x.tokens - prev : x.tokens;
    prev = x.tokens;
  }
  return gained / ((last.at - start.at) / 1000);
}

/**
 * `r` with one scrape's token total added. A failed scrape or a page without the counter (null)
 * empties it: a rate across that gap is unknown. A scrape that finished after a newer one is dropped,
 * so the readings stay in time order; readings `keepMs` older than this one go.
 */
export function addReading(r: Reading[], at: number, tokens: number | null, keepMs: number): Reading[] {
  if (tokens === null) return [];
  if ((r.at(-1)?.at ?? -Infinity) > at) return r;
  return [...r.filter((x) => at - x.at < keepMs), { at, tokens }];
}

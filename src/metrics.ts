/**
 * Fleet Prometheus page: each running gauntlet serves Prometheus text on the machine's loopback;
 * this reads it over `sortie ssh`, adds `machine` and `repo` labels, and merges every machine
 * into one page, grouped by metric family as the exposition format requires.
 */

/** gauntlet's scrape port (the OpenTelemetry Prometheus exporter default). */
export const GAUNTLET_METRICS_PORT = 9464;
/** Upper bound on one machine's page; a larger answer is cut and its torn last line dropped. */
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
/** curl's own deadline for the loopback request, in seconds. */
const SCRAPE_TIMEOUT_S = 5;

// shortcut: assumes the default port; a run that sets OTEL_EXPORTER_PROMETHEUS_PORT in its env file
// is not found. Read the port from ~/.sortie/<id>/env when someone needs that.
export const SCRAPE_SCRIPT = `curl -fsS --max-time ${SCRAPE_TIMEOUT_S} http://127.0.0.1:${GAUNTLET_METRICS_PORT}/metrics | head -c ${MAX_PAGE_BYTES}`;

const TYPES = new Set(["counter", "gauge", "histogram", "summary", "untyped"]);
/** Suffixes a histogram or summary family's samples carry beyond the family name. */
const FAMILY_SUFFIXES = ["_bucket", "_sum", "_count", "_total", "_created"];
const SAMPLE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(?:\s*[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\\n]|\\.)*"\s*,?)*\s*\})?\s+(\S+)(\s+-?\d+)?$/;

export type Family = { help?: string; type?: string; samples: string[] };
export type Page = Map<string, Family>;

const escapeLabel = (v: string) => v.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");

/** Adds one machine's page to `into`. Lines that are not valid exposition are dropped, so one bad machine cannot break the page. */
export function addPage(into: Page, text: string, labels: Record<string, string>): void {
  const extra = Object.entries(labels).map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(",");
  const lines = text.split("\n");
  if (!text.endsWith("\n")) lines.pop(); // cut by MAX_PAGE_BYTES or a dropped connection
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
    const m = SAMPLE.exec(line);
    if (!m) continue;
    const [, name = "", braces, value = "", ts] = m;
    const owner = current && (name === current || FAMILY_SUFFIXES.some((s) => name === current + s)) ? current : name;
    const inner = braces ? braces.slice(1, -1).trim().replace(/,$/, "") : "";
    fam(owner).samples.push(`${name}{${[extra, inner].filter(Boolean).join(",")}} ${value}${ts ?? ""}`);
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

/** Sum of every sample of a counter on one machine's page; null when the page has none. */
export function counterSum(text: string, name: string): number | null {
  let sum: number | null = null;
  for (const line of text.split("\n")) {
    const m = SAMPLE.exec(line);
    if (!m || m[1] !== name) continue;
    const v = Number(m[3]);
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

import { codepoint } from "../codepoint.ts";
import { defined } from "../defined.ts";
/**
 * Read each running gauntlet's loopback metrics over `sortie ssh`. Add `machine` and `repo`
 * labels and merge pages by metric family, as Prometheus exposition requires.
 */
import { otherSessionsRun } from "./gauntlet.ts";
import { escLabel } from "./promlabel.ts";
import { redact } from "./redact.ts";
import { requireSessionId } from "./session.ts";
import { replaceLoneSurrogates } from "./text.ts";

/** Gauntlet's scrape port when the run's env file sets none (the OpenTelemetry Prometheus exporter default). */
const GAUNTLET_METRICS_PORT = 9464;
/** Per-machine page limit. Oversized responses fail the scrape. */
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
/** Curl deadline for loopback requests, in seconds. */
const SCRAPE_TIMEOUT_S = 5;

/**
 * Use the last OTEL_EXPORTER_PROMETHEUS_PORT in ~/.sortie/<id>/env (exported to gauntlet)
 * or the default. POSIX sh (the machines' login shell may be dash, on a musl
 * image bash may be absent): no pipefail, no pipe into `head` — curl's own exit
 * is the script's, and `--max-filesize` rejects an oversized transfer whole
 * instead of truncating it into a silently partial page. BusyBox/musl images
 * often ship wget without curl, so fall back to it (capability probe, not an
 * OS check): wget has no size cap, so its leg fetches once to a temp file and
 * fails closed past the cap (and on wget's own failure) instead of truncating
 * into a silently partial page. The temp file names a template first: BSD
 * `mktemp` requires one (bare `mktemp` is a GNUism) and BusyBox accepts the
 * same `XXXXXXXX` form, so the templated call serves both — and where a
 * BusyBox `mktemp` rejects the template outright, the bare call the
 * templated form just failed on is still that host's one spelling, landed
 * only after the templated refusal. The wget temp cleanup traps `0`, not `EXIT`:
 * POSIX names the exit trap `0` and dash/BusyBox-sh ignore `EXIT`, leaking
 * the temp file on every scrape there (verified under dash). A CRLF env
 * file (written on Windows or a CRLF checkout) leaves a trailing CR on
 * the port value: `[[:blank:]]` does not match CR in POSIX/BSD sed
 * character classes, so the value would fall to the default port —
 * strip a trailing CR explicitly before the blank strip. A proxy set for the
 * login is skipped: it cannot reach this loopback. On a server with several
 * sessions the first gauntlet holds the port and the others run without a
 * page: a page whose run belongs to another session fails the scrape. So does a
 * port that only another user listens on; root may hold it for a container.
 */
export function scrapeScript(id: string): string {
  requireSessionId(id);
  // Keep the last setting in sed's hold space, including an empty override.
  return `p=$(sed -n -e '/^OTEL_EXPORTER_PROMETHEUS_PORT=/{' -e 's/^[^=]*=//' -e 's/\r$//' -e 's/[[:blank:]]//g' -e h -e '}' -e '$ {' -e x -e p -e '}' ~/.sortie/${id}/env 2>/dev/null); case $p in "" | *[!0-9]*) p=${GAUNTLET_METRICS_PORT} ;; esac; cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | LC_ALL=C awk -v h="$(printf ':%04X' "$p" 2>/dev/null)" -v me="$(id -u 2>/dev/null)" '$4=="0A"&&substr($2,length($2)-4)==h{if($8==me||$8==0)m=1;else o=1} END{exit (me!=""&&o&&!m)}'; if [ $? -eq 1 ]; then echo "scrape: port $p belongs to another user" >&2; exit 1; fi; o=$(if command -v curl >/dev/null 2>&1; then exec curl -fsS --noproxy '*' --max-time ${SCRAPE_TIMEOUT_S} --max-filesize ${MAX_PAGE_BYTES} "http://127.0.0.1:$p/metrics"; elif command -v wget >/dev/null 2>&1; then f=$(mktemp "\${TMPDIR:-/tmp}/scrape.XXXXXXXX" 2>/dev/null) || f=$(mktemp 2>/dev/null) || exit 1; trap 'rm -f "$f"' 0; http_proxy= wget -q -O "$f" -T ${SCRAPE_TIMEOUT_S} "http://127.0.0.1:$p/metrics" && [ "$(wc -c < "$f")" -le ${MAX_PAGE_BYTES} ] && cat "$f"; else echo "scrape: curl or wget required" >&2; exit 127; fi) || exit $?; r=$(printf '%s\\n' "$o" | sed -n 's/^target_info{.*gauntlet_run_id="\\([^"]*\\)".*/\\1/p' | head -n 1); f=$(LC_ALL=C ls ~/.local/state/gauntlet/runs/*/"$r.jsonl" 2>/dev/null | head -n 1); if [ -n "$f" ] && ${otherSessionsRun(id)}; then echo "scrape: port $p serves the gauntlet of another session" >&2; exit 1; fi; printf '%s\\n' "$o"`;
}

const TYPES = new Set(["counter", "gauge", "histogram", "summary", "untyped"]);
/** Suffixes a histogram or summary family's samples carry beyond the family name. */
const FAMILY_SUFFIXES = ["_bucket", "_sum", "_count", "_total", "_created"];
/**
 * Each run of spaces has exactly one owner: the label before it, or the brace or comma. Two
 * quantifiers on one run try every split of it, so one hostile metrics line with no closing
 * brace blocks the event loop.
 */
const SAMPLE_LABEL = `[a-zA-Z_][a-zA-Z0-9_]*[ \\t]*=[ \\t]*"(?:[^"\\\\\\n]|\\\\.)*"[ \\t]*`;
/** An OpenMetrics exemplar after the value (`x 5 # {trace_id="…"} 5`): gauntlet writes them on its 0.0.4 page, where
 * Prometheus rejects them, so both grammars match and drop it. It follows the value, so a `#` in a label is never one. */
const EXEMPLAR = "(?:[ \\t]+#[ \\t]*\\{.*)?";
const SAMPLE = new RegExp(`^([a-zA-Z_:][a-zA-Z0-9_:]*)(\\{[ \\t]*(?:${SAMPLE_LABEL}(?:,[ \\t]*${SAMPLE_LABEL})*(?:,[ \\t]*)?)?\\})?[ \\t]+(\\S+)([ \\t]+-?\\d+)?${EXEMPLAR}$`);
const LABEL = /\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*"((?:[^"\\\n]|\\.)*)"\s*(?:,|$)/y;
/** Prometheus sample value (float, ±Inf or NaN). The second `\d*` needs its dot: `\d+\.?\d*` splits a digit run every way (REDoS). */
const VALUE = /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[+-]?Inf|NaN)$/;
/** False for a number past float64 range (`1e999`): VALUE matches it, but Prometheus refuses the whole page over it. */
const inRange = (value: string): boolean => Number.isFinite(Number(value)) || value.endsWith("Inf") || value === "NaN";
/** `s`: a line terminator inside the text would stop `.*` short of `$`, and the spaces before it would be tried at every split (REDoS). */
const META_LINE = /^#\s+(HELP|TYPE)\s+([a-zA-Z_:][a-zA-Z0-9_:]*)\s*(.*)$/s;
/** A NAME starting at `pos` when the line opens with one; see fastSeries. Same language as SAMPLE's name (`[a-zA-Z_:][a-zA-Z0-9_:]*`: a colon is valid inside a name). */
const NAME_AT = /[a-zA-Z_:][a-zA-Z0-9_:]*/y;
/** A label name at `pos`; see fastSeries. */
const LABEL_NAME_AT = /[a-zA-Z_][a-zA-Z0-9_]*/y;
/**
 * Label values needing the full parseSample path (unescape+escapeLabel), not the verbatim scan.
 * A credential-shaped value (`--api-key=x`) also needs it: verbatim would leak past redact.
 * `\r` and NUL need it too: escapeLabel renders CR as the text `\r` and folds a literal NUL to `\`
 * (the unescape placeholder), so copying them verbatim would emit raw control bytes the
 * slow path never emits. So does ESC: redact drops escape sequences, which can also split a
 * credential word. The `-u` hint subsumes the attached `-uuser:pass` spelling.
 */
// eslint-disable-next-line no-control-regex -- match control bytes explicitly at the input boundary
const NEEDS_REESCAPE = /\\|\r|\x00|\x1b|\p{M}|[^\x00-\x7f]|token|secret|password|passwd|key|credential|authoriz|bearer|:\/\/|--user|(?<!\S)-u|gh[opusr]_|github_pat|sk-|xox[bpras]-|AKIA|ASIA/iu;
/** Numeric sample value plus optional integer timestamp, at `pos`; see fastSeries. */
const VALUE_AT = new RegExp(`([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?|[+-]?Inf|NaN)([ \\t]+-?\\d+)?${EXEMPLAR}$`, "y");
/** Prometheus sample timestamps are epoch milliseconds. A modern seconds-range
 * value (2001-09-09 to 2100 in seconds) would read as 1970 and be dropped as
 * ancient; a negative or far-future stamp is a skewed remote clock that must
 * not masquerade as fresh. Normalize only the unambiguous seconds and
 * microseconds windows to ms (a seconds-range value's ms form is >= 1e12, so a
 * re-parse never multiplies twice; a µs reading of the same instant sits past
 * the 2100 ms ceiling and would be dropped as far-future); drop the rest. A
 * nanosecond reading exceeds the safe-integer guard and drops with it. */
const TS_MAX_MS = 4102444800000; // 2100-01-01 in epoch ms
const TS_MAX_S = TS_MAX_MS / 1000; // the same ceiling in epoch seconds: the seconds window's bound
const TS_MS_MIN = 1000000000000; // smallest ms form of a seconds-window instant (2001-09-09): below it a value cannot be told from seconds past 2100
function promTs(ts: string): string {
  if (!ts) return "";
  const n = Number(ts.trim());
  if (!Number.isSafeInteger(n) || n < 0) return "";
  // The (TS_MAX_S, TS_MS_MIN) gap is the ambiguous window: seconds past 2100 and
  // milliseconds before 2001-09-09 share it, so neither reading is provable and
  // the stamp drops (kept, it rendered seconds-2101 as a 1970 ms instant).
  if (n > TS_MAX_S && n < TS_MS_MIN) return "";
  const ms = n >= 1e9 && n <= TS_MAX_S ? n * 1000
    : n > TS_MAX_MS && n <= TS_MAX_MS * 1000 ? Math.round(n / 1000)
    : n;
  return ms <= TS_MAX_MS ? ` ${ms}` : "";
}

/**
 * Fast path for the overwhelmingly common sample: plain-ASCII label values with no
 * escapes or combining marks, so unescapeLabel+escapeLabel is the identity on every
 * value and the series string can be built by scanning the line in place. Returns the
 * rendered series prefix (name and braces) plus value/timestamp, or null to fall back
 * to parseSample. The accepted language is SAMPLE's; a repeated label name or a
 * malformed tail returns null (the slow path decides).
 */
/**
 * `extraPrefix` is the pre-joined injected-label prefix (`machine="…",` …) or "" — joined
 * once per `addPage` instead of re-spreading and re-joining per sample line.
 */
function fastSeries(line: string, extraPrefix: string, conflict: ReadonlySet<string>): { series: string; value: string; ts: string } | null {
  NAME_AT.lastIndex = 0;
  const name = NAME_AT.exec(line)?.[0];
  if (!name) return null;
  let pos = NAME_AT.lastIndex;
  const own: string[] = [];
  const skipSep = (): void => { while (line[pos] === " " || line[pos] === "\t") pos++; };
  if (line[pos] === "{") {
    pos++;
    const seen = new Set<string>();
    // Rendered names seen, for the rename-collision check below: `own.some(startsWith)`
    // rescanned every rendered label per label (O(labels^2) string scans per sample).
    let renderedSeen: Set<string> | undefined;
    for (;;) {
      skipSep();
      if (line[pos] === "}") { pos++; break; }
      LABEL_NAME_AT.lastIndex = pos;
      const key = LABEL_NAME_AT.exec(line)?.[0];
      if (!key) return null;
      pos = LABEL_NAME_AT.lastIndex;
      skipSep();
      if (line[pos] !== "=") return null;
      pos++;
      skipSep();
      if (line[pos] !== '"') return null;
      const valStart = pos + 1;
      const valEnd = line.indexOf('"', valStart);
      if (valEnd < 0) return null;
      const val = line.slice(valStart, valEnd);
      if (seen.has(key) || key === "__name__" || NEEDS_REESCAPE.test(val) || isCredentialLabel(key)) return null;
      seen.add(key);
      // A page carrying both `machine` and its rename target `exported_machine` would render
      // the label twice, which Prometheus rejects (voiding the scrape): fall back so the slow
      // path drops the sample, like a repeated label name. `seen` holds raw names, so test
      // the rendered one (either order collides). Only a rename (`exported_` prefix) can
      // collide with a later raw name or vice versa, so the rendered-name set is built
      // lazily on the first rename; with no conflict no collision is possible.
      if (conflict.has(key)) {
        renderedSeen ??= new Set(own.map((o) => o.slice(0, o.indexOf("="))));
        const rendered = `exported_${key}`;
        if (renderedSeen.has(rendered)) return null;
        renderedSeen.add(rendered);
        own.push(`${rendered}="${val}"`);
      } else {
        if (renderedSeen?.has(key)) return null;
        renderedSeen?.add(key);
        own.push(`${key}="${val}"`);
      }
      pos = valEnd + 1;
      skipSep();
      if (line[pos] === ",") { pos++; continue; }
      if (line[pos] === "}") { pos++; break; }
      return null;
    }
  }
  // SAMPLE requires separator whitespace before the value: `x{a="1"}5` is no sample.
  const sepStart = pos;
  skipSep();
  if (pos === sepStart) return null;
  VALUE_AT.lastIndex = pos;
  const [, value, ts = ""] = VALUE_AT.exec(line) ?? [];
  if (value === undefined || !inRange(value)) return null;
  // The slow path always renders braces (`x{...}`), even with no labels at all.
  // The prefix carries its own trailing comma, so it joins only when own labels follow.
  const series = `${name}{${own.length ? `${extraPrefix}${own.join(",")}` : extraPrefix.replace(/,$/, "")}}`;
  return { series, value, ts: promTs(ts) };
}

type Sample = { name: string; labels: [string, string][]; value: string; ts: string };

/** One sample line, label values still escaped; null for anything Prometheus would reject. */
function parseSample(line: string): Sample | null {
  const m = SAMPLE.exec(line);
  if (!m) return null;
  const [, name = "", braces = "{}", value = "", ts = ""] = m;
  const inner = braces.slice(1, -1).trimEnd(); // once here: per label, it rescans the padding
  const labels: [string, string][] = [];
  const seen = new Set<string>();
  LABEL.lastIndex = 0;
  while (LABEL.lastIndex < inner.length) {
    const l = LABEL.exec(inner);
    // A missing comma, a repeated name, or a second metric name.
    if (!l?.[1] || seen.has(l[1]) || l[1] === "__name__") return null;
    seen.add(l[1]);
    labels.push([l[1], l[2] ?? ""]);
  }
  return VALUE.test(value) ? { name, labels, value, ts: promTs(ts) } : null;
}

type Family = { help?: string; type?: string; samples: string[]; seen?: Set<string> };
export type Page = Map<string, Family>;

const escapeLabel = (v: string) => escLabel(replaceLoneSurrogates(redact(v).normalize("NFC")));

// Label names that carry a credential value by definition (underscore-delimited parts, so a
// benign enum label like gauntlet_token_type survives): the value alone shows redact() no
// credential shape (`hunter2` reads as plain text), so a fleet page would ship it verbatim
// unless the name+value pair is redacted together. The part list mirrors redact's own
// credential words (plus authorization).
const CREDENTIAL_LABEL_PART = /^(?:token|secret|password|passwd|credential|authorization|api[-_]?key)$/i;
// gauntlet_token_type is a benign enum (output|thinking), not a credential carrier: a
// *_type label classifies its value, so it is exempt even when a part matches above.
const isCredentialLabel = (name: string): boolean =>
  !/type$/i.test(name) && (CREDENTIAL_LABEL_PART.test(name) || name.split("_").some((part) => CREDENTIAL_LABEL_PART.test(part)));

// escapeLabel for one own-page label: a credential-named label's value is redacted as the
// name="value" pair redact's JSON/colon shapes recognize, keeping name and quotes.
const escapeOwnLabel = (name: string, rawValue: string): string => {
  const clean = replaceLoneSurrogates(unescapeLabel(rawValue)).normalize("NFC");
  // A credential-named label carries its value as a credential by definition, whatever the
  // value reads as: replace it whole. (Redacting the name+value pair would keep a quoted or
  // spaced value's tail past redact's \S+ run; stripping to "[redacted]" loses nothing
  // a credential label legitimately publishes.)
  const value = isCredentialLabel(name) ? "[redacted]" : clean;
  return escapeLabel(value);
};

/** Undo exposition escaping so a value can fold to NFC as text: normalizing the escaped form would
 * compose an escape letter with a following combining mark, changing the value. A NUL placeholder
 * stands in for an escaped backslash while the other escapes resolve; a literal NUL in the source
 * value is indistinguishable from it, so it reads back as a backslash (exposition cannot carry a
 * literal NUL in a label value anyway: parseSample's label pattern accepts it, but no writer emits one). */
const unescapeLabel = (v: string): string => {
  // Plain values (no escape, no literal NUL) are their own unescape: skip the
  // five replaceAll scans. A literal NUL still takes the full path, where it
  // reads back as a backslash like the placeholder does.
  if (!v.includes("\\") && !v.includes("\u0000")) return v;
  return v
    .replaceAll("\\\\", "\u0000")
    .replaceAll('\\"', '"')
    .replaceAll("\\n", "\n")
    .replaceAll("\\r", "\r")
    .replaceAll("\u0000", "\\");
};

/**
 * Merge one machine's page into `into`. Drop invalid exposition lines and rename existing
 * labels that conflict with `labels` to `exported_<name>`, following Prometheus target-label
 * handling so one machine cannot invalidate the page.
 */
export function addPage(into: Page, text: string, labels: Record<string, string>, skipPrefix?: string): void {
  // Name order, not caller key order: the same label set spelled in any order
  // renders byte-identically, and the fast/slow paths share one ordering.
  const extra = Object.entries(labels).sort(([a], [b]) => codepoint(a, b)).map(([k, v]) => `${k}="${escapeLabel(v)}"`);
  // Pre-joined fast-path prefix (empty when no injected labels): `fastSeries` splices
  // this in per sample instead of re-spreading `extra` and re-joining every line.
  const extraPrefix = extra.length ? `${extra.join(",")},` : "";
  const conflict = new Set(Object.keys(labels));
  // A tail without "\n" is a torn last line and is dropped, as split+pop did.
  let current = "";
  const fam = (name: string) => {
    let f = into.get(name);
    if (!f) {
      f = { samples: [] };
      into.set(name, f);
    }
    return f;
  };
  for (let pos = 0, nl = text.indexOf("\n"); nl >= 0; pos = nl + 1, nl = text.indexOf("\n", pos)) {
    // A CRLF page (a writer on Windows, or a proxy that rewrites endings) leaves "\r" at the
    // line end: strip one trailing CR so the TYPE/sample grammars see the same line LF produced.
    const rawLine = text.slice(pos, nl);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line[0] === "#") {
      const meta = META_LINE.exec(line);
      if (meta) {
        const [, kind, name = "", rest = ""] = meta;
        if (skipPrefix && name.startsWith(skipPrefix)) {
          if (kind === "TYPE") current = "";
          continue;
        }
        const f = fam(name);
        // HELP text folds to NFC like label values (escapeLabel): two machines spelling the
        // same help NFD/NFC would otherwise render whichever spelling scraped first, making
        // the merged page order-dependent for text that does not disagree.
        // HELP/TYPE keep the lexicographically smallest spelling, never the first scraped:
        // machines disagreeing on a family's help or type must still render one canonical
        // page — scrape/`ls` completion order is scheduling, not data, so first-wins made
        // one seed replay two different fleet pages for the same sample set.
        if (kind === "HELP") {
          const help = replaceLoneSurrogates(rest).normalize("NFC");
          if (f.help === undefined || help < f.help) f.help = help;
        } else if (TYPES.has(rest)) {
          if (f.type === undefined || rest < f.type) f.type = rest;
          current = name;
        }
        continue;
      }
    }
    const fast = fastSeries(line, extraPrefix, conflict);
    if (fast) {
      const braceAt = fast.series.indexOf("{");
      const nm = braceAt >= 0 ? fast.series.slice(0, braceAt) : fast.series;
      const owner = current && (nm === current || FAMILY_SUFFIXES.some((x) => nm === current + x)) ? current : nm;
      if (skipPrefix && (nm.startsWith(skipPrefix) || owner.startsWith(skipPrefix))) continue;
      const f = fam(owner);
      f.seen ??= new Set();
      if (f.seen.has(fast.series)) continue;
      f.seen.add(fast.series);
      f.samples.push(`${fast.series} ${fast.value}${fast.ts}`);
      continue;
    }
    const s = parseSample(line);
    if (!s || !inRange(s.value)) continue;
    const owner = current && (s.name === current || FAMILY_SUFFIXES.some((x) => s.name === current + x)) ? current : s.name;
    if (skipPrefix && (s.name.startsWith(skipPrefix) || owner.startsWith(skipPrefix))) continue;
    // Own label values fold to NFC like the injected ones (escapeLabel): gauntlet pages are
    // UTF-8 text a writer may spell NFD, and Prometheus keys series by exact label bytes, so
    // one agent name in two spellings would otherwise stay two series for one identity. The
    // fold goes through unescape/escapeLabel: normalizing the still-escaped bytes would
    // compose an escape letter with a following combining mark and change the value.
    const own = s.labels.map(([k, v]) => `${Object.hasOwn(labels, k) ? `exported_${k}` : k}="${escapeOwnLabel(k, v)}"`);
    // Renaming a clashing label can collide with one the page already carries (`machine` next
    // to `exported_machine`): the rendered label would repeat, which Prometheus rejects
    // outright, so drop the sample like a repeated series instead of voiding the fleet page.
    const ownNames = new Set(s.labels.map(([k]) => (Object.hasOwn(labels, k) ? `exported_${k}` : k)));
    if (ownNames.size !== own.length) continue;
    const f = fam(owner);
    // One sample per series: a repeated name+labelset in the merged page is a duplicate
    // series, which Prometheus rejects outright — one broken page must not void the fleet
    // page (the same reason above keeps the smallest HELP/TYPE spelling). The series identity is the
    // rendered name and labelset, value and timestamp aside.
    const series = `${s.name}{${own.length ? `${extraPrefix}${own.join(",")}` : extraPrefix.replace(/,$/, "")}}`;
    f.seen ??= new Set();
    if (f.seen.has(series)) continue;
    f.seen.add(series);
    f.samples.push(`${series} ${s.value}${s.ts}`);
  }
}

/** Where a rendered sample's series ends: the value and timestamp after it hold no brace. */
const seriesEnd = (sample: string): number => sample.lastIndexOf("}");
const sampleSeries = (sample: string): string => sample.slice(0, seriesEnd(sample));
const sampleName = (sample: string): string => sample.slice(0, sample.indexOf("{"));

/** Families to render, by name. Pages can disagree on where a suffixed name belongs: `h_count` inside histogram `h` on one
 *  machine, a family of its own on another. Rendered apart, that name spans two groups and strict parsers refuse the page,
 *  so its family folds into the base that owns the suffix or already holds the name. */
function families(page: Page): Map<string, Family> {
  const out = new Map<string, Family>();
  const home = new Map<string, Family>(); // every name, a folded one mapped to its base
  // Read once per base: a page can fold a long chain (`h_sum`, `h_sum_sum`, …) into one large family.
  const held = new Map<Family, { names: Set<string>; series: Set<string> }>();
  const heldBy = (base: Family) => {
    let h = held.get(base);
    if (!h) {
      h = { names: new Set(base.samples.map(sampleName)), series: new Set(base.samples.map(sampleSeries)) };
      held.set(base, h);
      base.samples = [...base.samples]; // the page keeps its own list
    }
    return h;
  };
  // Code point order puts a base before its suffixed names.
  for (const name of [...page.keys()].sort(codepoint)) {
    const f = defined(page.get(name));
    if (!f.samples.length) continue;
    const suffix = FAMILY_SUFFIXES.find((x) => name.endsWith(x));
    const base = suffix && home.get(name.slice(0, -suffix.length));
    if (base && (((base.type === "histogram" || base.type === "summary") && /_(?:bucket|sum|count)$/.test(name))
      || heldBy(base).names.has(name))) {
      const { names, series } = heldBy(base);
      for (const s of f.samples) {
        if (series.has(sampleSeries(s))) continue; // a repeated series keeps the base's sample
        series.add(sampleSeries(s));
        names.add(sampleName(s));
        base.samples.push(s);
      }
      home.set(name, base);
    } else {
      const own = { ...f };
      out.set(name, own);
      home.set(name, own);
    }
  }
  return out;
}

/** The bound label of a histogram or summary sample: what precedes it, then its value. */
const BOUND: Record<string, RegExp> = {
  histogram: /^([^{]*\{(?:\w+="(?:[^"\\]|\\.)*",)*?)le="((?:[^"\\]|\\.)*)"/,
  summary: /^([^{]*\{(?:\w+="(?:[^"\\]|\\.)*",)*?)quantile="((?:[^"\\]|\\.)*)"/,
};

/** Samples in render order: by code point, except that the format wants buckets and quantiles by increasing number (code
 *  points put `+Inf` first). A bound that is no number drops its sample: strict parsers refuse the page over it. */
function sampleOrder({ type = "", samples }: Family): string[] {
  const label = BOUND[type];
  if (!label) return [...samples].sort(codepoint);
  const keyed: { s: string; rest: string; at: number }[] = [];
  for (const s of samples) {
    const [head = "", before = "", bound] = label.exec(s) ?? [];
    if (bound === undefined) {
      keyed.push({ s, rest: s, at: 0 });
    } else if (VALUE.test(bound) && inRange(bound)) {
      const at = Number(bound.replace("Inf", "Infinity"));
      keyed.push({ s, rest: before + s.slice(head.length, seriesEnd(s)), at: Number.isNaN(at) ? Infinity : at });
    }
  }
  return keyed.sort((a, b) => codepoint(a.rest, b.rest) || a.at - b.at || codepoint(a.s, b.s)).map((x) => x.s);
}

/** Renders a merged page in exposition format 0.0.4. Families and samples are sorted so the
 *  bytes are a pure function of the merged sample set: `addPage` insertion order follows the
 *  fleet's scrape/`ls` order, but HELP/TYPE keep the smallest spelling seen (see addPage), so
 *  a replay with the same inputs in a different order renders byte-identically even when
 *  machines disagree on HELP text or TYPE for one family. */
export function render(page: Page): string {
  const out: string[] = [];
  for (const [name, f] of families(page)) {
    const samples = sampleOrder(f);
    if (!samples.length) continue;
    // HELP defines two escapes, `\\` and `\n`: any other backslash doubles, or a strict parser refuses the page.
    if (f.help !== undefined) out.push(`# HELP ${name} ${replaceLoneSurrogates(redact(f.help)).replaceAll("\r", " ").replaceAll("\n", " ").replace(/\\([\\n]?)/g, (m, c) => (c ? m : "\\\\"))}`);
    out.push(`# TYPE ${name} ${f.type ?? "untyped"}`);
    for (const sample of samples) out.push(sample);
  }
  return out.length ? `${out.join("\n")}\n` : "";
}

/** Sum of a counter's samples on one machine's page whose labels include every `where` pair; null when it has none.
 *  Page values compare unescaped and NFC-folded, like addPage's label fold: a writer spelling
 *  a value NFD (or escaping it) is the same identity as the NFC `where` spelling. Both sides
 *  also drop lone surrogates (`replaceLoneSurrogates`, addPage's fold): a page decoded from
 *  UTF-8 carries U+FFFD where invalid bytes stood, so an uncleaned lone-surrogate `where`
 *  value could never match the page it names. */
export function counterSum(text: string, name: string, where: Record<string, string>): number | null {
  let sum: number | null = null;
  // Fold the `where` values once: the per-candidate test below used to re-fold
  // every `where` value for every matching label of every candidate line.
  const pairs = Object.entries(where).map((pair): [string, string] => [pair[0], replaceLoneSurrogates(pair[1]).normalize("NFC")]);
  // One forward pass, line by line: a per-candidate needle search rescans the page from every
  // candidate (two indexOf calls each), so a page dense in this counter costs O(candidates x page).
  // parseSample on a line only starts when the line opens with the name followed by `{` or space,
  // which also keeps a longer name ending in `name` from matching.
  const n = name.length;
  for (let pos = 0; pos < text.length; ) {
    const nl = text.indexOf("\n", pos);
    const end0 = nl < 0 ? text.length : nl;
    const end = end0 > pos && text[end0 - 1] === "\r" ? end0 - 1 : end0;
    if (text.startsWith(name, pos) && (text[pos + n] === "{" || text[pos + n] === " ")) {
      const s = parseSample(text.slice(pos, end));
      if (s && s.name === name && pairs.every(([k, v]) => s.labels.some(([lk, lv]) => lk === k && replaceLoneSurrogates(unescapeLabel(lv)).normalize("NFC") === v))) {
        const v = Number(s.value);
        // A counter is never negative or infinite: a page saying so has no usable total.
        if (!Number.isFinite(v) || v < 0) return null;
        sum = (sum ?? 0) + v;
        if (!Number.isFinite(sum)) return null;
      }
    }
    if (nl < 0) break;
    pos = nl + 1;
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
  if (!last || !Number.isFinite(spanMs) || spanMs <= 0) return null;
  if (!Number.isFinite(last.at) || !Number.isFinite(last.tokens) || last.tokens < 0) return null;
  const from = r.findLastIndex((x) => Number.isFinite(x.at) && Number.isFinite(x.tokens) && x.tokens >= 0 && last.at - x.at >= spanMs);
  const start = r[from];
  if (!start) return null;
  let gained = 0;
  let prev = start.tokens;
  for (let i = from + 1; i < r.length; i++) {
    const x = defined(r[i]);
    if (!Number.isFinite(x.at) || !Number.isFinite(x.tokens) || x.tokens < 0) return null;
    gained += x.tokens >= prev ? x.tokens - prev : x.tokens;
    if (!Number.isFinite(gained)) return null;
    prev = x.tokens;
  }
  const dtS = (last.at - start.at) / 1000;
  if (!(dtS > 0)) return null;
  const rate = gained / dtS;
  return Number.isFinite(rate) ? rate : null;
}

/**
 * `r` with one scrape's token total added. A failed scrape or a page without the counter (null)
 * empties it: a rate across that gap is unknown. A scrape that finished after a newer one is dropped,
 * so the readings stay in time order; readings `keepMs` older than this one go.
 */
export function addReading(r: Reading[], at: number, tokens: number | null, keepMs: number): Reading[] {
  if (tokens === null || !Number.isFinite(at) || !Number.isFinite(tokens) || tokens < 0) return [];
  if ((r.at(-1)?.at ?? -Infinity) > at) return r;
  if (!Number.isFinite(keepMs) || keepMs <= 0) return [{ at, tokens }];
  // A scrape stamped at the last reading's instant replaces it: keeping both leaves
  // two readings at one `at`, so `ratePerS` picks the later duplicate as its start
  // and silently drops the tokens gained before it.
  return [...r.filter((x) => Number.isFinite(x.at) && Number.isFinite(x.tokens) && at - x.at < keepMs && x.at !== at), { at, tokens }];
}

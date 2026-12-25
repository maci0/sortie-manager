import { codepoint } from "../codepoint.ts";
import { defined } from "../defined.ts";
/**
 * Read each running gauntlet's loopback metrics over `sortie ssh`. Add `machine` and `repo`
 * labels and merge pages by metric family, as Prometheus exposition requires.
 */
import { otherSessionsRun } from "./gauntlet.ts";
import { escLabel } from "./promlabel.ts";
import { mayHoldCredential, redact } from "./redact.ts";
import { requireSessionId } from "./session.ts";
import { replaceLoneSurrogates } from "./text.ts";

/** Gauntlet's scrape port when the run's env file sets none (the OpenTelemetry Prometheus exporter default). */
const GAUNTLET_METRICS_PORT = 9464;
/** Per-machine page limit. Oversized responses fail the scrape. */
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
/** Curl deadline for loopback requests, in seconds. */
const SCRAPE_TIMEOUT_S = 5;

/**
 * Scrape the port that the last OTEL_EXPORTER_PROMETHEUS_PORT in ~/.sortie/<id>/env sets
 * (exported to gauntlet), else the default. An env file with CRLF endings leaves a CR on the
 * value, which `[[:blank:]]` does not match, so it is stripped on its own. A proxy set for the
 * login is skipped: it cannot reach this loopback.
 *
 * A page is whole or the scrape fails, never cut short. curl's `--max-filesize` refuses an
 * oversized transfer, and its exit status is the script's: no pipe into `head`, since POSIX sh
 * has no pipefail. BusyBox images often ship wget without curl. wget has no size cap, so its
 * leg writes to a temp file and checks the size. `mktemp` gets a template first, which BSD
 * needs, and is called bare where that is refused. The cleanup traps `0`, which every POSIX
 * sh takes.
 *
 * On a server with several sessions the first gauntlet holds the port and the others run
 * without a page: a page whose run belongs to another session fails the scrape. So does a
 * port that only another user listens on; root may hold it for a container.
 */
export function scrapeScript(id: string): string {
  requireSessionId(id);
  const tcpAwk = `LC_ALL=C awk -v h="$(printf ':%04X' "$p" 2>/dev/null)" -v me="$(id -u 2>/dev/null)" '$4=="0A"&&substr($2,length($2)-4)==h{if($8==me||$8==0)m=1;else o=1} END{exit (me!=""&&o&&!m)}'`;
  // Keep the last setting in sed's hold space, including an empty override.
  return `p=$(sed -n -e '/^OTEL_EXPORTER_PROMETHEUS_PORT=/{' -e 's/^[^=]*=//' -e 's/\r$//' -e 's/[[:blank:]]//g' -e h -e '}' -e '$ {' -e x -e p -e '}' ~/.sortie/${id}/env 2>/dev/null); case $p in "" | *[!0-9]*) p=${GAUNTLET_METRICS_PORT} ;; esac; if [ -r /proc/net/tcp6 ]; then ${tcpAwk} /proc/net/tcp /proc/net/tcp6 2>/dev/null; elif [ -r /proc/net/tcp ]; then ${tcpAwk} /proc/net/tcp 2>/dev/null; else true; fi; if [ $? -eq 1 ]; then echo "scrape: port $p belongs to another user" >&2; exit 1; fi; o=$(if command -v curl >/dev/null 2>&1; then exec curl -fsS --noproxy '*' --max-time ${SCRAPE_TIMEOUT_S} --max-filesize ${MAX_PAGE_BYTES} "http://127.0.0.1:$p/metrics"; elif command -v wget >/dev/null 2>&1; then f=$(mktemp "\${TMPDIR:-/tmp}/scrape.XXXXXXXX" 2>/dev/null) || f=$(mktemp 2>/dev/null) || exit 1; trap 'rm -f "$f"' 0; http_proxy= wget -q -O "$f" -T ${SCRAPE_TIMEOUT_S} "http://127.0.0.1:$p/metrics" && [ "$(wc -c < "$f")" -le ${MAX_PAGE_BYTES} ] && cat "$f"; else echo "scrape: curl or wget required" >&2; exit 127; fi) || exit $?; r=$(printf '%s\\n' "$o" | sed -n '/^target_info{.*gauntlet_run_id="\\([^"]*\\)".*/{s/^target_info{.*gauntlet_run_id="\\([^"]*\\)".*/\\1/p;q;}'); f=$(LC_ALL=C ls ~/.local/state/gauntlet/runs/*/"$r.jsonl" 2>/dev/null | head -n 1); if [ -n "$f" ] && ${otherSessionsRun(id)}; then echo "scrape: port $p serves the gauntlet of another session" >&2; exit 1; fi; printf '%s\\n' "$o"`;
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
/**
 * Label values that fastSeries must not copy as they are but leave to parseSample and escapeLabel, as it does those that may hold
 * a credential: escapes and text that NFC can change. CR and NUL would go out as raw control bytes. ESC starts an escape sequence,
 * which redact drops and which can split a credential word.
 */
// eslint-disable-next-line no-control-regex -- match control bytes explicitly at the input boundary
const NEEDS_REESCAPE = /[\\\r\x00\x1b]|[^\x00-\x7f]/;
/** Numeric sample value plus optional integer timestamp, at `pos`; see fastSeries. */
const VALUE_AT = new RegExp(`([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?|[+-]?Inf|NaN)([ \\t]+-?\\d+)?${EXEMPLAR}$`, "y");
/** Prometheus sample timestamps are epoch milliseconds. A stamp in seconds (2001-09-09
 * to 2100) would read as 1970, and one in microseconds as far in the future: both are
 * converted to ms. A negative stamp, or any other in the far future (nanoseconds
 * included), is dropped, and the sample goes without one. */
const TS_MAX_MS = 4102444800000; // 2100-01-01 in epoch ms
const TS_MAX_S = TS_MAX_MS / 1000; // the same ceiling in epoch seconds: the seconds window's bound
const TS_MS_MIN = 1000000000000; // smallest ms form of a seconds-window instant (2001-09-09): below it a value cannot be told from seconds past 2100
function promTs(ts: string): string {
  if (!ts) return "";
  const n = Number(ts.trim());
  if (!Number.isSafeInteger(n) || n < 0) return "";
  // Seconds past 2100 and milliseconds before 2001-09-09 share this range: drop the stamp.
  if (n > TS_MAX_S && n < TS_MS_MIN) return "";
  const ms = n >= 1e9 && n <= TS_MAX_S ? n * 1000
    : n > TS_MAX_MS && n <= TS_MAX_MS * 1000 ? Math.round(n / 1000)
    : n;
  return ms <= TS_MAX_MS ? ` ${ms}` : "";
}

function isAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return false;
  return true;
}

function hasHighUnit(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) >= 0xd800) return true;
  return false;
}

const isNameStart = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 58;
const isNameCont = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 58;
const isLabelStart = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isLabelCont = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95;

function rangeEquals(text: string, s1: number, e1: number, s2: number, e2: number): boolean {
  const len = e1 - s1;
  if (len !== e2 - s2) return false;
  for (let i = 0; i < len; i++) {
    if (text.charCodeAt(s1 + i) !== text.charCodeAt(s2 + i)) return false;
  }
  return true;
}

function rangeEqualsStr(text: string, start: number, end: number, target: string): boolean {
  const len = end - start;
  if (len !== target.length) return false;
  for (let i = 0; i < len; i++) {
    if (text.charCodeAt(start + i) !== target.charCodeAt(i)) return false;
  }
  return true;
}

/** Match a plain non-negative ASCII integer or decimal covering `text[pos..end)`. Returns 0 on mismatch, 1 for safe uint (<=15 digits), 2 for general decimal/float. */
function matchPlainNumber(text: string, pos: number, end: number): number {
  if (pos >= end) return 0;
  let i = pos;
  let c = text.charCodeAt(i);
  if (c < 48 || c > 57) return 0;
  while (i < end && (c = text.charCodeAt(i)) >= 48 && c <= 57) i++;
  if (i === end) return i - pos <= 15 ? 1 : 2;
  if (c !== 46) return 0;
  i++;
  if (i === end) return 2;
  while (i < end && (c = text.charCodeAt(i)) >= 48 && c <= 57) i++;
  return i === end ? 2 : 0;
}

type LabelScan = { value: string; ts: string };

/**
 * Scans optional `{k="v",...}` labels and the trailing value (plus optional timestamp/exemplar)
 * in `text[pos..end]`. `onLabel(key, val)` returns `true` to keep scanning, `"skip"` for a clean
 * non-match, or `false` to fall back to `parseSample`. Returns `true` when matched (filling `out`),
 * `"skip"` for a clean non-match, or `false` to fall back.
 */
function scanLabels(
  text: string,
  pos: number,
  end: number,
  seenList: string[],
  onLabel: (key: string, val: string) => boolean | "skip",
  out: LabelScan,
): boolean | "skip" {
  let c: number;
  while (pos < end && ((c = text.charCodeAt(pos)) === 32 || c === 9)) pos++;
  if (pos < end && text.charCodeAt(pos) === 123) {
    pos++;
    seenList.length = 0;
    let seenSet: Set<string> | undefined;
    for (;;) {
      while (pos < end && ((c = text.charCodeAt(pos)) === 32 || c === 9)) pos++;
      if (pos < end && text.charCodeAt(pos) === 125) { pos++; break; }
      if (pos >= end || !isLabelStart(text.charCodeAt(pos))) return false;
      const keyStart = pos++;
      while (pos < end && isLabelCont(text.charCodeAt(pos))) pos++;
      const keyEnd = pos;
      while (pos < end && ((c = text.charCodeAt(pos)) === 32 || c === 9)) pos++;
      if (pos >= end || text.charCodeAt(pos) !== 61) return false;
      pos++;
      while (pos < end && ((c = text.charCodeAt(pos)) === 32 || c === 9)) pos++;
      if (pos >= end || text.charCodeAt(pos) !== 34) return false;
      const valStart = pos + 1;
      const valEnd = text.indexOf('"', valStart);
      if (valEnd < 0 || valEnd >= end) return false;
      if (keyEnd - keyStart === 8 && rangeEqualsStr(text, keyStart, keyEnd, "__name__")) return false;
      const key = text.slice(keyStart, keyEnd);
      const dup = seenSet ? seenSet.has(key) : seenList.includes(key);
      if (dup) return "skip";
      if (seenSet) seenSet.add(key);
      else {
        seenList.push(key);
        if (seenList.length === 8) seenSet = new Set(seenList);
      }
      const res = onLabel(key, text.slice(valStart, valEnd));
      if (res !== true) return res;
      pos = valEnd + 1;
      while (pos < end && ((c = text.charCodeAt(pos)) === 32 || c === 9)) pos++;
      if (pos < end && text.charCodeAt(pos) === 44) { pos++; continue; }
      if (pos < end && text.charCodeAt(pos) === 125) { pos++; break; }
      return false;
    }
  }
  // SAMPLE requires separator whitespace before the value: `x{a="1"}5` is no sample.
  const sepStart = pos;
  while (pos < end && ((c = text.charCodeAt(pos)) === 32 || c === 9)) pos++;
  if (pos === sepStart || pos >= end) return false;
  if (matchPlainNumber(text, pos, end) !== 0) {
    out.value = text.slice(pos, end);
    out.ts = "";
    return true;
  }
  let m: RegExpExecArray | null;
  if (end === text.length) {
    VALUE_AT.lastIndex = pos;
    m = VALUE_AT.exec(text);
  } else {
    VALUE_AT.lastIndex = 0;
    m = VALUE_AT.exec(text.slice(pos, end));
  }
  if (!m || m[1] === undefined) return false;
  out.value = m[1];
  out.ts = m[2] ?? "";
  return true;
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

type Family = { help?: string; type?: string; samples: string[]; seen?: Set<string>; hasHigh?: boolean };
export type Page = Map<string, Family>;

const normText = (v: string): string => (isAscii(v) ? v : replaceLoneSurrogates(v).normalize("NFC"));
const escapeLabel = (v: string) => {
  const r = redact(v);
  return escLabel(isAscii(r) ? r : replaceLoneSurrogates(r.normalize("NFC")));
};

// A label with one of these between the underscores of its name holds a credential. Its value alone
// (`hunter2`) shows redact() nothing.
const CREDENTIAL_LABEL = /(?:^|_)(?:token|secret|password|passwd|passphrase|credentials?|authorization|(?:api|access|private|auth)_?key)(?:_|$)/i;
// A `*_type` label classifies its value: gauntlet_token_type is `output` or `thinking`.
const isCredentialLabel = (name: string): boolean => !/type$/i.test(name) && CREDENTIAL_LABEL.test(name);

// escapeLabel for a label of the page itself.
const escapeOwnLabel = (name: string, rawValue: string): string => {
  const clean = normText(unescapeLabel(rawValue));
  // Replaced whole: redacting `name="value"` as text would keep the part after a space or quote.
  const value = isCredentialLabel(name) ? "[redacted]" : clean;
  return escapeLabel(value);
};

/** Undo exposition escaping before the NFC fold: normalizing the escaped form would compose an escape
 * letter with a following combining mark and change the value. NUL stands in for an escaped backslash
 * while the other escapes resolve, so a literal NUL reads back as a backslash; no writer emits one. */
const unescapeLabel = (v: string): string => {
  if (!v.includes("\\") && !v.includes("\u0000")) return v;
  return v
    .replaceAll("\\\\", "\u0000")
    .replaceAll('\\"', '"')
    .replaceAll("\\n", "\n")
    .replaceAll("\\r", "\r")
    .replaceAll("\u0000", "\\");
};

const familyOwner = (nm: string, current: string): string =>
  current && (nm === current || (nm.startsWith(current) && FAMILY_SUFFIXES.includes(nm.slice(current.length)))) ? current : nm;

/**
 * Merge one machine's page into `into`. Drop invalid exposition lines and rename existing
 * labels that conflict with `labels` to `exported_<name>`, following Prometheus target-label
 * handling so one machine cannot invalidate the page.
 */
export function addPage(into: Page, text: string, labels: Record<string, string>, skipPrefix?: string): void {
  // Name order: the page must not depend on the caller's key order.
  const extraKeys = Object.keys(labels).sort(codepoint);
  const extra = extraKeys.map((k) => `${k}="${escapeLabel(defined(labels[k]))}"`);
  const extraNoComma = extra.join(",");
  const extraPrefix = extraNoComma ? `${extraNoComma},` : "";
  const extraHigh = hasHighUnit(extraNoComma);
  const conflict = new Set(extraKeys);
  const ownBuf: string[] = [];
  const seenBuf: string[] = [];
  const seenStarts = new Int32Array(8);
  const seenEnds = new Int32Array(8);
  const credMemo = new Map<string, boolean>();
  const scanOut: LabelScan = { value: "", ts: "" };
  let renderedSeen: Set<string> | undefined;
  let lastOwner = "";
  let lastFam: Family | undefined;
  const onSeriesLabel = (key: string, val: string): boolean => {
    if (NEEDS_REESCAPE.test(val) || mayHoldCredential(val)) return false;
    let isCred = credMemo.get(key);
    if (isCred === undefined) {
      isCred = isCredentialLabel(key);
      credMemo.set(key, isCred);
    }
    if (isCred) return false;
    // A sample with both `machine` and its rename target `exported_machine` would render the
    // label twice, and Prometheus then refuses the page: leave it to the slow path, which drops
    // it. `seen` holds raw names, so the rendered names have their own set. Only a rename can
    // collide, so the set is built at the first one.
    if (conflict.has(key)) {
      renderedSeen ??= new Set(ownBuf.map((o) => o.slice(0, o.indexOf("="))));
      const rendered = `exported_${key}`;
      if (renderedSeen.has(rendered)) return false;
      renderedSeen.add(rendered);
      ownBuf.push(`${rendered}="${val}"`);
    } else {
      if (renderedSeen?.has(key)) return false;
      renderedSeen?.add(key);
      ownBuf.push(`${key}="${val}"`);
    }
    return true;
  };
  // A tail without "\n" is a torn last line and is dropped.
  let current = "";
  const fam = (name: string): Family => {
    if (name === lastOwner && lastFam) return lastFam;
    let f = into.get(name);
    if (!f) {
      f = { samples: [], hasHigh: false };
      into.set(name, f);
    }
    lastOwner = name;
    lastFam = f;
    return f;
  };
  const extraKeysLen = extraKeys.length;
  for (let pos = 0, nl = text.indexOf("\n"); nl >= 0; pos = nl + 1, nl = text.indexOf("\n", pos)) {
    const end = nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    if (pos >= end) continue;
    const c0 = text.charCodeAt(pos);
    if (c0 === 35) {
      const line = text.slice(pos, end);
      const meta = META_LINE.exec(line);
      if (meta) {
        const [, kind, name = "", rest = ""] = meta;
        if (skipPrefix && name.startsWith(skipPrefix)) {
          if (kind === "TYPE") current = "";
          continue;
        }
        const f = fam(name);
        // Machines can disagree on a family's HELP or TYPE. The smallest spelling wins, not the
        // first scraped, so the page does not depend on the order the scrapes finished in. HELP
        // folds to NFC first, as label values do.
        if (kind === "HELP") {
          const help = normText(rest);
          if (f.help === undefined || help < f.help) f.help = help;
        } else if (TYPES.has(rest)) {
          if (f.type === undefined || rest < f.type) f.type = rest;
          current = name;
        }
        continue;
      }
    }
    if (isNameStart(c0)) {
      let nameEnd = pos + 1;
      while (nameEnd < end && isNameCont(text.charCodeAt(nameEnd))) nameEnd++;
      // Ultra-fast canonical path: name{k="v",...} <number>
      // No spaces inside braces, no trailing comma, <=8 labels, no conflicts, no escapes/non-ASCII,
      // and a single REDACT_HINT test on the label slice instead of one per label value.
      if (nameEnd < end && text.charCodeAt(nameEnd) === 123) {
        let p = nameEnd + 1;
        const innerStart = p;
        let seenCount = 0;
        let ok = true;
        let dup = false;
        let innerEnd = p;
        if (p < end && text.charCodeAt(p) === 125) {
          innerEnd = p;
          p++;
        } else {
          for (;;) {
            if (p >= end || !isLabelStart(text.charCodeAt(p)) || seenCount >= 8) { ok = false; break; }
            const ks = p++;
            while (p < end && isLabelCont(text.charCodeAt(p))) p++;
            const ke = p;
            if (p >= end || text.charCodeAt(p) !== 61) { ok = false; break; }
            p++;
            if (p >= end || text.charCodeAt(p) !== 34) { ok = false; break; }
            if (ke - ks === 8 && rangeEqualsStr(text, ks, ke, "__name__")) { ok = false; break; }
            for (let k = 0; k < extraKeysLen; k++) {
              if (rangeEqualsStr(text, ks, ke, defined(extraKeys[k]))) { ok = false; break; }
            }
            if (!ok) break;
            for (let j = 0; j < seenCount; j++) {
              if (rangeEquals(text, ks, ke, seenStarts[j] ?? 0, seenEnds[j] ?? 0)) { dup = true; break; }
            }
            if (dup) break;
            seenStarts[seenCount] = ks;
            seenEnds[seenCount] = ke;
            seenCount++;
            p++;
            while (p < end) {
              const vc = text.charCodeAt(p);
              if (vc === 34) break;
              if (vc === 0 || vc === 10 || vc === 13 || vc === 27 || vc === 92 || vc >= 128) { ok = false; break; }
              p++;
            }
            if (!ok || p >= end) { ok = false; break; }
            p++; // skip closing '"'
            if (p < end && text.charCodeAt(p) === 44) { p++; continue; }
            if (p < end && text.charCodeAt(p) === 125) { innerEnd = p; p++; break; }
            ok = false;
            break;
          }
        }
        if (dup) continue;
        if (ok && p < end) {
          const sepStart = p;
          let sc: number;
          while (p < end && ((sc = text.charCodeAt(p)) === 32 || sc === 9)) p++;
          if (p > sepStart && p < end) {
            const numKind = matchPlainNumber(text, p, end);
            if (numKind !== 0) {
              const inner = innerEnd > innerStart ? text.slice(innerStart, innerEnd) : "";
              if (!inner || !mayHoldCredential(inner)) {
                const value = text.slice(p, end);
                if (numKind === 1 || inRange(value)) {
                  const fastName = text.slice(pos, nameEnd);
                  const owner = familyOwner(fastName, current);
                  if (skipPrefix && (fastName.startsWith(skipPrefix) || owner.startsWith(skipPrefix))) continue;
                  const series = inner ? `${fastName}{${extraPrefix}${inner}}` : `${fastName}{${extraNoComma}}`;
                  const f = fam(owner);
                  const seen = (f.seen ??= new Set());
                  const prevSize = seen.size;
                  seen.add(series);
                  if (seen.size === prevSize) continue;
                  if (extraHigh) f.hasHigh = true;
                  f.samples.push(`${series} ${value}`);
                  continue;
                }
              }
            }
          }
        }
      }
      const fastName = text.slice(pos, nameEnd);
      ownBuf.length = 0;
      renderedSeen = undefined;
      if (scanLabels(text, nameEnd, end, seenBuf, onSeriesLabel, scanOut) === true && inRange(scanOut.value)) {
        const owner = familyOwner(fastName, current);
        if (skipPrefix && (fastName.startsWith(skipPrefix) || owner.startsWith(skipPrefix))) continue;
        // Braces even with no labels at all, as the slow path renders them.
        const series = `${fastName}{${ownBuf.length ? `${extraPrefix}${ownBuf.join(",")}` : extraNoComma}}`;
        const f = fam(owner);
        const seen = (f.seen ??= new Set());
        const prevSize = seen.size;
        seen.add(series);
        if (seen.size === prevSize) continue;
        if (extraHigh) f.hasHigh = true;
        f.samples.push(`${series} ${scanOut.value}${promTs(scanOut.ts)}`);
        continue;
      }
    }
    const line = text.slice(pos, end);
    const s = parseSample(line);
    if (!s || !inRange(s.value)) continue;
    const owner = familyOwner(s.name, current);
    if (skipPrefix && (s.name.startsWith(skipPrefix) || owner.startsWith(skipPrefix))) continue;
    // A renamed label can collide with one the sample already carries (`machine` next to
    // `exported_machine`). Check before escaping values: Prometheus refuses a repeated label.
    const renderedNames = s.labels.map(([k]) => (Object.hasOwn(labels, k) ? `exported_${k}` : k));
    if (renderedNames.length > 1 && new Set(renderedNames).size !== renderedNames.length) continue;
    // Label values fold to NFC: Prometheus keys series by exact label bytes, so one agent name
    // spelled NFC and NFD would be two series.
    const own = s.labels.map(([k, v], i) => `${defined(renderedNames[i])}="${escapeOwnLabel(k, v)}"`);
    const f = fam(owner);
    // One sample per series, that is per rendered name and labels: Prometheus refuses a page
    // with a duplicate.
    const series = `${s.name}{${own.length ? `${extraPrefix}${own.join(",")}` : extraNoComma}}`;
    const seen = (f.seen ??= new Set());
    const prevSize = seen.size;
    seen.add(series);
    if (seen.size === prevSize) continue;
    if (hasHighUnit(series) || hasHighUnit(s.value)) f.hasHigh = true;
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
      if (base.hasHigh === false && f.hasHigh !== false) base.hasHigh = true;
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

const codeUnitOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Samples in render order: by code point, except that the format wants buckets and quantiles by increasing number (code
 *  points put `+Inf` first). A bound that is no number drops its sample: strict parsers refuse the page over it. */
function sampleOrder({ type = "", samples, hasHigh }: Family): string[] {
  const label = BOUND[type];
  // When every code unit is < 0xD800, UTF-16 code-unit order equals Unicode code-point order.
  const cmp = hasHigh === false ? codeUnitOrder : codepoint;
  if (!label) return hasHigh === false ? [...samples].sort() : [...samples].sort(codepoint);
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
  return keyed.sort((a, b) => cmp(a.rest, b.rest) || a.at - b.at || cmp(a.s, b.s)).map((x) => x.s);
}

/** Renders a merged page in exposition format 0.0.4. Families and samples are sorted, so the
 *  same samples give the same bytes whatever order their pages were added in. */
export function render(page: Page): string {
  const out: string[] = [];
  for (const [name, f] of families(page)) {
    const samples = sampleOrder(f);
    if (!samples.length) continue;
    // HELP defines two escapes, `\\` and `\n`: any other backslash doubles, or a strict parser refuses the page.
    if (f.help !== undefined) out.push(`# HELP ${name} ${replaceLoneSurrogates(redact(f.help)).replaceAll("\r", " ").replaceAll("\n", " ").replace(/\\([\\n]?)/g, (m, c) => (c ? m : "\\\\"))}`);
    out.push(`# TYPE ${name} ${f.type ?? "untyped"}`);
    out.push(samples.join("\n"));
  }
  return out.length ? `${out.join("\n")}\n` : "";
}

/** Sum of a counter's samples on one machine's page whose labels include every `where` pair; null when it has none.
 *  Both sides compare as addPage folds them: unescaped, in NFC, and with U+FFFD for a lone surrogate,
 *  which is what a page decoded from UTF-8 has in its place. */
export function counterSum(text: string, name: string, where: Record<string, string>): number | null {
  let sum: number | null = null;
  const whereEntries = Object.entries(where);
  const whereMap = whereEntries.length ? new Map(whereEntries.map(([k, v]) => [k, normText(v)])) : null;
  const whereSize = whereMap ? whereMap.size : 0;
  const seenBuf: string[] = [];
  const scanOut: LabelScan = { value: "", ts: "" };
  let hits = 0;
  let mismatch = false;
  const onCounterLabel = (key: string, val: string): boolean => {
    if (val.includes("\\") || val.includes("\u0000")) return false;
    if (whereMap && !mismatch) {
      const want = whereMap.get(key);
      if (want !== undefined) {
        if (val !== want && (isAscii(val) || normText(val) !== want)) mismatch = true;
        else hits++;
      }
    }
    return true;
  };
  // One forward pass. Only a line that opens with the name and then `{`, a space, or a tab is parsed.
  const n = name.length;
  const firstCode = n > 0 ? name.charCodeAt(0) : -1;
  const textLen = text.length;
  for (let pos = 0; pos < textLen; ) {
    const nl = text.indexOf("\n", pos);
    const end0 = nl < 0 ? textLen : nl;
    if (pos + n < end0 && text.charCodeAt(pos) === firstCode) {
      const end = end0 > pos && text.charCodeAt(end0 - 1) === 13 ? end0 - 1 : end0;
      if (pos + n < end) {
        const sep = text.charCodeAt(pos + n);
        if ((sep === 123 || sep === 32 || sep === 9) && text.startsWith(name, pos)) {
          hits = 0;
          mismatch = false;
          const res = scanLabels(text, pos + n, end, seenBuf, onCounterLabel, scanOut);
          let matchedValue: string | null = null;
          if (res === true) {
            if (!mismatch && (!whereMap || hits === whereSize)) matchedValue = scanOut.value;
          } else if (res === false) {
            const s = parseSample(text.slice(pos, end));
            if (s && s.name === name) {
              let matched = true;
              if (whereMap) {
                let sHits = 0;
                for (let i = 0; i < s.labels.length; i++) {
                  const [lk, lv] = defined(s.labels[i]);
                  const want = whereMap.get(lk);
                  if (want === undefined) continue;
                  if (normText(unescapeLabel(lv)) !== want) { matched = false; break; }
                  sHits++;
                  if (sHits === whereSize) break;
                }
                if (matched && sHits !== whereSize) matched = false;
              }
              if (matched) matchedValue = s.value;
            }
          }
          if (matchedValue !== null) {
            const v = Number(matchedValue);
            // A counter is never negative or infinite: a page saying so has no usable total.
            if (!Number.isFinite(v) || v < 0) return null;
            sum = (sum ?? 0) + v;
            if (!Number.isFinite(sum)) return null;
          }
        }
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
  // A scrape stamped at the last reading's instant replaces it: with two readings at one `at`,
  // `ratePerS` would start from the later one and lose the tokens gained before it.
  return [...r.filter((x) => Number.isFinite(x.at) && Number.isFinite(x.tokens) && at - x.at < keepMs && x.at !== at), { at, tokens }];
}

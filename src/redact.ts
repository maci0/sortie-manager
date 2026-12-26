/** Credential redaction for remote/log strings (`redact`) and parsed JSON (`redactDeep`). Leaf kept free of `probes.ts`. */
import { defined } from "../defined.ts";
import { headChars, tailChars } from "./text.ts";

/** Credential name tokens (`_PASS`/`_PWD` uppercase suffix only; excludes `n_pass`, `TESTS_PASSED`, `PWD`, numeric/bool flags, `OLD_PWD=/...`, `tokenizer`, `keyboard`, `ssh-keygen`, `KeyError`). */
const NAME = String.raw`token(?!iz)|secret|password|passwd|passphrase|(?-i:(?<=[A-Z0-9]_)(?:PASS(?!\s*[:=]\s*["']?(?:\d{1,3}|yes|no|ok|true|false)(?:[\s"',;)]|$))|PWD(?!\s*[:=]\s*["']?/(?:Users|[a-z]{3,})(?:[/\s"',;)]|$)))(?![A-Z]))|key(?!board|error|(?<=ssh-key)gen\b)|credential`;
/** `NAME` for a `name: value`. sortie writes the cause of an error behind these three (`deploy key: permission denied`). */
const COLON_NAME = NAME.replace("key(", "(?<!(?:deploy|boot gate|ssh-agent) )key(");
/** curl's short flags without a value: they may stand in front of `-u` in one word (`-sSu me:x`). */
const CURL_FLAGS = "[#0-46afgGiIjJkLlnNOpqRsSvZ]{0,16}";

/** Unquoted value stopping at whitespace or escaped `\n` preceding another credential header/name. */
const WORD = String.raw`(?:[^\s\\]+|\\(?!n(?:(?:[\w-]{1,64}-)?Authorization\s*:|[\w-]{0,64}(?:${NAME})[\w-]{0,64}\s*[:=]>?)\s*\S))+`;
/** Single-quoted shell value, including nested `'\''` (bash/zsh/git) and `'"'"'` (BusyBox/shlex). */
const SHELL_QUOTED = String.raw`'\\''(?:[^'\n]|'(?!\\''))*(?:'\\''|$)|'"'"'(?:[^'\n]|'(?!"'"'))*(?:'"'"'|$)|'(?:[^'\n]|'(?:\\'|"'")')*(?:'|$)`;
/** Excludes nested maps (`{'credentials': {'password': ...}}`), `=>`, sortie error phrases after "token:", `KEY=VALUE` hints, and next-line keys when this line has no value. */
const NOT_INNER = String.raw`(?!(?<==)>|set [A-Z]|exit status \d|signal: |context (?:deadline exceeded|canceled)|exec: \\*"|no GitHub token|\w{1,64} is unset or empty|VALUE(?=[,)]?(?:\s|$))|(?:[[{(]+|(?<=[\r\n][ \t]{0,64})(?:- )?)\\*["']?[\w.-]{0,64}(?:${NAME})[\w-]{0,64}(?:\\*["'])?\s*[:=](?!=(?:\s|$))>?\s*\S)`;
/** A YAML block (`password: |`): the value is the deeper lines below it. */
const SECRET_BLOCK = new RegExp(String.raw`^(([ \t]{0,64})(?:- )?["']?[\w.-]{0,64}(?:${NAME})[\w-]{0,64}["']?:[ \t]{0,8}[|>][-+\d]{0,2}[ \t]{0,8}\r?\n)(?:(?:\2[ \t]+\S[^\n]*|[ \t]*)\n)*\2[ \t]+\S[^\n]*`, "gim");

/**
 * Credential flags (`--auth-token X`, `--api-key=X`, `/:_authToken x`): tries `=`/`:`/`=>` before whitespace,
 * handles line-continuation `\` and leading `Bearer`, ignores boolean flags before another flag.
 * All patterns bound prefix/suffix runs to `{0,64}` and anchor at the credential word or `://` to prevent
 * quadratic backtracking. Unclosed quotes redact to end-of-string.
 */
const SECRET_FLAG = new RegExp(String.raw`(?<=-[\w-]{0,64}|/:_(?:auth)?)((?:${NAME})[\w-]{0,64}?)(\s*(?:={1,3}>?|:=?)\s*|\s+(?!--?[\w-]{0,64}?(?:${NAME})[\w-]{0,64}[\s=:])(?:\\\s+(?!-))?)(?!Bearer[ \t]*[\r\n])(?:Bearer[ \t]+)?(\[redacted\]|"(?:[^"\\\n]|\\.)*(?:"|\\?$)|${SHELL_QUOTED}|\\+"[^"\n]*(?:"|$)|${WORD})`, "gi");
/** Assignments (`TOKEN=x`, `"password"=>"x"`, `environ["TOKEN"] = "x"`, PHP/bash `[password]=x`, `Secret ID = x`). */
const SECRET_ASSIGN = new RegExp(String.raw`((?:secret id|${NAME})[\w-]{0,64}?(?:\\*["']\]?|\](?=\s*=>|="|(?<=\[[\w-]{1,200}\])=[^\s=]))?\s*={1,3}>?\s*)(?!Bearer[ \t]*[\r\n])${NOT_INNER}(?:Bearer[ \t]+)?(\[redacted\]|"(?:[^"\\\n]|\\.)*(?:"|\\?$)|${SHELL_QUOTED}|\\+"[^"\n]*(?:"|$)|${WORD})`, "gi");
/** Two-token quoted argv flag+value (`['--token', 'x y']`, `["--api-key","x"]`, `"--token" "x"`); skips if next arg starts with `-`. */
const SECRET_QUOTED_FLAG = new RegExp(String.raw`(?<=["']--?[\w-]{0,64}|/:_(?:auth)?)((?:${NAME})[\w-]{0,64}(\\*)["'],?\s*(\2["']))(?!-)(?:(?!\3)(?:\\.|[^\n]))+`, "gi");
/** An assignment that is one word of such a list: `"env":["TOKEN=x y","A=1"]`. The value ends at the word's own quote. */
const SECRET_QUOTED_ASSIGN = new RegExp(String.raw`(?<=[[,]\s{0,8})(\\*["'])([\w.-]{0,64}(?:${NAME})[\w-]{0,64}=)(?:(?!\1)(?:\\.|[^\n\\]))+(?=\1\s*[,\]])`, "gi");
/** A quoted `curl -u` password: a word of such a list (`['curl', '-u', 'me:x y']`, `"--user=me:x"`), or as a shell prints it (`-u 'me:x y'`). */
const SECRET_QUOTED_USER = new RegExp(String.raw`(?<!\\)(\\*["'])((?:--(?:proxy-)?user=|-${CURL_FLAGS}[uU]|(?<=(?:^|[\s"'])(?:-${CURL_FLAGS}[uU]|--(?:proxy-)?user)(?:\\*["'],?\s*|=|\s*)\\*["']))[^\s:"'\\]+:)(?=\S)(?:(?!\1)(?:\\.|[^\n])|'\\''|'"'"')+`, "g");
/** `Authorization: <scheme> <value>` (Go maps, `OTEL_EXPORTER_OTLP_HEADERS`, after escaped `\r\n`); shares scheme list with `SECRET_BARE_HEADER`. */
const SECRET_HEADER = new RegExp(String.raw`(?:\b|(?<=\\[nrt]))(Authorization(?:\s*:\s*\[?(?:Bearer|Basic|Token|ApiKey|Key|Bot|Negotiate)(?:\s+|%20)|=(?:Bearer|Basic|Token|ApiKey|Key|Bot|Negotiate)(?:[ \t]+|%20)))(\[redacted\]|"(?:[^"\\\n]|\\.)*(?:"|\\?$)|'[^'\n]*(?:'|$)|${WORD})`, "gi");
/** Quoted `Authorization` key+value (Python dicts, JSON arrays/strings, `headers["Authorization"] = ...`). */
const SECRET_QUOTED_HEADER = /(Authorization(\\*["'])\]?\s*(?::|={1,3}>?)\s*(?:\[\s*)?\2)(?:(?!\2)(?:\\.|[^\n]))+/gi;
/** `Authorization: <value>` with no scheme word. */
const SECRET_BARE_HEADER = new RegExp(String.raw`(?:\b|(?<=\\[nrt]))(Authorization\s*:\s*)(?!\[?(?:Bearer|Basic|Token|ApiKey|Key|Bot|Negotiate)(?:\s+|%20|$))(\[redacted\]|"(?:[^"\\\n]|\\.)*(?:"|\\?$)|'[^'\n]*(?:'|$)|${WORD})`, "gi");
/** `name: value` (YAML, Python dicts, escaped JSON, `nomad job plan` `Env[TOKEN]: "x" => "y"`); skips JSON numbers/bools/null (handled by `SECRET_JSON_NUMBER`). */
const SECRET_COLON = new RegExp(String.raw`((?![\w-]{0,80}\\*["']\s*:\s*(?:-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|true|false|null)(?=\s|[}\]](?!\w)|,(?:[\s"'\\]|$)|$))(?:${COLON_NAME})[\w-]{0,64}?(?:\\*["']|\](?=:\s+"))?\s*:=?\s*)(?!Bearer[ \t]*[\r\n])${NOT_INNER}(?:Bearer[ \t]+)?(\[redacted\]|"(?:[^"\\]|\\[^])*"(?: => "(?:[^"\\\n]|\\.)*"?)?|"(?:[^"\\\n]|\\.)*\\?$|${SHELL_QUOTED}|\\+"[^"\n]*(?:"|$)|${WORD})`, "gi");
/** JSON numeric secret (`{"password": 123456}`); preserves plural `tokens*` counts. */
const SECRET_JSON_NUMBER = new RegExp(String.raw`((?!tokens)(?:${NAME})[\w-]{0,64}?\\*["']\s*:\s*)-?\d+(?:\.\d+)?(?:e[+-]?\d+)?(?=\s|[}\]](?!\w)|,(?:[\s"'\\]|$)|$)`, "gi");
/** A bare `Bearer <value>` with no header name in front of it, or after a written-out line break. */
const SECRET_BEARER = new RegExp(String.raw`(?:\b|(?<=\\[nrt]))(Bearer\s+)(\[redacted\]|"(?:[^"\\\n]|\\.)*(?:"|\\?$)|'[^'\n]*(?:'|$)|${WORD})`, "gi");
/** Password in a URL authority (`scheme://user:pass@host`, `redis://:pass@host`): the password is the only credential-shaped part. It runs to the last `@` before the path, as URL parsers read it, but never past a quote or comma into a second `@` elsewhere on the line. */
const SECRET_URL_PASSWORD = /([\w+.-]:\/\/[^/\s:@]*:)([^/\s@]+(?:@[^/\s@"',]*)*)(@)/g;
/** `curl -u user:pass` and its other spellings (`-uuser:pass`, `-sSu user:pass`, `--user user:pass`, `--proxy-user`): only the password half is a credential. */
const SECRET_CURL_USER = new RegExp(String.raw`(^|\s)((?:--(?:proxy-)?user(?:=|\s+)|-${CURL_FLAGS}[uU]\s*)(?:\\\s+)?)([^\s:]+):(?:\[redacted\]|\S+)`, "g");
/** JSON string secret fields (`{"password":"x"}`, `{"Authorization":"Bearer x"}`); runs before unquoted patterns. */
const SECRET_JSON = new RegExp(String.raw`("(?:[\w-]{0,64}?(?:${NAME}|authorization)[\w-]{0,64}?)"\s*:\s*")(?:(?:[^"\\]|\\.)*(")|(?:[^"\\\n]|\\.)*\\?$)`, "gi");
/** Unlabeled token prefixes (GitHub incl. dotted `ghs_APPID_JWT`, OpenAI, Slack, AWS, xAI, Tailscale, Google, GitLab, npm, HF; also after escaped `\n`/`\r`/`\t`). */
const SECRET_BARE = /(?:(?:\b|(?<=\\[nrt]))(?:(?:gh[opusr]|github_pat)_[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*|sk-(?:proj-)?[A-Za-z0-9_-]{32,}|xox[bpras]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xai-[A-Za-z0-9]{20,}|tskey-[A-Za-z0-9-]{16,}|AIza[A-Za-z0-9_-]{35}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}|hf_[A-Za-z0-9]{30,}))/g;
/** The first and the last line of a private key. */
const KEY_BEGIN = "-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----";
const KEY_END = "-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----";
/** PEM private keys (complete up to 16,384 chars, truncated bodies, or single-line dumps); leaves bare BEGIN mentions alone. */
const SECRET_PRIVATE_KEY = new RegExp(
  String.raw`${KEY_BEGIN}(?:(?:(?!-----BEGIN )[^]){0,16384}?${KEY_END}|(?:(?:[ \t]*[A-Za-z0-9+/=]{16,})+(?:[ \t]+[A-Za-z0-9+/=]+(?=["']?\s*$))?)?` +
  String.raw`(?:[ \t]*(?:\\+[nr]|[\r\n])+[ \t]*(?:(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset): [^\r\n\\]*|[A-Za-z0-9+/=]+)(?=[ \t]*(?:\\+[nr]|[\r\n"']|$))` +
  String.raw`|[\r\n]+[^\r\n]{0,63}?[\s|:>"'][A-Za-z0-9+/=]{40,}(?=[ \t]*(?:[\r\n"']|$)))*)`, "g");
/** The last line of a key, and lines of its body above it, where the text starts within the key. */
const KEY_END_LINE = new RegExp(KEY_END);
const KEY_BODY_LINE = /(?:^|[\s|:>"'])[A-Za-z0-9+/=]{40,}\s*$/;
const KEY_LAST_BODY_LINE = /(?:^|[\s|:>"'])[A-Za-z0-9+/=]+\s*$/;

/** Fast prefilter: must match a superset of every secret pattern above (incl. all `SECRET_BARE` prefixes and `-u`). */
const REDACT_HINT = new RegExp(String.raw`token|secret|passw|passphrase|_pass|_pwd|key|credential|authoriz|bearer|://|--(?:proxy-)?user|gh[opusr]_|github_pat|sk-|xox[bpras]-|AKIA|ASIA|xai-|AIza|glpat-|npm_|hf_|(?<![^\s"'])-${CURL_FLAGS}u`, "i");

/** Per-line ESC slice passed to `Bun.stripANSI` (avoids unterminated OSC eating whole text or 8-bit U+0090/U+009B stripping non-ESC lines). */
// eslint-disable-next-line no-control-regex -- match the escape character explicitly
const FROM_ESCAPE = /\x1b[^\n]*/g;
/** Shift-out and shift-in: `tput sgr0` in tmux, screen and on the Linux console is `ESC [ m` and a shift-in, which `Bun.stripANSI` leaves. */
// eslint-disable-next-line no-control-regex -- match the two characters explicitly
const SHIFTS = /[\x0e\x0f]/g;
/** Strips terminal escapes (prevents escapes splitting key/value). Called automatically by `redact`. */
export const withoutEscapes = (text: string): string => (text.includes("\x1b") ? text.replace(FROM_ESCAPE, (rest) => Bun.stripANSI(rest).replace(SHIFTS, "")) : text);

type JsonFrame =
  | { kind: "array"; source: unknown[]; out: unknown[]; index: number }
  | { kind: "object"; entries: [string, unknown][]; out: [string, unknown][]; index: number };

/** Iterative deep string/key mapper for acyclic parsed JSON (explicit stack prevents overflow; `Object.fromEntries` neutralizes `__proto__`). */
export function mapJsonStrings(v: unknown, clean: (s: string) => string, keyClean?: (s: string) => string): unknown {
  const cleanKey: (s: string) => string = keyClean ?? clean;
  if (typeof v === "string") return clean(v);
  if (v === null || typeof v !== "object") return v;
  let result: unknown;
  const stack: JsonFrame[] = [];
  const open = (value: unknown): void => {
    if (Array.isArray(value)) stack.push({ kind: "array", source: value, out: [], index: 0 });
    else stack.push({ kind: "object", entries: Object.entries(value as Record<string, unknown>), out: [], index: 0 });
  };
  open(v);
  while (stack.length > 0) {
    const frame = defined(stack[stack.length - 1]);
    const length = frame.kind === "array" ? frame.source.length : frame.entries.length;
    if (frame.index >= length) {
      stack.pop();
      const done: unknown = frame.kind === "array" ? frame.out : Object.fromEntries(frame.out);
      const parent = stack[stack.length - 1];
      if (parent === undefined) result = done;
      else if (parent.kind === "array") parent.out.push(done);
      else parent.out.push([cleanKey(defined(parent.entries[parent.index - 1])[0]), done]);
      continue;
    }
    const child: unknown = frame.kind === "array" ? frame.source[frame.index] : defined(frame.entries[frame.index])[1];
    frame.index += 1;
    if (typeof child === "string") {
      if (frame.kind === "array") frame.out.push(clean(child));
      else frame.out.push([cleanKey(defined(frame.entries[frame.index - 1])[0]), clean(child)]);
    } else if (child !== null && typeof child === "object") {
      if (frame.kind === "object") frame.out.push([cleanKey(defined(frame.entries[frame.index - 1])[0]), undefined]);
      open(child);
    } else if (frame.kind === "array") frame.out.push(child);
    else frame.out.push([cleanKey(defined(frame.entries[frame.index - 1])[0]), child]);
  }
  return result;
}

/** `redact` over every string (keys and values) in a parsed JSON value; scalars pass through. */
export function redactDeep(v: unknown): unknown {
  return mapJsonStrings(v, redact);
}

/** False only for text that `redact` leaves as it is, but for its escape sequences: `metrics.ts` copies such a label unread. */
export const mayHoldCredential = (text: string): boolean => REDACT_HINT.test(text);

const headOnly = (_m: string, head: string): string => `${head}[redacted]`;
const AUTH_HINT = /authorization/i;
const BEARER_HINT = /bearer/i;
const BARE_HINT = /gh[opusr]_|github_pat_|sk-|xox[bpras]-|AKIA|ASIA|xai-|tskey-|AIza|glpat-|npm_|hf_/;

/** Redact credential values in displayed remote/log text, and drop its terminal escape sequences. */
export function redact(text: string): string {
  let line = withoutEscapes(text);
  if (!REDACT_HINT.test(line)) return line;
  // Quoted patterns run before unquoted, and spaced `:` before `=`; `[redacted]` matches first so re-redaction stays idempotent.
  const hasDoubleQuote = line.includes('"');
  const hasQuote = hasDoubleQuote || line.includes("'");
  const hasColon = line.includes(":");
  const hasEquals = line.includes("=");
  const hasDash = line.includes("-");
  const hasFlagPrefix = hasDash || line.includes("/:_");
  const hasAuth = (hasQuote || hasColon || hasEquals) && AUTH_HINT.test(line);
  if (line.includes("-----BEGIN ")) line = line.replace(SECRET_PRIVATE_KEY, "[redacted]"); // first: `KEY=-----BEGIN …` is a named value of one word to the others
  if (hasColon && line.includes("\n") && (line.includes("|") || line.includes(">"))) line = line.replace(SECRET_BLOCK, (_m, head: string, indent: string) => `${head}${indent}  [redacted]`);
  if (hasDoubleQuote && hasColon) line = line.replace(SECRET_JSON, (_m, head: string, tail: string | undefined) => `${head}[redacted]${tail ?? ""}`);
  if (hasColon && line.includes("://") && line.includes("@")) line = line.replace(SECRET_URL_PASSWORD, (_m, head: string, _pass: string, at: string) => `${head}[redacted]${at}`);
  if (hasAuth && hasQuote) line = line.replace(SECRET_QUOTED_HEADER, headOnly);
  if (hasFlagPrefix && hasQuote) line = line.replace(SECRET_QUOTED_FLAG, headOnly);
  if (hasQuote && hasEquals && (line.includes("[") || line.includes(","))) line = line.replace(SECRET_QUOTED_ASSIGN, (_m, quote: string, head: string) => `${quote}${head}[redacted]`);
  if (hasQuote && hasColon && hasDash) line = line.replace(SECRET_QUOTED_USER, (_m, quote: string, head: string) => `${quote}${head}[redacted]`);
  if (hasAuth && (hasColon || hasEquals)) line = line.replace(SECRET_HEADER, headOnly);
  if (hasQuote && hasColon) line = line.replace(SECRET_JSON_NUMBER, headOnly);
  if (hasColon) line = line.replace(SECRET_COLON, headOnly);
  if (hasAuth && hasColon) line = line.replace(SECRET_BARE_HEADER, headOnly);
  if (hasFlagPrefix) line = line.replace(SECRET_FLAG, (_m, flag: string, sep: string) => `${flag}${sep}[redacted]`);
  if (hasEquals) line = line.replace(SECRET_ASSIGN, headOnly);
  if (BEARER_HINT.test(line)) line = line.replace(SECRET_BEARER, headOnly);
  if (BARE_HINT.test(line)) line = line.replace(SECRET_BARE, "[redacted]");
  if (hasDash && hasColon) line = line.replace(SECRET_CURL_USER, (_m, lead: string, flag: string, user: string) => `${lead}${flag}${user}:[redacted]`);
  return line;
}

/** `redact` for the lines of one text, still as many. A line of a private key is known only by the BEGIN line above it, or the END line below. */
export function redactLines(lines: readonly string[]): string[] {
  if (!lines.length) return [];
  const whole = withoutEscapes(lines.join("\n")).replace(SECRET_PRIVATE_KEY, (key) => key.replace(/[^\n]+/g, "[redacted]")).split("\n");
  whole.forEach((line, end) => {
    if (!KEY_END_LINE.test(line)) return;
    whole[end] = "[redacted]";
    for (let i = end - 1; i >= 0 && (i === end - 1 ? KEY_LAST_BODY_LINE : KEY_BODY_LINE).test(defined(whole[i])); i--) whole[i] = "[redacted]";
  });
  return whole.map(redact);
}

/** Extra context read past cut in `redactedTail`/`redactedHead` so keys stay beside values. */
export const REDACT_MARGIN: number = 16 * 1024;
/** Max unspaced edge run dropped at a slice boundary (remaining margin covers redaction shrinkage). */
const REDACT_EDGE = 8 * 1024;
/** Where a run that may be part of an unrecognized value ends. */
const RUN_END = /[\s"']/;

/** Last `max` chars of `s`, redacted before slicing (reads up to `max + REDACT_MARGIN`, drops edge runs past `REDACT_EDGE`). */
export function redactedTail(s: string, max: number): string {
  if (s.length <= max + REDACT_MARGIN) return tailChars(redact(s), max);
  const read = s.slice(s.length - max - REDACT_MARGIN);
  // The edge counts text as received. Escape sequences and masked values leave less of it here, and
  // dropping `REDACT_EDGE` characters of a log that is mostly colors would drop its message too.
  const clean = redact(read).slice(redact(read.slice(0, REDACT_EDGE)).length);
  const end = clean.search(RUN_END);
  return end < 0 ? "" : tailChars(clean.slice(end), max);
}

/** First `max` chars of `s`, redacted before slicing (drops trailing partial word to preserve URL `@` context). */
export function redactedHead(s: string, max: number): string {
  const text = withoutEscapes(s);
  if (text.length <= max + REDACT_MARGIN) return headChars(redact(text), max);
  const clean = redact(text.slice(0, max + REDACT_MARGIN));
  const last = clean.slice(-REDACT_EDGE).split(RUN_END).at(-1) ?? "";
  return headChars(clean, Math.min(max, clean.length - last.length));
}

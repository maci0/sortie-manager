/**
 * Credential-shape redaction for remote/log text (`redact`). Extracted from `src/probes.ts`:
 * low-level sinks (`log.ts`, `metrics.ts`) must not import the probe domain to clean a string,
 * and `probes.ts` itself redacts displayed lines through this same function.
 *
 * `redactDeep` extends `redact` to every string in a parsed-JSON value (keys and values,
 * arrays and nested objects; non-string scalars pass through). It is the shared walk for
 * sortie-shaped reports (doctor, launch copies) whose string fields are displayed
 * remote/log text, so a credential printed by a failed check or a launch cannot ride to
 * the browser inside a JSON string. The walk (`mapJsonStrings` below, shared with the
 * lone-surrogate cleaners in `src/sortie.ts`) is iterative, so nesting depth from a
 * byte-capped parse (`sortieJSON` collect / doctor stdout) cannot overflow the call
 * stack; total size stays bounded by that byte cap, and `sortieJSON` also refuses
 * documents nested past `MAX_JSON_DEPTH` (`src/sortie.ts`), far below what its walk
 * now survives but above anything a real report contains.
 */
import { defined } from "../defined.ts";
import { headChars, tailChars } from "./text.ts";

/**
 * The word in a name that marks a credential. `_PASS` and `_PWD` count in capitals at the end of a word, as variables are written
 * (`DB_PASS`, `MYSQL_PWD`): `n_pass`, `TESTS_PASSED` and `PWD` hold none, nor does one with a count, a yes or no (`TESTS_PASS=12`)
 * or a directory (`OLD_PWD=/home/me`). Nor do a tokenizer, a keyboard, `ssh-keygen` and Python's `KeyError`.
 */
const NAME = String.raw`token(?!iz)|secret|password|passwd|passphrase|(?-i:(?<=[A-Z0-9]_)(?:PASS(?!\s*[:=]\s*["']?(?:\d{1,3}|yes|no|ok|true|false)(?:[\s"',;)]|$))|PWD(?!\s*[:=]\s*["']?/(?:Users|[a-z]{3,})(?:[/\s"',;)]|$)))(?![A-Z]))|key(?!board|error|(?<=ssh-key)gen\b)|credential`;
/** `NAME` for a `name: value`. sortie writes the cause of an error behind these three (`deploy key: permission denied`). */
const COLON_NAME = NAME.replace("key(", "(?<!(?:deploy|boot gate|ssh-agent) )key(");
/** curl's short flags without a value: they may stand in front of `-u` in one word (`-sSu me:x`). */
const CURL_FLAGS = "[#0-46afgGiIjJkLlnNOpqRsSvZ]{0,16}";

/**
 * An unquoted value: up to the next space, or to a line break written out in a JSON or bytes string (`\n`) with another
 * credential's name behind it (`Bearer x\r\nX-Api-Key: y`). Read on, it would take that name along and leave its value.
 */
const WORD = String.raw`(?:[^\s\\]+|\\(?!n(?:(?:[\w-]{1,64}-)?Authorization\s*:|[\w-]{0,64}(?:${NAME})[\w-]{0,64}\s*[:=]>?)\s*\S))+`;
/**
 * A single-quoted value as shells print it. Inside another quoted word its quotes are `'\''` (bash, zsh, git) or `'"'"'`
 * (busybox, Python's `shlex`), and so is a quote inside the value.
 */
const SHELL_QUOTED = String.raw`'\\''(?:[^'\n]|'(?!\\''))*(?:'\\''|$)|'"'"'(?:[^'\n]|'(?!"'"'))*(?:'"'"'|$)|'(?:[^'\n]|'(?:\\'|"'")')*(?:'|$)`;
/** Not a map with a credential's name first (`{'credentials': {'password': 'x'}}`): that name is no value, and its own value is matched next. Nor the `>` of a `=>` in front of one. Nor the first word of what `sortie` says after "token:" when there is none (`set GH_TOKEN or …`, `exit status 1`, `exec: "gh": …`, `no GitHub token: …`) or no value (`-e K0S_TOKEN: K0S_TOKEN is unset or empty`), nor the placeholder of its hints (`must be KEY=VALUE`). Nor the name on the next line, where this one has no value (`credentials:` above `password: x` in YAML, `secret_key =` above `token = x`). */
const NOT_INNER = String.raw`(?!(?<==)>|set [A-Z]|exit status \d|exec: \\*"|no GitHub token|\w{1,64} is unset or empty|VALUE(?=[,)]?(?:\s|$))|(?:[[{(]+|(?<=[\r\n][ \t]{0,64})(?:- )?)\\*["']?[\w.-]{0,64}(?:${NAME})[\w-]{0,64}(?:\\*["'])?\s*[:=](?!=(?:\s|$))>?\s*\S)`;
/** A YAML block (`password: |`): the value is the deeper lines below it. */
const SECRET_BLOCK = new RegExp(String.raw`^(([ \t]{0,64})(?:- )?["']?[\w.-]{0,64}(?:${NAME})[\w-]{0,64}["']?:[ \t]{0,8}[|>][-+\d]{0,2}[ \t]{0,8}\r?\n)(?:(?:\2[ \t]+\S[^\n]*|[ \t]*)\n)*\2[ \t]+\S[^\n]*`, "gim");

/**
 * Credential shapes in a command text, identified by name: a secret-bearing flag
 * (`--auth-token X`, `--api-key=X`, `--token "a b"`), a bare `name=value` assignment
 * (`TOKEN=x cmd`), and an `Authorization: Bearer/Basic` header value. The flag
 * alternation names the secret words a CLI might use; generic `key` subsumes the
 * compound credential-key spellings (`apikey`, `private-key`, `access_key_id`).
 */
/** Separator: a spaced `=`/`:` (`TOKEN = x`, `x-api-key : x`) must be consumed as separator, never as the value — a bare `\s+` alternative would match the `=`/`:` token itself as the value and leave the secret (`api-key [redacted] hunter2`). The alternative with the sign therefore precedes bare whitespace, and `:=`, `=>`, `==` and `===` are read whole. The `{0,64}` bounds on the name runs beside the credential word are a timing bound, not a name-length policy: unbounded runs backtrack quadratically on a long word repeating the credential word (`a-token-…=v` stalls the event loop for seconds on remote text). For the same reason the name and URL patterns start at the credential word or `://`, not at the run before it: that run is kept text either way, and matching it from every word boundary rescanned the line. A flag looks behind for its dash. In a double-quoted value `\"` does not end the value. A quote still open where the text ends holds a value that was cut: it goes whole. A `Bearer` in front of the value goes with it: taken as the value itself it would leave the credential behind (`token: Bearer x`). At the end of a line it is `SECRET_BEARER`'s, which reads on. A flag in front of another such flag is a switch with no value (`--use_auth_token --hub_token x`). A command wrapped after a flag has a `\` before the value. A name before `=` may end in a quote and a bracket (`"password"=>"x"` as Ruby prints a hash, `environ["TOKEN"] = "x"` in a traceback). A bracket without a quote belongs to the name only as PHP and bash print an array (`[password] => x`, `[password]="x"`, and `cfg[password]=x` from `bash -x`): `d[key] = value` is an index in ordinary code. `/:_authToken x` is npm's setting for one registry, a flag without a dash. `Secret ID    = x` is how `nomad acl` prints a token. */
const SECRET_FLAG = new RegExp(String.raw`(?<=-[\w-]{0,64}|/:_(?:auth)?)((?:${NAME})[\w-]{0,64}?)(\s*(?:={1,3}>?|:=?)\s*|\s+(?!--?[\w-]{0,64}?(?:${NAME})[\w-]{0,64}[\s=:])(?:\\\s+(?!-))?)(?!Bearer[ \t]*[\r\n])(?:Bearer[ \t]+)?(\[redacted\]|"(?:[^"\\\n]|\\.)*(?:"|\\?$)|${SHELL_QUOTED}|\\+"[^"\n]*(?:"|$)|${WORD})`, "gi");
const SECRET_ASSIGN = new RegExp(String.raw`((?:secret id|${NAME})[\w-]{0,64}?(?:\\*["']\]?|\](?=\s*=>|="|(?<=\[[\w-]{1,200}\])=[^\s=]))?\s*={1,3}>?\s*)(?!Bearer[ \t]*[\r\n])${NOT_INNER}(?:Bearer[ \t]+)?(\[redacted\]|"(?:[^"\\\n]|\\.)*(?:"|\\?$)|${SHELL_QUOTED}|\\+"[^"\n]*(?:"|$)|${WORD})`, "gi");
/**
 * A flag and its value as two quoted words of an argument list: `['push', '--token', 'x y']` in a Python error, `["--api-key","x"]`
 * in a container's JSON, `"--token" "x"` from Rust. A next word with a dash in front is another flag. The value ends at its own
 * quote: Python prints a word with an apostrophe in double quotes among single-quoted ones.
 */
const SECRET_QUOTED_FLAG = new RegExp(String.raw`(?<=["']--?[\w-]{0,64}|/:_(?:auth)?)((?:${NAME})[\w-]{0,64}(\\*)["'],?\s*(\2["']))(?!-)(?:(?!\3)(?:\\.|[^\n]))+`, "gi");
/** An assignment that is one word of such a list: `"env":["TOKEN=x y","A=1"]`. The value ends at the word's own quote. */
const SECRET_QUOTED_ASSIGN = new RegExp(String.raw`(?<=[[,]\s{0,8})(\\*["'])([\w.-]{0,64}(?:${NAME})[\w-]{0,64}=)(?:(?!\1)(?:\\.|[^\n\\]))+(?=\1\s*[,\]])`, "gi");
/** A quoted `curl -u` password: a word of such a list (`['curl', '-u', 'me:x y']`, `"--user=me:x"`), or as a shell prints it (`-u 'me:x y'`). */
const SECRET_QUOTED_USER = new RegExp(String.raw`(?<!\\)(\\*["'])((?:--(?:proxy-)?user=|-${CURL_FLAGS}[uU]|(?<=(?:^|[\s"'])(?:-${CURL_FLAGS}[uU]|--(?:proxy-)?user)(?:\\*["'],?\s*|=|\s*)\\*["']))[^\s:"'\\]+:)(?=\S)(?:(?!\1)(?:\\.|[^\n])|'\\''|'"'"')+`, "g");
/** `Authorization: <scheme> <value>`: a scheme missing here is itself redacted as the value (`SECRET_BARE_HEADER`) and the credential after it stays, so both patterns share the list. Also as Go prints a header map (`map[Authorization:[Bearer x]]`), as `OTEL_EXPORTER_OTLP_HEADERS` takes it (`authorization=Bearer%20x`), and after a line break written out in a JSON or bytes string (`\r\nAuthorization: Basic x`), where `\b` sees the word go on. */
const SECRET_HEADER = new RegExp(String.raw`(?:\b|(?<=\\[nrt]))(Authorization(?:\s*:\s*\[?(?:Bearer|Basic|Token|ApiKey|Key|Bot|Negotiate)(?:\s+|%20)|=(?:Bearer|Basic|Token|ApiKey|Key|Bot|Negotiate)(?:[ \t]+|%20)))(\[redacted\]|"(?:[^"\\\n]|\\.)*(?:"|\\?$)|'[^'\n]*(?:'|$)|${WORD})`, "gi");
/**
 * `Authorization` in quotes with a quoted value, scheme and all: a Python dict (`{'Authorization': 'Basic x'}`), a JSON list
 * (`{"Authorization":["Basic x"]}`), JSON inside a JSON string, or `headers["Authorization"] = "Basic x"`. The value ends at the
 * quote that opened the name.
 */
const SECRET_QUOTED_HEADER = /(Authorization(\\*["'])\]?\s*(?::|={1,3}>?)\s*(?:\[\s*)?\2)(?:(?!\2)(?:\\.|[^\n]))+/gi;
/** `Authorization: <value>` with no scheme word, and `name: value` header shapes (`password: x`, `x-api-key: x`). The colon needs no following space (`password:x` is as much a header/JSON pair). The key's closing quote may be double (`"password":"x"`), single (a Python dict) or escaped (JSON inside a JSON string, whose value then ends at the next quote). `nomad job plan` prints `Env[TOKEN]: "x"`, and `"x" => "y"` for a change. JSON numbers, `true`, `false` and `null` are skipped: `SECRET_JSON_NUMBER` has already replaced the numbers that may be a credential. */
const SECRET_BARE_HEADER = new RegExp(String.raw`(?:\b|(?<=\\[nrt]))(Authorization\s*:\s*)(?!\[?(?:Bearer|Basic|Token|ApiKey|Key|Bot|Negotiate)(?:\s+|%20|$))(\[redacted\]|"(?:[^"\\\n]|\\.)*(?:"|\\?$)|'[^'\n]*(?:'|$)|${WORD})`, "gi");
const SECRET_COLON = new RegExp(String.raw`((?![\w-]{0,80}\\*["']\s*:\s*(?:-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|true|false|null)(?=\s|[}\]](?!\w)|,(?:[\s"'\\]|$)|$))(?:${COLON_NAME})[\w-]{0,64}?(?:\\*["']|\](?=:\s+"))?\s*:=?\s*)(?!Bearer[ \t]*[\r\n])${NOT_INNER}(?:Bearer[ \t]+)?(\[redacted\]|"(?:[^"\\]|\\[^])*"(?: => "(?:[^"\\\n]|\\.)*"?)?|"(?:[^"\\\n]|\\.)*\\?$|${SHELL_QUOTED}|\\+"[^"\n]*(?:"|$)|${WORD})`, "gi");
/**
 * A JSON number under a credential name (`{"password": 123456}`). Only the number goes: `SECRET_COLON`
 * would take the comma or brace after it along. Under a plural `tokens…` name (`tokens_per_s`) a number
 * is a count, not a credential, and stays.
 */
const SECRET_JSON_NUMBER = new RegExp(String.raw`((?!tokens)(?:${NAME})[\w-]{0,64}?\\*["']\s*:\s*)-?\d+(?:\.\d+)?(?:e[+-]?\d+)?(?=\s|[}\]](?!\w)|,(?:[\s"'\\]|$)|$)`, "gi");
/** A bare `Bearer <value>` with no header name in front of it, or after a written-out line break. */
const SECRET_BEARER = new RegExp(String.raw`(?:\b|(?<=\\[nrt]))(Bearer\s+)(\[redacted\]|"(?:[^"\\\n]|\\.)*(?:"|\\?$)|'[^'\n]*(?:'|$)|${WORD})`, "gi");
/** Password in a URL authority (`scheme://user:pass@host`, `redis://:pass@host`): the password is the only credential-shaped part. It runs to the last `@` before the path, as URL parsers read it, but never past a quote or comma into a second `@` elsewhere on the line. */
const SECRET_URL_PASSWORD = /([\w+.-]:\/\/[^/\s:@]*:)([^/\s@]+(?:@[^/\s@"',]*)*)(@)/g;
/** `curl -u user:pass` and its other spellings (`-uuser:pass`, `-sSu user:pass`, `--user user:pass`, `--proxy-user`): only the password half is a credential. */
const SECRET_CURL_USER = new RegExp(String.raw`(^|\s)((?:--(?:proxy-)?user(?:=|\s+)|-${CURL_FLAGS}[uU]\s*)(?:\\\s+)?)([^\s:]+):(?:\[redacted\]|\S+)`, "g");
/**
 * A JSON string field with a credential name (`{"password":"x"}`, `{"Authorization":"Bearer x"}`).
 * It runs before the patterns with an unquoted value: in `{"msg":"token: a","password":"x y"}` that
 * value reads on to the next space, takes the name `password` along and leaves ` y`. Only a
 * string value matches; numbers are `SECRET_JSON_NUMBER`'s, and booleans and null stay.
 */
const SECRET_JSON = new RegExp(String.raw`("(?:[\w-]{0,64}?(?:${NAME}|authorization)[\w-]{0,64}?)"\s*:\s*")(?:(?:[^"\\]|\\.)*(")|(?:[^"\\\n]|\\.)*\\?$)`, "gi");
/** A bare credential value with no name in front of it: a GitHub fine-grained/PAT, classic
 * PAT and server-to-server tokens, an OpenAI project key, a Slack token, an AWS access-key id, and the keys of xAI, Tailscale,
 * Google, GitLab, npm and Hugging Face. These print alone in logs and process args, so the name-based patterns
 * above never see them; each prefix is distinctive enough never to match ordinary text.
 * GitHub App installation tokens are `ghs_APPID_JWT`, about 520 characters with two dots:
 * the dotted parts belong to the token and no length caps it. A line break written out in a JSON
 * string (`\nghp_…`) puts a letter in front of the prefix. */
const SECRET_BARE = /(?:(?:\b|(?<=\\[nrt]))(?:(?:gh[opusr]|github_pat)_[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*|sk-(?:proj-)?[A-Za-z0-9_-]{32,}|xox[bpras]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xai-[A-Za-z0-9]{20,}|tskey-[A-Za-z0-9-]{16,}|AIza[A-Za-z0-9_-]{35}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}|hf_[A-Za-z0-9]{30,}))/g;
/** The first and the last line of a private key. */
const KEY_BEGIN = "-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----";
const KEY_END = "-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----";
/**
 * A private key: all between its two lines, whatever a log put in front of each line or a shell between them (16,384 characters
 * hold an RSA key of 16,384 bits). Of one whose end was cut off, the lines of its body, their breaks written out as in a JSON
 * string or not, or its long words where they stand on one line (`echo $KEY`, `ps`). Text that merely names the BEGIN line goes
 * on after it.
 */
const SECRET_PRIVATE_KEY = new RegExp(
  String.raw`${KEY_BEGIN}(?:(?:(?!-----BEGIN )[^]){0,16384}?${KEY_END}|(?:(?:[ \t]*[A-Za-z0-9+/=]{16,})+(?:[ \t]+[A-Za-z0-9+/=]+(?=["']?\s*$))?)?` +
  String.raw`(?:[ \t]*(?:\\+[nr]|[\r\n])+[ \t]*(?:(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset): [^\r\n\\]*|[A-Za-z0-9+/=]+)(?=[ \t]*(?:\\+[nr]|[\r\n"']|$))` +
  String.raw`|[\r\n]+[^\r\n]{0,63}?[\s|:>"'][A-Za-z0-9+/=]{40,}(?=[ \t]*(?:[\r\n"']|$)))*)`, "g");
/** The last line of a key, and lines of its body above it, where the text starts within the key. */
const KEY_END_LINE = new RegExp(KEY_END);
const KEY_BODY_LINE = /(?:^|[\s|:>"'])[A-Za-z0-9+/=]{40,}\s*$/;
const KEY_LAST_BODY_LINE = /(?:^|[\s|:>"'])[A-Za-z0-9+/=]+\s*$/;

/**
 * Prefilter: most remote lines carry no credential shape, so skip all scans on those.
 * Every alternative must subsume its pattern: SECRET_CURL_USER also matches the attached
 * `-uuser:pass` spelling, so the hint is `-u` after whitespace, a quote or the start, alone or behind other flags, not `-u` + space/end.
 * Bare credential prefixes (`ghp_`, `gho_`, …, `sk-`, …) carry no name word, so they are hinted too: every `SECRET_BARE` prefix must have a hint alternative or its line skips the scans and leaks whole.
 */
const REDACT_HINT = new RegExp(String.raw`token|secret|passw|passphrase|_pass|_pwd|key|credential|authoriz|bearer|://|--(?:proxy-)?user|gh[opusr]_|github_pat|sk-|xox[bpras]-|AKIA|ASIA|xai-|AIza|glpat-|npm_|hf_|(?<![^\s"'])-${CURL_FLAGS}u`, "i");

/**
 * From an escape character to the end of its line, the part `withoutEscapes` gives to `Bun.stripANSI`.
 * Given more, it reads a title or link that was never closed to the end of the text, and lines without
 * an escape character lose text to its 8-bit introducers (U+0090, U+009B), which text encoded twice contains.
 */
// eslint-disable-next-line no-control-regex -- match the escape character explicitly
const FROM_ESCAPE = /\x1b[^\n]*/g;
/** Shift-out and shift-in: `tput sgr0` in tmux, screen and on the Linux console is `ESC [ m` and a shift-in, which `Bun.stripANSI` leaves. */
// eslint-disable-next-line no-control-regex -- match the two characters explicitly
const SHIFTS = /[\x0e\x0f]/g;
/**
 * `text` without terminal escape sequences, complete or cut off: between a name and its value they defeat every
 * pattern above. `redact` does this itself; call it first only where control characters go before `redact` runs.
 */
export const withoutEscapes = (text: string): string => (text.includes("\x1b") ? text.replace(FROM_ESCAPE, (rest) => Bun.stripANSI(rest).replace(SHIFTS, "")) : text);

type JsonFrame =
  | { kind: "array"; source: unknown[]; out: unknown[]; index: number }
  | { kind: "object"; entries: [string, unknown][]; out: [string, unknown][]; index: number };

/**
 * Rebuild a parsed JSON value applying `clean` to every key and string, scalars passing
 * through — iteratively, on an explicit stack, so hostile nesting (a sortie answer nested
 * 100k deep inside the byte-capped collect) cannot overflow the call stack the way a
 * recursive walk did. `Object.fromEntries` defines each key as an own property, so a
 * `__proto__` key stays data instead of mutating the result's prototype. Keys take
 * `keyClean` when given, else `clean`. Cyclic or shared (DAG) in-process values are not
 * JSON documents and are outside this contract: they never arrive here, because every
 * caller parses fresh JSON text first.
 */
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

/** Redact credential values in displayed remote/log text, and drop its terminal escape sequences. */
export function redact(text: string): string {
  const line = withoutEscapes(text);
  if (!REDACT_HINT.test(line)) return line;
  // An unquoted value reads on to the next space, past a comma or quote and the name of a second
  // credential behind it. So the quoted shapes run first, and those written with a space before
  // the value (`password: x`) before those mostly written without (`TOKEN=x`).
  // Idempotence hazard: redacted output is redacted again on the production path
  // (`errFields` then `logLine`), and a quoted value leaves `[redacted]` glued to what
  // followed (`--token "a b"rest` → `--token [redacted]rest`). Without a guard, the next
  // pass's `\S+` value swallows the glue and everything shaped after it. Every pattern
  // whose value is `\S+`-terminated therefore learns the literal `[redacted]` as a value
  // that stands alone, ahead of the `\S+` alternative.
  return line
    .replace(SECRET_PRIVATE_KEY, "[redacted]") // first: `KEY=-----BEGIN …` is a named value of one word to the others
    .replace(SECRET_BLOCK, (_m, head: string, indent: string) => `${head}${indent}  [redacted]`)
    .replace(SECRET_JSON, (_m, head: string, tail: string | undefined) => `${head}[redacted]${tail ?? ""}`)
    .replace(SECRET_URL_PASSWORD, (_m, head: string, _pass: string, at: string) => `${head}[redacted]${at}`)
    .replace(SECRET_QUOTED_HEADER, (_m, head: string) => `${head}[redacted]`)
    .replace(SECRET_QUOTED_FLAG, (_m, head: string) => `${head}[redacted]`)
    .replace(SECRET_QUOTED_ASSIGN, (_m, quote: string, head: string) => `${quote}${head}[redacted]`)
    .replace(SECRET_QUOTED_USER, (_m, quote: string, head: string) => `${quote}${head}[redacted]`)
    .replace(SECRET_HEADER, (_m, head: string) => `${head}[redacted]`)
    .replace(SECRET_JSON_NUMBER, (_m, head: string) => `${head}[redacted]`)
    .replace(SECRET_COLON, (_m, head: string) => `${head}[redacted]`)
    .replace(SECRET_BARE_HEADER, (_m, head: string) => `${head}[redacted]`)
    .replace(SECRET_FLAG, (_m, flag: string, sep: string) => `${flag}${sep}[redacted]`)
    .replace(SECRET_ASSIGN, (_m, head: string) => `${head}[redacted]`)
    .replace(SECRET_BEARER, (_m, head: string) => `${head}[redacted]`)
    .replace(SECRET_BARE, "[redacted]")
    .replace(SECRET_CURL_USER, (_m, lead: string, flag: string, user: string) => `${lead}${flag}${user}:[redacted]`);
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

/**
 * How much text past a cut `redactedTail`/`redactedHead` read, so a credential's name is still beside
 * its value when the patterns run. Bounded: dense text takes about a second for a few megabytes.
 */
export const REDACT_MARGIN: number = 16 * 1024;
/**
 * How far into that margin a value may reach that lost its name or its end: what was read is itself a
 * cut. The rest of the margin makes up for text that redaction shortens.
 */
const REDACT_EDGE = 8 * 1024;
/** Where a run that may be part of an unrecognized value ends. */
const RUN_END = /[\s"']/;

/**
 * Last `max` characters of `s`, redacted before the cut: cut first, a tail that starts just past
 * `--token` shows its value. Of a longer `s` only `REDACT_MARGIN` more is read, and a run without a
 * space or quote that reaches back past `REDACT_EDGE` is left out whole, so the result can be shorter
 * than `max` or empty. Not covered: a quoted value with spaces that is longer than `REDACT_EDGE`.
 */
export function redactedTail(s: string, max: number): string {
  if (s.length <= max + REDACT_MARGIN) return tailChars(redact(s), max);
  const read = s.slice(s.length - max - REDACT_MARGIN);
  // The edge counts text as received. Escape sequences and masked values leave less of it here, and
  // dropping `REDACT_EDGE` characters of a log that is mostly colors would drop its message too.
  const clean = redact(read).slice(redact(read.slice(0, REDACT_EDGE)).length);
  const end = clean.search(RUN_END);
  return end < 0 ? "" : tailChars(clean.slice(end), max);
}

/**
 * First `max` characters of `s`, redacted before the cut like `redactedTail`: cut first, a URL password
 * has lost the `@` that marks it. The last word read is left out, as it may be such a value.
 */
export function redactedHead(s: string, max: number): string {
  const text = withoutEscapes(s);
  if (text.length <= max + REDACT_MARGIN) return headChars(redact(text), max);
  const clean = redact(text.slice(0, max + REDACT_MARGIN));
  const last = clean.slice(-REDACT_EDGE).split(RUN_END).at(-1) ?? "";
  return headChars(clean, Math.min(max, clean.length - last.length));
}

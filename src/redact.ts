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

/**
 * Credential shapes in a command text, identified by name: a secret-bearing flag
 * (`--auth-token X`, `--api-key=X`, `--token "a b"`), a bare `name=value` assignment
 * (`TOKEN=x cmd`), and an `Authorization: Bearer/Basic` header value. The flag
 * alternation names the secret words a CLI might use; generic `key` subsumes the
 * compound credential-key spellings (`apikey`, `private-key`, `access_key_id`).
 */
/** Separator: a spaced `=`/`:` (`TOKEN = x`, `x-api-key : x`) must be consumed as separator, never as the value — a bare `\s+` alternative would match the `=`/`:` token itself as the value and leave the secret (`api-key [redacted] hunter2`). The `\s*[=:]\s*` alternative therefore precedes bare whitespace. The `{0,64}?` bounds on the name runs flanking the credential word (FLAG/ASSIGN/COLON/JSON alike) are a timing bound, not a name-length policy: unbounded runs backtrack quadratically on a long word repeating the credential word (`a-token-…=v` stalls the event loop for seconds on remote text), while no real flag, assignment, header or JSON key name puts more than 64 characters on either side of its credential word. */
const SECRET_FLAG = /(--?[\w-]{0,64}?(?:token|secret|password|passwd|key|credential)[\w-]{0,64}?)(\s*[=:]\s*|\s+)(\[redacted\]|"[^"\n]*"|'[^'\n]*'|\S+)/gi;
const SECRET_ASSIGN = /\b([\w-]{0,64}?(?:token|secret|password|passwd|key|credential)[\w-]{0,64}?\s*=\s*)(\[redacted\]|"[^"\n]*"|'[^'\n]*'|\S+)/gi;
const SECRET_HEADER = /\b(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)(\[redacted\]|"[^"\n]*"|'[^'\n]*'|\S+)/gi;
/** `Authorization: <value>` with no scheme word, and `name: value` header shapes (`password: x`, `x-api-key: x`). The colon needs no following space (`password:x` is as much a header/JSON pair), and a quoted JSON key (`"password":"x"`) carries the colon inside the quotes' gap. */
const SECRET_BARE_HEADER = /\b(Authorization\s*:\s*)(?!(?:Bearer|Basic|Token)(?:\s+|$))(\[redacted\]|"[^"\n]*"|'[^'\n]*'|\S+)/gi;
const SECRET_COLON = /\b"?([\w-]{0,64}?(?:token|secret|password|passwd|api[-_]?key|key|credential)[\w-]{0,64}?"?\s*:\s*)(\[redacted\]|"[^"]*"|'[^'\n]*'|\S+)/gi;
/** A bare `Bearer <value>` with no header name in front of it. */
const SECRET_BEARER = /\b(Bearer\s+)(\[redacted\]|"[^"\n]*"|'[^'\n]*'|\S+)/gi;
/** Password in a URL authority (`scheme://user:pass@host`): the password is the only credential-shaped part. */
const SECRET_URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi;
/** `curl -u user:pass` and its attached/long spellings (`-uuser:pass`, `--user user:pass`): only the password half is a credential. */
const SECRET_CURL_USER = /(^|\s)(--user(?:=|\s+)|-u\s*)([^\s:]+):(\S+)/g;
/**
 * A JSON string field with a credential name (`{"password":"x"}`, `{"Authorization":"Bearer x"}`):
 * the quoted key defeats the assignment/colon patterns (the colon follows a quote, and the value
 * would end at its closing quote), so the whole quoted value is replaced, quotes kept. Only a
 * string value matches; numbers, booleans and null keep their shape.
 */
const SECRET_JSON = /("(?:[\w-]{0,64}?(?:token|secret|password|passwd|api[-_]?key|key|credential|authorization)[\w-]{0,64}?)"\s*:\s*")(?:[^"\\]|\\.)*(")/gi;
/** A bare credential value with no name in front of it: a GitHub fine-grained/PAT, classic
 * PAT and server-to-server tokens, an OpenAI project key, a Slack token, an AWS access-key id,
 * and a PEM header. These print alone in logs and process args, so the name-based patterns
 * above never see them; each prefix is distinctive enough never to match ordinary text. */
const SECRET_BARE = /(?:\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,255}|\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}|\bxox[bpras]-[A-Za-z0-9-]{10,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/g;

/**
 * Prefilter: most remote lines carry no credential shape, so skip all scans on those.
 * Every alternative must subsume its pattern: SECRET_CURL_USER also matches the attached
 * `-uuser:pass` spelling, so the hint is `-u` after whitespace/start, not `-u` + space/end.
 * Bare credential prefixes (`ghp_`, `gho_`, …, `sk-`, …) carry no name word, so they are hinted too: every `SECRET_BARE` prefix must have a hint alternative or its line skips the scans and leaks whole.
 */
const REDACT_HINT = /token|secret|password|passwd|key|credential|authoriz|bearer|:\/\/|--user|gh[opusr]_|github_pat|sk-|xox[bpras]-|AKIA|ASIA|PRIVATE KEY|(?<!\S)-u/i;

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


/** Redact credential values in one displayed remote/log line. */
export function redact(line: string): string {
  if (!REDACT_HINT.test(line)) return line;
  // Colon shapes run before FLAG: FLAG's `\s+` separator would otherwise eat the spaced colon
  // of `x-api-key : v` as the value (emitting `x-api-key [redacted] v`, leaving the secret).
  // Idempotence hazard: redacted output is redacted again on the production path
  // (`errFields` then `logLine`), and a quoted value leaves `[redacted]` glued to what
  // followed (`--token "a b"rest` → `--token [redacted]rest`). Without a guard, the next
  // pass's `\S+` value swallows the glue and everything shaped after it. Every pattern
  // whose value is `\S+`-terminated therefore learns the literal `[redacted]` as a value
  // that stands alone, ahead of the `\S+` alternative.
  return line
    .replace(SECRET_JSON, (_m, head: string, tail: string) => `${head}[redacted]${tail}`)
    .replace(SECRET_URL_PASSWORD, (_m, head: string, _pass: string, at: string) => `${head}[redacted]${at}`)
    .replace(SECRET_HEADER, (_m, head: string) => `${head}[redacted]`)
    .replace(SECRET_COLON, (_m, head: string) => `${head}[redacted]`)
    .replace(SECRET_BARE_HEADER, (_m, head: string) => `${head}[redacted]`)
    .replace(SECRET_FLAG, (_m, flag: string, sep: string) => `${flag}${sep}[redacted]`)
    .replace(SECRET_ASSIGN, (_m, head: string) => `${head}[redacted]`)
    .replace(SECRET_BEARER, (_m, head: string) => `${head}[redacted]`)
    .replace(SECRET_BARE, "[redacted]")
    .replace(SECRET_CURL_USER, (_m, lead: string, flag: string, user: string) => `${lead}${flag}${user}:[redacted]`);
}

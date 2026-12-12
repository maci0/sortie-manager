/**
 * Credential-shape redaction for remote/log text (`redact`). Extracted from `src/probes.ts`:
 * low-level sinks (`log.ts`, `metrics.ts`) must not import the probe domain to clean a string,
 * and `probes.ts` itself redacts displayed lines through this same function.
 *
 * `redactDeep` extends `redact` to every string in a parsed-JSON value (keys and values,
 * arrays and nested objects; non-string scalars pass through). It is the shared walk for
 * sortie-shaped reports (doctor, launch copies) whose string fields are displayed
 * remote/log text, so a credential printed by a failed check or a launch cannot ride to
 * the browser inside a JSON string. Depth is bounded by the parsed input, which the caller
 * already bounded (one `sortieJSON` collect / one doctor stdout parse).
 */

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
const SECRET_COLON = /\b"?([\w-]{0,64}?(?:token|secret|password|passwd|api[-_]?key|key|credential)[\w-]{0,64}?"?\s*:\s*)(\[redacted\]|\"[^\"]*\"|'[^'\n]*'|\S+)/gi;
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

/** `redact` over every string (keys and values) in a parsed JSON value; scalars pass through. */
export function redactDeep(v: unknown): unknown {
  if (typeof v === "string") return redact(v);
  if (Array.isArray(v)) return v.map(redactDeep);
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [redact(k), redactDeep(val)]));
  return v;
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

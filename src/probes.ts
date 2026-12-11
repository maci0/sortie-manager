/**
 * Profile panels: one `sortie ssh ID SCRIPT` per refresh, printing `@@name` sections that
 * parseProbe turns into cards. Paths follow sortie's remote layout: a script profile runs in
 * ~/.sortie/<id>, appends to run.log there and writes exit-code when it ends (launch.sh);
 * k0s keeps its data in /var/lib/k0s-sortie (profile_k0s.sh); nomad's client API listens on
 * 127.0.0.1:4646 (profile_nomad.sh).
 */
import { splitFrames } from "./frames.ts";
import { SESSION_ID } from "./session.ts";
import { headChars, replaceLoneSurrogates } from "./text.ts";


const LOG_TAIL_LINES = 40;
const GIT_LOG_LINES = 15;
const GIT_STATUS_LINES = 40;
const NOMAD_API = "http://127.0.0.1:4646";
const KUBELET_HEALTHZ = "http://127.0.0.1:10248/healthz";
const K0S_DATA_DIR = "/var/lib/k0s-sortie";
const PS_ARGS_CHARS = 200;
const BLENDER_PS_ARGS_CHARS = 300;
const TAILSCALE_JSON_BYTES = 400_000;
/**
 * `tailscale status --json`, on one line, from the tailscaled that is running, if one is: its
 * binary sits beside tailscaled and its socket is tailscaled's --socket (the k0s lab runs both
 * from a private directory: docs/labs/grok-tailscale-kubernetes.md in sortie).
 */
const TAILSCALE_STATUS = [
  "echo @@tailscale;",
  "tsd=$(ps -eo args 2>/dev/null | grep '[t]ailscaled' | head -n 1);",
  'if [ -n "$tsd" ]; then',
  // ps output is remote and untrusted: any local process can carry a tailscaled-looking args line, so the
  // beside-daemon client is trusted only when ps names an absolute daemon path and that client file is owned
  // by this user or root (a plant owned by another uid never runs; a same-uid plant gains nothing the probe
  // user could not already do); otherwise PATH lookup decides. The socket must be a plain absolute path.
  `daemon=$(printf '%s' "$tsd" | grep -o '[^ ]*tailscale[d]' | head -n 1); ts=tailscale; case "$daemon" in /*) cand="$(dirname "$daemon")/tailscale"; me=$(id -u); if [ -x "$cand" ]; then cown=$(stat -L -c %u "$cand" 2>/dev/null || stat -L -f %u "$cand" 2>/dev/null); if [ "$cown" = "$me" ] || [ "$cown" = "0" ]; then ts="$cand"; fi; fi;; esac;`,
  `sock=$(printf '%s' "$tsd" | sed -n 's/.*--socket[= ]\\([^ ]*\\).*/\\1/p'); printf '%s' "$sock" | grep -Eq '^/[A-Za-z0-9_./-]+$' || sock="";`,
  '"$ts" ${sock:+--socket="$sock"} status --json 2>&1 | head -c ' + TAILSCALE_JSON_BYTES + " | tr -d '\\n'; echo;",
  "fi;",
].join(" ");
/**
 * Credential shapes in a command text, identified by name: a secret-bearing flag
 * (`--auth-token X`, `--api-key=X`, `--token "a b"`), a bare `name=value` assignment
 * (`TOKEN=x cmd`), and an `Authorization: Bearer/Basic` header value. The flag
 * alternation names the secret words a CLI might use; generic `key` subsumes the
 * compound credential-key spellings (`apikey`, `private-key`, `access_key_id`).
 */
/** Separator: a spaced `=`/`:` (`TOKEN = x`, `x-api-key : x`) must be consumed as separator, never as the value — a bare `\s+` alternative would match the `=`/`:` token itself as the value and leave the secret (`api-key [redacted] hunter2`). The `\s*[=:]\s*` alternative therefore precedes bare whitespace. */
const SECRET_FLAG = /(--?[\w-]*(?:token|secret|password|passwd|key|credential)[\w-]*)(\s*[=:]\s*|\s+)("[^"\n]*"|'[^'\n]*'|\S+)/gi;
const SECRET_ASSIGN = /\b([\w-]*(?:token|secret|password|passwd|key|credential)[\w-]*\s*=\s*)("[^"\n]*"|'[^'\n]*'|\S+)/gi;
const SECRET_HEADER = /\b(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)("[^"\n]*"|'[^'\n]*'|\S+)/gi;
/** `Authorization: <value>` with no scheme word, and `name: value` header shapes (`password: x`, `x-api-key: x`). The colon needs no following space (`password:x` is as much a header/JSON pair), and a quoted JSON key (`"password":"x"`) carries the colon inside the quotes' gap. */
const SECRET_BARE_HEADER = /\b(Authorization\s*:\s*)(?!(?:Bearer|Basic|Token)(?:\s+|$))("[^"\n]*"|'[^'\n]*'|\S+)/gi;
const SECRET_COLON = /\b"?([\w-]*(?:token|secret|password|passwd|api[-_]?key|key|credential)[\w-]*"?\s*:\s*)("[^"\n]*"|'[^'\n]*'|\S+)/gi;
/** A bare `Bearer <value>` with no header name in front of it. */
const SECRET_BEARER = /\b(Bearer\s+)("[^"\n]*"|'[^'\n]*'|\S+)/gi;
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
const SECRET_JSON = /("(?:[\w-]*(?:token|secret|password|passwd|api[-_]?key|key|credential|authorization)[\w-]*)"\s*:\s*")(?:[^"\\]|\\.)*(")/gi;
/** A bare credential value with no name in front of it: a GitHub fine-grained/PAT, classic
 * PAT and server-to-server tokens, an OpenAI project key, a Slack token, an AWS access-key id,
 * and a PEM header. These print alone in logs and process args, so the name-based patterns
 * above never see them; each prefix is distinctive enough never to match ordinary text. */
const SECRET_BARE = /(?:\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,255}|\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}|\bxox[bpras]-[A-Za-z0-9-]{10,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/g;

/**
 * Prefilter: most remote lines carry no credential shape, so skip all scans on those.
 * Every alternative must subsume its pattern: SECRET_CURL_USER also matches the attached
 * `-uuser:pass` spelling, so the hint is `-u` after whitespace/start, not `-u` + space/end.
 * Bare credential prefixes (`ghp_`, `sk-`, …) carry no name word, so they are hinted too.
 */
const REDACT_HINT = /token|secret|password|passwd|key|credential|authoriz|bearer|:\/\/|--user|ghp_|github_pat|sk-|xox[bpras]-|AKIA|ASIA|PRIVATE KEY|(?<!\S)-u/i;

/** Redact credential values before displaying process command lines and run logs. */
export function redact(line: string): string {
  if (!REDACT_HINT.test(line)) return line;
  // Colon shapes run before FLAG: FLAG's `\s+` separator would otherwise eat the spaced colon
  // of `x-api-key : v` as the value (emitting `x-api-key [redacted] v`, leaving the secret).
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

function scriptRunLog(id: string): string {
  const d = `~/.sortie/${id}`;
  return [
    `echo @@exit; cat ${d}/exit-code 2>/dev/null;`,
    `echo @@result; grep '^{' ${d}/run.log 2>/dev/null | tail -n 1;`,
    `echo @@runlog; tail -n ${LOG_TAIL_LINES} ${d}/run.log 2>/dev/null;`,
  ].join(" ");
}

/** The remote script for a profile; null when the profile has no panel beyond telemetry. */
export function probeScript(profile: string, id: string): string | null {
  if (!SESSION_ID.test(id)) throw new Error("invalid session id");
  let body: string;
  switch (profile) {
    case "shell":
      return null;
    case "gauntlet":
      // sortie ssh already cd's into the gauntlet checkout.
      body = [
        `echo @@commits; git log --oneline -n ${GIT_LOG_LINES} 2>/dev/null;`,
        `echo @@worktree; git status --short 2>/dev/null | head -n ${GIT_STATUS_LINES};`,
        // Match command names. Searching args also matched paths containing "gauntlet".
        `echo @@processes; ps -o pid,etimes,args -C gauntlet,microagent 2>/dev/null | tail -n +2 | cut -c1-${PS_ARGS_CHARS} | head -n 20;`,
        // cut -c is bytes in a C locale and characters elsewhere: the server re-cuts by grapheme (headChars in parseProbe).
      ].join(" ");
      break;
    case "k0s":
      body = [
        "echo @@processes; ps -eo pid,etimes,args 2>/dev/null | grep -E '[k]0s worker|[k]ubelet|[c]ontainerd' | cut -c1-200 | head -n 10;",
        `echo @@kubelet; curl -fsS --max-time 3 ${KUBELET_HEALTHZ} 2>&1;`,
        `echo @@datadir; ls ${K0S_DATA_DIR} 2>&1 | head -n 20;`,
        TAILSCALE_STATUS,
        scriptRunLog(id),
      ].join(" ");
      break;
    case "nomad":
      body = [
        `echo @@health; curl -fsS --max-time 3 '${NOMAD_API}/v1/agent/health?type=client' 2>&1;`,
        `echo @@agent; curl -fsS --max-time 3 ${NOMAD_API}/v1/agent/self 2>&1 | head -c 200000; echo;`,
        scriptRunLog(id),
      ].join(" ");
      break;
    case "blender":
      body = [
        `echo @@processes; ps -eo pid,etimes,args 2>/dev/null | grep '[b]lender ' | cut -c1-${BLENDER_PS_ARGS_CHARS} | head -n 5;`,
        scriptRunLog(id),
      ].join(" ");
      break;
    default:
      // bench, geekbench, a script profile (launched by path on 0.17, `--profile-file` before), or a profile this build has not met.
      body = scriptRunLog(id);
  }
  return `${body} echo @@end`;
}

export type Card =
  | { kind: "kv"; title: string; rows: [string, string][] }
  | { kind: "lines"; title: string; lines: string[] }
  | { kind: "progress"; title: string; done: number; total: number; label: string };

type NomadSelf = {
  member?: { Name?: string; Status?: string };
  config?: { Datacenter?: string; Client?: { NodeClass?: string } };
  stats?: { client?: Record<string, string> };
};

function nomadCards(agentJSON: string | undefined, health: string[]): Card[] {
  const cards: Card[] = [{ kind: "lines", title: "Client health", lines: health.length ? health : ["no answer from the client API"] }];
  if (!agentJSON) return cards;
  try {
    const a = JSON.parse(agentJSON) as NomadSelf;
    const c = a.stats?.client ?? {};
    // Remote JSON fields are untrusted types; only strings render, the rest say n/a.
    // A field can carry a lone surrogate via "\ud800" inside the JSON text, which the
    // line-level clean in parseProbe cannot see (the escape is six ASCII chars there):
    // clean the parsed string too, or the unpaired half reaches the wire.
    const s = (v: unknown): string => (typeof v === "string" && v ? replaceLoneSurrogates(v) : "n/a");
    cards.push({
      kind: "kv",
      title: "Nomad client",
      rows: [
        ["Node", s(a.member?.Name)],
        ["Datacenter", s(a.config?.Datacenter)],
        ["Node class", s(a.config?.Client?.NodeClass)],
        ["Known servers", s(c.known_servers)],
        ["Allocations", s(c.num_allocations)],
        ["Last heartbeat", s(c.last_heartbeat)],
      ],
    });
  } catch {
    cards.push({ kind: "lines", title: "Nomad client", lines: [headChars(agentJSON, 300)] });
  }
  return cards;
}

/** The fields of ipnstate.PeerStatus this card reads (tailscale.com/ipn/ipnstate). */
type TailscalePeer = { HostName?: string; Online?: boolean; Active?: boolean; CurAddr?: string; Relay?: string; PeerRelay?: string };

/** How packets reach a peer: a peer relay ahead of a direct address, DERP when neither is set. */
function peerPath(p: TailscalePeer): string {
  const str = (v: unknown): string => (typeof v === "string" ? replaceLoneSurrogates(v) : "");
  const peerRelay = str(p.PeerRelay);
  const curAddr = str(p.CurAddr);
  const relay = str(p.Relay);
  if (p.Online === false) return "offline";
  if (peerRelay) return `peer relay ${peerRelay}`;
  if (curAddr) return `direct ${curAddr}`;
  // tailscaled records a path only for a peer it exchanged packets with in the last two minutes.
  if (p.Active !== true) return `idle${relay ? `, home DERP ${relay}` : ""}`;
  return relay ? `DERP ${relay}` : "n/a";
}

/** One row per tailnet peer with its current path, so a worker that fell back from a peer relay to DERP shows. */
function tailscaleCard(statusJSON: string | undefined): Card | null {
  if (!statusJSON) return null; // no tailscaled on the machine
  try {
    const doc = JSON.parse(statusJSON) as { Peer?: Record<string, TailscalePeer> | null };
    // A null or non-object peer is one bad entry, not a reason to drop the card.
    // HostName is parsed JSON text: a "\ud800" escape inside it is a lone surrogate the
    // line-level clean cannot see, so clean the parsed value (see nomadCards).
    const peers = Object.values(doc.Peer ?? {}).filter((p): p is TailscalePeer => typeof p === "object" && p !== null);
    // Codepoint order, not localeCompare: this card is server-rendered, so its row order must not vary with the host locale/ICU.
    const rows = peers.map((p): [string, string] => [typeof p.HostName === "string" && p.HostName ? replaceLoneSurrogates(p.HostName) : "n/a", peerPath(p)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return rows.length ? { kind: "kv", title: "Tailscale paths", rows } : { kind: "lines", title: "Tailscale paths", lines: ["no peers"] };
  } catch {
    // not JSON: tailscale printed an error (stopped daemon, no permission), shown as it came
    return { kind: "lines", title: "Tailscale paths", lines: [headChars(statusJSON, 300)] };
  }
}

/** Blender renders FIRST..LAST and logs `Fra:N` per frame (profile_blender.sh). */
function blenderProgress(processes: string[], log: string[]): Card | null {
  const range = processes.join(" ").match(/-f\s+"?(\d+)\.\.(\d+)/);
  if (!range) return null;
  const first = Number(range[1]);
  const last = Number(range[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last < first) return null;
  let current: number | null = null;
  for (const l of log) {
    const m = l.match(/\bFra:(\d+)/);
    if (m) {
      const v = Number(m[1]);
      if (Number.isSafeInteger(v)) current = v;
    }
  }
  const total = last - first + 1;
  if (!Number.isSafeInteger(total) || total <= 0) return null;
  // `Fra:N` is logged when frame N starts rendering, so reaching frame `last` is not
  // finished and reaching `first` has one frame of progress, not zero: frames are
  // first..last inclusive, hence the +1 clamped to total.
  const done = current === null ? 0 : Math.min(total, Math.max(0, current - first + 1));
  return { kind: "progress", title: "Render", done, total, label: current === null ? "waiting for the first frame" : `frame ${current} of ${first}..${last}` };
}

function resultCard(line: string | undefined): Card | null {
  if (!line) return null;
  try {
    const r = JSON.parse(line) as Record<string, unknown>;
    // Parsed keys/values can carry a lone surrogate from a "\ud800" escape in the JSON text,
    // which the line-level clean in parseProbe cannot see (six ASCII chars there): clean here too.
    const rows: [string, string][] = Object.entries(r)
      .filter(([, v]) => v === null || ["string", "number", "boolean"].includes(typeof v))
      .map(([k, v]) => [replaceLoneSurrogates(k), v === null ? "n/a" : typeof v === "string" ? replaceLoneSurrogates(v) : String(v)]);
    return rows.length ? { kind: "kv", title: "Result", rows } : null;
  } catch {
    // A non-JSON result line is remote output, not a probe failure; the run log card shows it verbatim.
    return null;
  }
}

export function parseProbe(profile: string, output: string): Card[] {
  const s = splitFrames(output).frames[0];
  if (!s) return [{ kind: "lines", title: "Probe", lines: ["the probe printed no complete answer"] }];
  // Remote `cut -c` counts bytes under a C locale: re-cut here so no displayed line ends mid-character.
  const psLimit = profile === "blender" ? BLENDER_PS_ARGS_CHARS : PS_ARGS_CHARS;
  // Credential-flag values are redacted from every displayed remote line (processes, run log,
  // result, commits/worktree): a workload can print a flag-shaped secret anywhere it controls
  // output, not only in `ps` args. Redaction runs before the grapheme cut so a cut cannot
  // split a flag from its value and show the value alone. `result` JSON values pass through
  // redact() as text first, then resultCard filters to scalar fields.
  // Remote JSON (result fields, tailscale/nomad names) can carry a lone surrogate via "\ud800":
  // clean it at this one ingestion point so no card field reaches the wire with an unpaired half.
  // Memoized per section: `worktree`/`runlog` are read twice below (length check then card,
  // blender progress then card), and each re-read re-ran 8 regex redactions per line.
  const memo = new Map<string, string[]>();
  const get = (k: string): string[] => {
    let hit = memo.get(k);
    if (!hit) {
      hit = (s.get(k) ?? []).map((l) => (k === "processes" ? headChars(redact(replaceLoneSurrogates(l)), psLimit) : redact(replaceLoneSurrogates(l))));
      memo.set(k, hit);
    }
    return hit;
  };
  const cards: Card[] = [];
  const exit = get("exit")[0];
  if (s.has("exit")) {
    cards.push({ kind: "kv", title: "Profile", rows: [["Exit status", exit ?? "still running"]] });
  }
  switch (profile) {
    case "gauntlet":
      cards.push({ kind: "lines", title: "Commits on the machine", lines: get("commits") });
      cards.push({ kind: "lines", title: "Uncommitted work", lines: get("worktree").length ? get("worktree") : ["clean"] });
      cards.push({ kind: "lines", title: "Agents", lines: get("processes") });
      break;
    case "k0s":
      cards.push({ kind: "kv", title: "Worker", rows: [["Kubelet health", get("kubelet").join(" ") || "n/a"], ["Data dir entries", String(get("datadir").length)]] });
      cards.push({ kind: "lines", title: "Processes", lines: get("processes") });
      {
        const ts = tailscaleCard(get("tailscale")[0]);
        if (ts) cards.push(ts);
      }
      break;
    case "nomad":
      cards.push(...nomadCards(get("agent").join("\n") || undefined, get("health")));
      break;
    case "blender": {
      const p = blenderProgress(get("processes"), get("runlog"));
      if (p) cards.push(p);
      break;
    }
  }
  const result = resultCard(get("result")[0]);
  if (result) cards.push(result);
  if (s.has("runlog")) cards.push({ kind: "lines", title: "Run log", lines: get("runlog") });
  return cards;
}

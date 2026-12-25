/**
 * Profile panels: one `sortie ssh ID SCRIPT` per refresh, printing `@@name` sections that
 * parseProbe turns into cards. Paths follow sortie's remote layout: a script profile runs in
 * ~/.sortie/<id>, appends to run.log there and writes exit-code when it ends (launch.sh);
 * k0s keeps its data in /var/lib/k0s-sortie (profile_k0s.sh); nomad's client API listens on
 * 127.0.0.1:4646 (profile_nomad.sh).
 */
import { codepoint } from "../codepoint.ts";
import { defined } from "../defined.ts";
import { duration } from "../duration.ts";
import { splitFrames } from "./frames.ts";
import { requireSessionId } from "./session.ts";
import { headChars, headGraphemes, replaceLoneSurrogates } from "./text.ts";
import { redact, redactLines } from "./redact.ts";

const LOG_TAIL_LINES = 40;
const GIT_LOG_LINES = 15;
const GIT_STATUS_LINES = 40;
const NOMAD_API = "127.0.0.1:4646";
const KUBELET_HEALTHZ = "http://127.0.0.1:10248/healthz";
const K0S_DATA_DIR = "/var/lib/k0s-sortie";
// What a card shows of a process line, in graphemes (`headGraphemes` in parseProbe), never UTF-16
// units, so a line of 200 combining-mark characters is not halved to 100.
const PS_ARGS_CHARS = 200;
const BLENDER_PS_ARGS_CHARS = 300;
/** What the machine sends of it. Longer than what is shown: the shape of a credential must be whole when it is redacted. */
const PS_ARGS_BYTES = 8_000;
/** About 1,500 peers. A status cut here is no longer JSON and its card shows raw text. */
const TAILSCALE_JSON_BYTES = 2_000_000;
// A job can print a file on one line. All cuts together stay below the server's 8 MiB output cap, past
// which an answer loses its frame end. A result line cut here is no longer JSON and gets no card.
const LOG_LINE_BYTES = 100_000;
const RESULT_LINE_BYTES = 1_000_000;
/** Byte cap on the remote `agent/self` fetch: past it the card's JSON is cut rather than buffered unbounded. */
const NOMAD_SELF_BYTES = 200_000;
/**
 * Process listing as `pid etimes args` rows, for every probe card that reads processes.
 * `etimes` is procps-only (BSD ps has `etime`, BusyBox ps has neither, and BusyBox is what
 * a musl/Alpine machine ships): where it is missing, fall back to pid+args with elapsed 0.
 * BusyBox `ps` also rejects `-o` outright on common builds, so a third leg falls back
 * to bare `ps`, with `0` elapsed substituted: otherwise every process panel is empty
 * forever on such a machine. Its columns differ by build (`PID USER TIME COMMAND`, or
 * `PID USER VSZ STAT COMMAND` where `-o` is compiled out), so the command starts at the
 * header's COMMAND column, or at the fourth field where the header has none. Each leg's
 * output is captured and tested non-empty rather than trusting its exit status — an empty
 * listing still exits 0 through the awk pipe in POSIX sh (no pipefail). Header rows drop out on the numeric-pid test either way.
 */
const PSLIST =
  // `LC_ALL=C` on every awk leg (the Tailscale socket grep's pin below): the
  // `/^[0-9]+$/` header test is a collation range under a UTF-8 login locale,
  // and `substr` counts characters under a multibyte gawk but bytes under
  // mawk/BusyBox, so the args column start (and the byte cap the server
  // re-cuts by grapheme) would otherwise depend on the remote awk+locale.
  "pslist() { out=$(ps -eo pid,etimes,args 2>/dev/null | LC_ALL=C awk '$1 ~ /^[0-9]+$/ {print}'); if [ -n \"$out\" ]; then printf '%s\\n' \"$out\"; return 0; fi; out=$(ps -eo pid,args 2>/dev/null | LC_ALL=C awk '$1 ~ /^[0-9]+$/ {print $1, \"-\", substr($0, index($0,$2))}'); if [ -n \"$out\" ]; then printf '%s\\n' \"$out\"; return 0; fi; ps 2>/dev/null | LC_ALL=C awk '$1 ~ /^[0-9]+$/ {print $1, \"-\", substr($0, c ? c : index($0,$4)); next} !c {c=index($0,\"COMMAND\")}'; }; ";
/** Minimal images have no `ps`: an empty list then says nothing. */
const NO_PS = "command -v ps >/dev/null 2>&1 || echo @@nops;";
/**
 * Loopback HTTP fetch for the kubelet/nomad cards, by capability probe: curl where present,
 * else wget (BusyBox/musl images ship wget without curl; without the fallback the card would
 * show the login shell's `curl: not found` 127 in place of the API's own answer). With
 * neither, one plain line names the missing tool where the answer would have been. The kubelet
 * and Nomad end their answers without a newline, so one is added: a section header or the
 * frame end must start its own line. A proxy set for the login is skipped: it cannot reach this loopback.
 */
const fetchCmd = (url: string): string =>
  `(if command -v curl >/dev/null 2>&1; then curl -fsS --noproxy '*' --max-time 3 ${url}; echo; elif command -v wget >/dev/null 2>&1; then http_proxy= wget -q -O - -T 3 ${url}; echo; else echo 'curl or wget required'; fi) 2>&1`;
/**
 * Fetch from the Nomad client's API. A worker with TLS (profile_nomad.sh keeps its files in nomad-tls/)
 * serves HTTPS and requires a client certificate. The optional ACL token goes to curl on stdin, never
 * argv. That profile needs curl, so there is no wget leg for it.
 */
const nomadFetch = (id: string, path: string): string =>
  `(t=~/.sortie/${id}/nomad-tls; if [ -r "$t/key.pem" ]; then { [ ! -r "$t/token" ] || printf 'header = "X-Nomad-Token: %s"\\n' "$(cat "$t/token")"; } | curl -K - -fsS --noproxy '*' --max-time 3 --cacert "$t/ca.pem" --cert "$t/cert.pem" --key "$t/key.pem" 'https://${NOMAD_API}${path}'; echo; else ${fetchCmd(`'http://${NOMAD_API}${path}'`)}; fi) 2>&1`;
/**
 * `tailscale status --json`, on one line, from the tailscaled that is running, if one is: its
 * binary sits beside tailscaled and its socket is tailscaled's --socket (the k0s lab runs both
 * from a private directory: docs/labs/grok-tailscale-kubernetes.md in sortie).
 */
const TAILSCALE_STATUS = [
  "echo @@tailscale;",
  // `ps -eo args` is procps/BSD; BusyBox ps has no `-o` on common builds (it
  // prints usage, the grep finds nothing, the card stays empty forever), so
  // fall back to bare `ps` (same dialect split as PSLIST below, one tier less:
  // no etimes column is needed here, only the args line). `grep -v '@@'` drops the login shell
  // running this very script, whose text names tailscaled.
  "tsd=$(ps -eo args 2>/dev/null | grep '[t]ailscaled' | grep -v '@@' | head -n 1); [ -n \"$tsd\" ] || tsd=$(ps 2>/dev/null | grep '[t]ailscaled' | grep -v '@@' | head -n 1);",
  'if [ -n "$tsd" ]; then',
  // `ps` output is remote and untrusted: any local process can carry a tailscaled-looking args line, so the
  // beside-daemon client is trusted only when ps names an absolute daemon path and that client file is owned
  // by this user or root (a plant owned by another uid never runs; a same-uid plant gains nothing the probe
  // user could not already do); otherwise PATH lookup decides. The socket must be a plain absolute path.
  // POSIX awk word scan, not `grep -o`: `-o` is a GNU/BSD extension absent
  // from stripped BusyBox grep builds (common on musl remotes), where the
  // pick would silently go empty and the beside-daemon client never run.
  // `LC_ALL=C` on the daemon-pick awk (the socket grep pin below): field
  // splitting and the `/tailscaled/` word test must not ride the login
  // locale's collation/character rules on a UTF-8 remote.
  `daemon=$(printf '%s' "$tsd" | LC_ALL=C awk '{for(i=1;i<=NF;i++) if($i ~ /tailscaled/) {print $i; exit}}'); ts=tailscale; case "$daemon" in /*) cand="$(dirname "$daemon")/tailscale"; me=$(id -u); if [ -x "$cand" ]; then cown=$(stat -L -c %u "$cand" 2>/dev/null || stat -L -f %u "$cand" 2>/dev/null); if [ "$cown" = "$me" ] || [ "$cown" = "0" ]; then ts="$cand"; fi; fi;; esac;`,
  // `LC_ALL=C` on the socket-shape grep (the Paseo build grep's pin, paseo.ts): under a
  // UTF-8 collation `[A-Za-z]` is a collation range, not the ASCII letters, so a remote
  // login locale could admit a byte outside the named set (or refuse a name inside it).
  `sock=$(printf '%s' "$tsd" | sed -n 's/.*--socket[= ]\\([^ ]*\\).*/\\1/p'); printf '%s' "$sock" | LC_ALL=C grep -Eq '^/[A-Za-z0-9_./-]+$' || sock="";`,
  // Cut by `cut`, not `head -c N` (a GNU/BSD extension absent from POSIX head) or `dd bs=1` (seconds at this size).
  // `echo` ends the line: only GNU `cut` adds the newline that the input lacks, and on macOS the next header would join it.
  `{ "$ts" \${sock:+--socket="$sock"} status --json 2>&1 | tr -d '\\n'; echo; } | LC_ALL=C cut -c1-${TAILSCALE_JSON_BYTES};`,
  "fi;",
].join(" ");

/**
 * Passes on the process rows that are not another session's: several can run gauntlet on one server. run.sh sets
 * MICROAGENT_CONFIG in its session's directory and every agent inherits it. A process without it counts as this session's.
 */
const notOtherSessions = (id: string): string =>
  `while IFS= read -r l; do p=\${l#"\${l%%[0-9]*}"}; case $(tr '\\000' '\\n' 2>/dev/null < /proc/\${p%% *}/environ | grep '^MICROAGENT_CONFIG=') in *"/.sortie/${id}/"*) ;; *"/.sortie/"*) continue;; esac; printf '%s\\n' "$l"; done`;

function scriptRunLog(id: string): string {
  const d = `~/.sortie/${id}`;
  return [
    // Without an exit status or tmux session (sortie's `gone`: a reboot, say) nothing runs. Quoted: zsh expands a leading `=`.
    `echo @@exit; cat ${d}/exit-code 2>/dev/null || ! command -v tmux >/dev/null 2>&1 || tmux has-session -t '=sortie-${id}' 2>/dev/null || echo @@gone;`,
    `echo @@result; grep '^{' ${d}/run.log 2>/dev/null | tail -n 1 | LC_ALL=C cut -c1-${RESULT_LINE_BYTES};`,
    // A log line starting `@@` (a diff hunk) would read as a header, so it gains a space; `echo`
    // ends a line the job is still writing. A progress bar rewrites its line after a carriage return,
    // for hours: only the last state is sent, or the line outgrows the output cap and takes `@@end` with it.
    `echo @@runlog; tail -n ${LOG_TAIL_LINES} ${d}/run.log 2>/dev/null | LC_ALL=C sed -e 's/\r*$//' -e 's/.*\r//' -e 's/^@@/ @@/' | LC_ALL=C cut -c1-${LOG_LINE_BYTES}; echo;`,
  ].join(" ");
}

/** The remote script for a profile; null when the profile has no panel beyond telemetry. */
export function probeScript(profile: string, id: string): string | null {
  requireSessionId(id);
  let body: string;
  switch (profile) {
    case "shell":
      return null;
    case "gauntlet":
      // sortie ssh already cd's into the gauntlet checkout.
      body = [
        `echo @@commits; git log --oneline -n ${GIT_LOG_LINES} 2>/dev/null;`,
        // Without optional locks: a plain status takes index.lock, and an agent's commit in that moment fails.
        `echo @@worktree; { GIT_OPTIONAL_LOCKS=0 git status --porcelain 2>/dev/null || echo @@noworktree; } | head -n ${GIT_STATUS_LINES};`,
        // Match command names. Searching args also matched paths containing "gauntlet".
        // No `ps -C` (procps-only; BSD/BusyBox ps have no -C and would print usage
        // or nothing): list all, keep rows whose command word is exactly the agent.
        // `LC_ALL=C` on the process-match awk (the pslist/socket pins): the
        // field-3 basename test must not ride a UTF-8 login locale's rules.
        `echo @@processes; ${PSLIST}pslist | LC_ALL=C awk '{n=split($3,a,"/"); b=a[n]; if (b=="gauntlet"||b=="microagent") print}' | ${notOtherSessions(id)} | cut -c1-${PS_ARGS_BYTES} | head -n 20; ${NO_PS}`,
      ].join(" ");
      break;
    case "k0s":
      body = [
        // `grep -v '@@'`: this script's own shell names the kubelet section.
        `echo @@processes; ${PSLIST}pslist | grep -E '[k]0s worker|[k]ubelet|[c]ontainerd' | grep -v '@@' | cut -c1-${PS_ARGS_BYTES} | head -n 10; ${NO_PS}`,
        `echo @@kubelet; ${fetchCmd(KUBELET_HEALTHZ)};`,
        `echo @@datadir; ls ${K0S_DATA_DIR} 2>/dev/null | head -n 20; [ -r ${K0S_DATA_DIR} ] || echo @@nodatadir;`,
        TAILSCALE_STATUS,
        scriptRunLog(id),
      ].join(" ");
      break;
    case "nomad":
      body = [
        `echo @@health; ${nomadFetch(id, "/v1/agent/health?type=client")};`,
        // `dd bs=1 count=N` byte cap, not `head -c N` (a GNU/BSD extension
        // absent from POSIX head).
        `echo @@agent; ${nomadFetch(id, "/v1/agent/self")} | dd bs=1 count=${NOMAD_SELF_BYTES} 2>/dev/null; echo;`,
        scriptRunLog(id),
      ].join(" ");
      break;
    case "blender":
      body = [
        // Several sessions can render on one machine: launch.sh keeps this one's pid, except in a container.
        `echo @@processes; ${PSLIST}pslist | LC_ALL=C awk -v p="$(cat ~/.sortie/${id}/profile.pid 2>/dev/null)" '/[b]lender / && (p == "" || $1 == p)' | cut -c1-${PS_ARGS_BYTES} | head -n 5; ${NO_PS}`,
        scriptRunLog(id),
      ].join(" ");
      break;
    default:
      // bench, geekbench, a custom script profile, or a profile this build has not met.
      body = scriptRunLog(id);
  }
  return `${body} echo @@end`;
}

export type Card =
  | { kind: "kv"; title: string; rows: [string, string][]; paths?: string[] }
  | { kind: "lines"; title: string; lines: string[] }
  | { kind: "progress"; title: string; done: number; total: number; label: string };

type NomadSelf = {
  config?: { NodeName?: unknown; Datacenter?: unknown; Client?: { NodeClass?: unknown } };
  stats?: { client?: Record<string, unknown> };
};

/** A parsed JSON value as a record, or `null` when it is anything else: a cast alone would let `null`/`"x"` through as an object. */
const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const jsonRecord = (text: string): Record<string, unknown> | null => record(JSON.parse(text));

/** Remote text that should have been JSON, as a card shows it: cleaned and redacted, then cut. */
const rawText = (text: string): string => headChars(redact(replaceLoneSurrogates(text)), 300);

/** Takes the answer as received: redacting JSON text first breaks it at fields such as `TokenTTL`. */
function nomadCards(agentJSON: string | undefined, health: string[]): Card[] {
  const cards: Card[] = [{ kind: "lines", title: "Client health", lines: health.length ? health : ["no answer from the client API"] }];
  if (!agentJSON) return cards;
  try {
    const parsed = jsonRecord(agentJSON);
    if (!parsed) throw new Error("agent JSON is not an object");
    const a = parsed as NomadSelf;
    const c = (typeof a.stats?.client === "object" && a.stats.client !== null ? a.stats.client : {}) as Record<string, unknown>;
    // Remote JSON fields are untrusted types; only strings render, the rest say n/a.
    // A field can carry a lone surrogate via "\ud800" inside the JSON text, which the
    // line-level clean in parseProbe cannot see (the escape is six ASCII chars there):
    // clean the parsed string too, or the unpaired half reaches the wire.
    // Redacted after parse, like resultCard: a `\uXXXX` escape in the JSON text hides the
    // credential shape from the line-level redact in parseProbe, and parse restores it.
    const s = (v: unknown): string => (typeof v === "string" && v ? redact(replaceLoneSurrogates(v)) : "n/a");
    cards.push({
      kind: "kv",
      title: "Nomad client",
      rows: [
        // `member` is for servers and empty on a client; NodeName is empty unless NODE_NAME set it.
        ["Node", s(a.config?.NodeName || c.node_id)],
        ["Datacenter", s(a.config?.Datacenter)],
        ["Node class", s(a.config?.Client?.NodeClass)],
        ["Known servers", s(c.known_servers)],
        ["Allocations", s(c.num_allocations)],
        ["Last heartbeat", s(c.last_heartbeat)],
      ],
    });
  } catch {
    cards.push({ kind: "lines", title: "Nomad client", lines: [rawText(agentJSON)] });
  }
  return cards;
}

/** The fields of ipnstate.PeerStatus this card reads (tailscale.com/ipn/ipnstate). */
type TailscalePeer = { HostName?: string; Online?: boolean; Active?: boolean; CurAddr?: string; Relay?: string; PeerRelay?: string };

/** How packets reach a peer: a peer relay ahead of a direct address, DERP when neither is set. */
function peerPath(p: TailscalePeer): [kind: string, label: string] {
  const str = (v: unknown): string => (typeof v === "string" ? redact(replaceLoneSurrogates(v)) : "");
  const peerRelay = str(p.PeerRelay);
  const curAddr = str(p.CurAddr);
  const relay = str(p.Relay);
  if (p.Online === false) return ["Offline", "offline"];
  if (peerRelay) return ["Peer relay", `peer relay ${peerRelay}`];
  if (curAddr) return ["Direct", `direct ${curAddr}`];
  // tailscaled records a path only for a peer it exchanged packets with in the last two minutes.
  if (p.Active !== true) return ["Idle", `idle${relay ? `, home DERP ${relay}` : ""}`];
  return relay ? ["DERP", `DERP ${relay}`] : ["Unknown", "n/a"];
}

/** One row per tailnet peer with its current path, so a worker that fell back from a peer relay to DERP shows. Takes the status as received (see nomadCards): `PublicKey` is in every peer. */
function tailscaleCard(statusJSON: string | undefined): Card | null {
  if (!statusJSON) return null; // no tailscaled on the machine
  try {
    // From the first brace: a client newer than the running tailscaled prints a warning ahead of the JSON.
    const doc = jsonRecord(statusJSON.slice(Math.max(0, statusJSON.indexOf("{"))));
    if (!doc) throw new Error("tailscale status JSON is not an object");
    // Stopped, logged out or its key expired: the peers of the last session are still listed, all idle, but none can be reached.
    if (typeof doc.BackendState === "string" && doc.BackendState !== "Running") {
      return { kind: "lines", title: "Tailscale paths", lines: [`not connected: ${rawText(doc.BackendState)}`] };
    }
    // A null or non-object peer is one bad entry, not a reason to drop the card.
    // HostName is parsed JSON text: a "\ud800" escape inside it is a lone surrogate the
    // line-level clean cannot see, so clean the parsed value (see nomadCards).
    const peerMap = typeof doc.Peer === "object" && doc.Peer !== null ? (doc.Peer as Record<string, unknown>) : {};
    const peers = Object.values(peerMap).filter((p): p is TailscalePeer => typeof p === "object" && p !== null && !Array.isArray(p));
    // Codepoint order, not localeCompare: this card is server-rendered, so its row order must not vary with the host locale/ICU.
    if (!peers.length) return { kind: "lines", title: "Tailscale paths", lines: ["no peers"] };
    const entries = peers.map(p => ({
      name: typeof p.HostName === "string" && p.HostName ? redact(replaceLoneSurrogates(p.HostName)) : "n/a",
      path: peerPath(p),
    })).sort((a, b) => codepoint(a.name, b.name));
    return {
      kind: "kv", title: "Tailscale paths",
      rows: entries.map(({ name, path }) => [name, path[1]]),
      paths: entries.map(({ path }) => path[0]),
    };
  } catch {
    // not JSON: tailscale printed an error (stopped daemon, no permission), shown as it came
    return { kind: "lines", title: "Tailscale paths", lines: [rawText(statusJSON)] };
  }
}

/** Blender renders FIRST..LAST (profile_blender.sh) and logs `Fra:N` per frame, `Fra: N` since 5.0. */
function blenderProgress(processes: string[], log: string[]): Card | null {
  const range = processes.join(" ").match(/-f\s+"?(\d+)\.\.(\d+)/);
  if (!range) return null;
  const first = Number(range[1]);
  const last = Number(range[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last < first) return null;
  let current: number | null = null;
  for (const l of log) {
    const m = l.match(/\bFra: ?(\d+)/);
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
  return { kind: "progress", title: "Render", done, total, label: current === null ? "waiting for the first frame" : `frame ${current} of ${first} to ${last}` };
}

/** Keeps an integer past 2^53 (a time in nanoseconds, a 64-bit seed) exact: a number would change its last digits. */
const exactInteger = (_key: string, v: unknown, { source = "" }: { source?: string }): unknown =>
  Number.isInteger(v) && !Number.isSafeInteger(v) && /^-?\d+$/.test(source) ? BigInt(source) : v;

/**
 * A result field's displayed value. A field named like a credential hides its string or number, except a
 * number whose name has only a plural (`tokens_per_s`, `keys_checked`), which counts something.
 */
function resultValue(key: string, v: unknown): string {
  if (v === null) return "n/a";
  const number = typeof v === "number" || typeof v === "bigint";
  const name = number ? key.replace(/tokens|keys/gi, "") : key;
  const hideable = typeof v === "string" || number;
  if (hideable && redact(`${name}: x`) !== `${redact(name)}: x`) return "[redacted]";
  return typeof v === "string" ? redact(replaceLoneSurrogates(v)) : String(v);
}

/** Takes the line as received (see nomadCards): redacted text is not JSON once a field is named like a credential. */
function resultCard(line: string | undefined): Card | null {
  if (!line) return null;
  try {
    const r = record(JSON.parse(line, exactInteger));
    if (!r) return null;
    // Parsed keys/values can carry a lone surrogate from a "\ud800" escape in the JSON text,
    // which the line-level clean in parseProbe cannot see (six ASCII chars there): clean here too.
    // Redacted after parse as well: a JSON `\uXXXX` escape hides the credential shape in the
    // text, and JSON.parse restores it (`token\u003d…`).
    const clean = (text: string): string => redact(replaceLoneSurrogates(text));
    const row = (k: string, v: unknown, unit?: unknown): [string, string][] =>
      v === null || ["string", "number", "bigint", "boolean"].includes(typeof v)
        ? [[clean(k), resultValue(k, v) + (typeof unit === "string" ? ` ${clean(unit)}` : "")]]
        : [];
    // sortie's `bench` and `geekbench` report what they measured one level down. It leads, in the
    // report's order: the fleet board shows a card's first rows only.
    const measured = (Array.isArray(r.metrics) ? r.metrics : []).map(record).flatMap((m) => (typeof m?.name === "string" ? row(m.name, m.value, m.unit) : []));
    const geekbench = record(r.geekbench);
    if (geekbench) measured.push(...["single_core_score", "multi_core_score", "result_url"].flatMap((k) => row(k, geekbench[k])));
    // Name order, not JSON key order: the same result object spelled in any key
    // order replays byte-for-byte (a replay cannot fix the writer's key order).
    const rows = measured.concat(
      Object.entries(r).flatMap(([k, v]) => row(k, v)).sort((a, b) => codepoint(a[0], b[0]) || codepoint(a[1], b[1])),
    );
    return rows.length ? { kind: "kv", title: "Result", rows } : null;
  } catch {
    // A non-JSON result line is remote output, not a probe failure; the run log card shows it verbatim.
    return null;
  }
}

/** `pslist` rows as aligned columns under a header. A row in any other form leaves the list as it came. */
function processCard(title: string, lines: string[], noPs: boolean): Card {
  const rows = lines.map((l) => /^\s*(\d+)\s+(\d+|-)\s+(.*)$/.exec(l));
  if (!lines.length || rows.includes(null)) return { kind: "lines", title, lines: lines.length ? lines : [noPs ? "n/a, this machine has no ps command" : "none found"] };
  const table = [["PID", "AGE", "COMMAND"], ...rows.map((r) => [defined(r?.[1]), r?.[2] === "-" ? "n/a" : duration(Number(r?.[2])), defined(r?.[3])])];
  const width = (column: number) => Math.max(...table.map((row) => defined(row[column]).length));
  const [pid, age] = [width(0), width(1)];
  return { kind: "lines", title, lines: table.map(([p = "", a = "", command = ""]) => `${p.padStart(pid)}  ${a.padStart(age)}  ${command}`) };
}

/** Cards for one profile's probe output (`probeScript`): remote text is surrogate-cleaned and credential-redacted before any line reaches a card. No complete `@@` frame reads as one "the probe printed no complete answer" card, never as empty data. */
export function parseProbe(profile: string, output: string): Card[] {
  const s = splitFrames(output).frames[0];
  if (!s) return [{ kind: "lines", title: "Probe", lines: ["the probe printed no complete answer"] }];
  // Cut by grapheme, so no displayed line ends mid-character.
  const psLimit = profile === "blender" ? BLENDER_PS_ARGS_CHARS : PS_ARGS_CHARS;
  // Credential-flag values are redacted from every displayed remote line (processes, run log,
  // result, commits/worktree): a workload can print a flag-shaped secret anywhere it controls
  // output, not only in `ps` args. Redaction runs before the grapheme cut so a cut cannot
  // split a flag from its value and show the value alone. JSON sections (result, tailscale,
  // agent) go to their cards as received and are cleaned and redacted there, field by field.
  // Memoized per section: `worktree`/`runlog` are read twice below (length check then card,
  // blender progress then card), and each re-read re-ran 8 regex redactions per line.
  const memo = new Map<string, string[]>();
  const get = (k: string): string[] => {
    let hit = memo.get(k);
    if (!hit) {
      hit = redactLines((s.get(k) ?? []).map(replaceLoneSurrogates));
      if (k === "processes") hit = hit.map((l) => headGraphemes(l, psLimit));
      memo.set(k, hit);
    }
    return hit;
  };
  const cards: Card[] = [];
  const exit = get("exit")[0];
  if (s.has("exit")) {
    cards.push({ kind: "kv", title: "Profile", rows: [["Exit status", exit ?? (s.has("gone") ? "n/a (no tmux session)" : "still running")]] });
  }
  switch (profile) {
    case "gauntlet":
      cards.push({ kind: "lines", title: "Commits on the machine", lines: get("commits") });
      cards.push({ kind: "lines", title: "Uncommitted work", lines: get("worktree").length ? get("worktree") : [s.has("noworktree") ? "n/a" : "clean"] });
      cards.push(processCard("Agents", get("processes"), s.has("nops")));
      break;
    case "k0s":
      cards.push({ kind: "kv", title: "Worker", rows: [["Kubelet health", get("kubelet").join(" ") || "n/a"], ["Data dir entries", s.has("nodatadir") ? "n/a" : String(get("datadir").length)]] });
      cards.push(processCard("Processes", get("processes"), s.has("nops")));
      {
        const ts = tailscaleCard(s.get("tailscale")?.[0]);
        if (ts) cards.push(ts);
      }
      break;
    case "nomad":
      cards.push(...nomadCards(s.get("agent")?.join("\n") || undefined, get("health")));
      break;
    case "blender": {
      const p = blenderProgress(get("processes"), get("runlog"));
      if (p) cards.push(p);
      break;
    }
  }
  const result = resultCard(s.get("result")?.[0]);
  if (result) cards.push(result);
  if (s.has("runlog")) cards.push({ kind: "lines", title: "Run log", lines: get("runlog") });
  return cards;
}

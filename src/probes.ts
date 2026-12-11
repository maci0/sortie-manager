/**
 * Profile panels: one `sortie ssh ID SCRIPT` per refresh, printing `@@name` sections that
 * parseProbe turns into cards. Paths follow sortie's remote layout: a script profile runs in
 * ~/.sortie/<id>, appends to run.log there and writes exit-code when it ends (launch.sh);
 * k0s keeps its data in /var/lib/k0s-sortie (profile_k0s.sh); nomad's client API listens on
 * 127.0.0.1:4646 (profile_nomad.sh).
 */
import { splitFrames } from "./stats.ts";
import { SESSION_ID } from "./sortie.ts";

const LOG_TAIL_LINES = 40;
const GIT_LOG_LINES = 15;
const GIT_STATUS_LINES = 40;
const NOMAD_API = "http://127.0.0.1:4646";
const KUBELET_HEALTHZ = "http://127.0.0.1:10248/healthz";
const K0S_DATA_DIR = "/var/lib/k0s-sortie";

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
  // The ID is spliced into a shell command: only sortie's digit-and-hyphen format passes.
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
        "echo @@processes; ps -eo pid,etimes,args 2>/dev/null | grep -E '[g]auntlet|[m]icroagent' | head -n 20;",
      ].join(" ");
      break;
    case "k0s":
      body = [
        "echo @@processes; ps -eo pid,etimes,args 2>/dev/null | grep -E '[k]0s worker|[k]ubelet|[c]ontainerd' | cut -c1-200 | head -n 10;",
        `echo @@kubelet; curl -fsS --max-time 3 ${KUBELET_HEALTHZ} 2>&1;`,
        `echo @@datadir; ls ${K0S_DATA_DIR} 2>&1 | head -n 20;`,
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
        "echo @@processes; ps -eo pid,etimes,args 2>/dev/null | grep '[b]lender ' | cut -c1-300 | head -n 5;",
        scriptRunLog(id),
      ].join(" ");
      break;
    default:
      // bench, geekbench, a --profile-file script, or a profile this build has not met.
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
    cards.push({
      kind: "kv",
      title: "Nomad client",
      rows: [
        ["Node", a.member?.Name ?? "n/a"],
        ["Datacenter", a.config?.Datacenter ?? "n/a"],
        ["Node class", a.config?.Client?.NodeClass || "n/a"],
        ["Known servers", c.known_servers ?? "n/a"],
        ["Allocations", c.num_allocations ?? "n/a"],
        ["Last heartbeat", c.last_heartbeat ?? "n/a"],
      ],
    });
  } catch {
    cards.push({ kind: "lines", title: "Nomad client", lines: [agentJSON.slice(0, 300)] });
  }
  return cards;
}

/** Blender renders FIRST..LAST and logs `Fra:N` per frame (profile_blender.sh). */
function blenderProgress(processes: string[], log: string[]): Card | null {
  const range = processes.join(" ").match(/-f\s+"?(\d+)\.\.(\d+)/);
  if (!range) return null;
  const first = Number(range[1]);
  const last = Number(range[2]);
  let current: number | null = null;
  for (const l of log) {
    const m = l.match(/\bFra:(\d+)/);
    if (m) current = Number(m[1]);
  }
  const total = last - first + 1;
  const done = current === null ? 0 : Math.min(total, Math.max(0, current - first));
  return { kind: "progress", title: "Render", done, total, label: current === null ? "waiting for the first frame" : `frame ${current} of ${first}..${last}` };
}

function resultCard(line: string | undefined): Card | null {
  if (!line) return null;
  try {
    const r = JSON.parse(line) as Record<string, unknown>;
    const rows: [string, string][] = Object.entries(r)
      .filter(([, v]) => v === null || ["string", "number", "boolean"].includes(typeof v))
      .map(([k, v]) => [k, v === null ? "n/a" : String(v)]);
    return rows.length ? { kind: "kv", title: "Result", rows } : null;
  } catch {
    return null;
  }
}

export function parseProbe(profile: string, output: string): Card[] {
  const s = splitFrames(output).frames[0];
  if (!s) return [{ kind: "lines", title: "Probe", lines: ["the probe printed no complete answer"] }];
  const get = (k: string) => s.get(k) ?? [];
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

/**
 * The page of one machine: what it is doing now, what needs attention and the figures of its run;
 * under the instruments of `web/telemetry.ts` the rest of the run, its profile's cards and its facts.
 * Loaded with `machine.css` before the page is shown, so nothing on it moves when they arrive.
 */
import { codepoint } from "../codepoint.ts";
import { isGone } from "../machinestate.ts";
import { TREND_SPANS } from "../trend.ts";
import type { AgentTelemetry } from "./agent-telemetry.ts";
import { formatCount } from "./bytes.ts";
import { adoptStyles, dd, el, errMessage, isProcessList, refocus, remoteText, valueUnit } from "./dom.ts";
import { sparkline } from "./instrument.ts";
import styles from "./machine.css" with { type: "text" };
import type { Card, Item, Run } from "./types.ts";
import { COLORS, lampOf, type Lamp } from "./viz/model.ts";

adoptStyles(styles);

const na = "n/a";
/** Stands for a figure until the first answer. */
const asking = "…";
export type Status = { run: string | null; machine: string; machine_error: string | null };
export type Info = { kernel: string; hostname: string; cpus: number; cpuModel: string | null; os: string | null; pageKiB: number | null };
export type RunAnswer = Run | { error: string };
export type GrokUsage = {
  id: string;
  delta?: boolean;
  source?: string;
  cache_read_tokens: number;
  cache_write_tokens: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_hit_percent: number | null;
  model_steps: number;
  followups: number;
  launch_tokens: number;
  followup_tokens: number;
};

/** The exit code in a run state such as "exited 143", or null while it runs or is not known. */
export function exitCode(run: string | null | undefined): number | null {
  const code = /^exited (-?\d+)$/.exec(run ?? "")?.[1];
  return code === undefined ? null : Number(code);
}

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What the heading says after the name: the state in one word, then for how long and what the machine is doing. Its token rate is a figure below. */
export function nowLine(i: Item, status: Status | undefined, run: RunAnswer | undefined, up: string): { word: string; rest: string } {
  const known = up !== na;
  if (i.machine !== "running") return { word: capital(i.machine), rest: known ? ` · launched ${up} ago` : "" };
  const code = exitCode(status?.run);
  const rest: string[] = [];
  if (code !== null) rest.push(code ? `run ended with exit ${code}` : "run finished");
  else if (status?.run === "disabled") rest.push("no profile runs");
  else if (status?.run === "gone") rest.push("no run found");
  else if (run && !("error" in run)) rest.push(run.inFlight ? `${plural(run.inFlight, "review")} in flight` : "no review in flight");
  return { word: "Running", rest: [known ? ` for ${up}` : "", ...rest].join(" · ") };
}

/** `told`: a toast or the telemetry line has announced it already. */
export type Trouble = { tone: Lamp; text: string; next: string; told?: true };

/** What needs attention, worst first: the machine, its run, then what telemetry shows. */
export function attention(i: Item, status: Status | undefined, run: RunAnswer | undefined, live: readonly string[], stream: string): Trouble[] {
  const out: Trouble[] = [];
  const gauntlet = i.profile === "gauntlet";
  const clone = "Clone launches a new one with the same settings.";
  // Pull reads over SSH, so it needs the machine to answer.
  const again = `Terminals, desktop, telemetry and the profile need a running machine. ${gauntlet ? "Pull work succeeds only if it still answers, and Release deletes what you have not pulled." : "Release removes it for good."} ${clone}`;
  const code = exitCode(status?.run);
  if (i.machine === "failed") out.push({ tone: "failed", text: "This machine failed.", next: again });
  else if (i.machine === "refused") out.push({ tone: "failed", text: "The provider refused to start this machine.", next: `Release removes it from the fleet. ${clone}` });
  else if (i.machine === "stopped") out.push({ tone: "idle", text: "This machine is stopped.", next: again });
  else if (i.machine === "finished") out.push({ tone: "caution", text: "The agent finished its turn.", next: `The machine answers until its provider recycles it. ${gauntlet ? "Pull the work, then release it." : "Release it once you have what you need."}` });
  else if (i.machine === "unknown" || status?.machine_error) out.push({ tone: "caution", text: `sortie could not ask this machine${status?.machine_error ? `: ${status.machine_error}` : ""}.`, next: "What you see may be old. Refresh fleet, under the map, asks again." });
  const unread = /^unknown \((.*)\)$/s.exec(status?.run ?? "")?.[1];
  if (i.machine === "running" && status?.run === "gone") out.push({ tone: "caution", text: "This machine has no run: neither a tmux session nor an exit code.", next: "It may still be starting. If the run was there before, the machine has restarted. Refresh fleet, under the map, asks again." });
  if (i.machine === "running" && unread) out.push({ tone: "caution", text: `The state of the run could not be read: ${unread}.`, next: "Refresh fleet, under the map, asks again." });
  if (code && !isGone(i.machine)) out.push({ tone: "failed", text: `The run ended with exit ${code}.`, next: "Logs and Artifacts show what it left." });
  for (const text of live) out.push({ tone: "failed", text: `${capital(text.replace(/ \((.*)\)$/, ", $1"))}.`, next: "", told: true });
  if (run && "error" in run) out.push({ tone: "caution", text: `The run's figures could not be read: ${run.error}.`, next: "They are read again every minute." });
  if (stream) out.push({ tone: "caution", text: `${stream}.`, next: "", told: true });
  const rank: Lamp[] = ["failed", "caution", "idle", "running"];
  return out.sort((a, b) => rank.indexOf(a.tone) - rank.indexOf(b.tone));
}

/** One figure: its name, the number with its unit, and a short note, whose line is there without one too. */
function figure(name: string, text: string, note: (Node | string)[] = [], kind = ""): HTMLElement {
  const missing = text === na || text === asking;
  const [value, ...unit] = missing ? [text] : valueUnit(text);
  return el("div", { className: `figure ${kind}` },
    el("span", { className: "figure-name" }, name),
    el("span", { className: "figure-line" }, el("span", { className: missing ? "figure-value missing" : "figure-value" }, value ?? ""), ...unit),
    el("span", { className: "figure-note" }, ...note),
  );
}

/** Reviews by outcome, without those that count zero. What went wrong keeps the color of its state. */
function outcomes(r: Run): (Node | string)[] {
  const parts = [["ok", r.ok, ""], ["failed", r.failed, "bad"], ["timed out", r.timeouts, "caution"], ["skipped", r.skipped, ""], ["other", r.other, ""]] as const;
  return parts.filter(([, n]) => n > 0).flatMap(([name, n, tone], k) => [k ? ", " : "", el("span", { className: `whole ${tone}` }, `${n.toLocaleString()} ${name}`)]);
}

/** Shades for the parts of one bar. No lamp color is among them: a red part would read as a failure. */
const SHADES = [COLORS.trace, COLORS.trace3, COLORS.trace2, COLORS.idle, COLORS.dim];

/** Tokens per agent as parts of one bar, or `none` in its place. A single agent has no parts to compare. */
function agentShares(byAgent: Run["byAgent"], none: string): HTMLElement {
  // Name order breaks ties, so the parts are a pure function of the run's agents, not of JSON key order.
  const agents = Object.entries(byAgent).sort((a, b) => b[1].tokens - a[1].tokens || codepoint(a[0], b[0]));
  const total = agents.reduce((n, [, a]) => n + a.tokens, 0);
  const color = (k: number) => SHADES[Math.min(k, SHADES.length - 1)] ?? "";
  const bar = el("div", { className: "shares", "aria-hidden": "true" });
  const key = el("ul", { className: "shares-key" });
  agents.forEach(([name, a], k) => {
    const mark = el("span", { className: "swatch", "aria-hidden": "true" });
    mark.style.background = color(k);
    if (total > 0 && a.tokens > 0) {
      const part = el("span");
      part.style.flexGrow = String(a.tokens / total);
      part.style.background = color(k);
      bar.append(part);
    }
    key.append(el("li", {}, ...(agents.length > 1 ? [mark] : []), remoteText(el("span", {}, name)), el("b", {}, formatCount(a.tokens)), ...(total > 0 && agents.length > 1 ? [el("span", { className: "unit" }, `${Math.round((a.tokens / total) * 100)}%`)] : [])));
  });
  return el("div", { className: "figure agents" },
    el("span", { className: "figure-name" }, "Tokens by agent"),
    ...(bar.childElementCount > 1 ? [bar] : []),
    agents.length ? key : el("span", { className: "missing" }, none),
  );
}

const COMMIT_LINE = /^([0-9a-f]{7,40}) (.*)$/;

export type PageDeps = {
  /** Opens a terminal with the commit `sha`. */
  showCommit(sha: string): void;
  /** Elapsed time since a stamp, and the stamp in local words; both n/a when it names no instant. */
  since(iso: string): string;
  localTime(iso: string): string;
  /** The time of today, else the day: it has room for one line. */
  shortTime(iso: string): string;
  /** Reads on-demand Grok token usage for a session. */
  readUsage?(id: string): Promise<GrokUsage>;
};

export type MachinePage = {
  /** The heading's line and the list of troubles. `stream` says why no samples come, `samples` how many have. */
  head(i: Item, status: Status | undefined, run: RunAnswer | undefined, live: readonly string[], stream: string, samples: number): void;
  facts(i: Item, status: Status | undefined): void;
  /** Null takes the last machine's host away until this one has named itself. */
  host(info: Info | null): void;
  uptime(text: string): void;
  /** The figures of the run. `expected`: this machine has a run to answer for, so its place is kept until it does. */
  run(expected: boolean, r: RunAnswer | undefined, traces: AgentTelemetry | undefined): void;
  /** Shows or resets the on-demand Grok token usage card. */
  usage(id: string | null, available: boolean): void;
  /** Says that the first cards are on their way, in the room that the last machine's cards of this profile took. */
  asking(profile: string): void;
  /** One line in place of the cards. */
  note(text: string, bad?: boolean): void;
  cards(cards: Card[]): void;
};

export function mountMachine($: (id: string) => HTMLElement, deps: PageDeps): MachinePage {
  const { since, localTime, shortTime } = deps;
  const now = el("p", { id: "machine-now" });
  $("machine-title").after(now);
  const session = el("dl", { id: "facts" });
  let factsText = "";
  const host = el("dl", { id: "kernel" });
  const uptime = el("dd");
  $("busiest").after(el("section", { className: "sheet", id: "about" }, el("h3", {}, "Session and host"), el("div", { className: "sheet-columns" }, session, host)));
  const usageRefresh = el("button", { type: "button", className: "mini", id: "grok-usage-refresh" }, "Refresh usage") as HTMLButtonElement;
  const usageSource = el("span", { className: "hint", id: "grok-usage-source" });
  const usageStatus = el("p", { className: "status-line", id: "grok-usage-status", role: "status" });
  const usageGrid = el("dl", { className: "readings", id: "grok-usage-grid" });
  const usageCard = el("details", { className: "card", id: "grok-usage", hidden: true },
    el("summary", {}, el("h3", {}, "Grok token usage")),
    el("div", { className: "row", id: "grok-usage-controls" }, usageRefresh, usageSource),
    usageStatus,
    usageGrid,
  ) as HTMLDetailsElement;
  document.getElementById("job-timeline")?.before(usageCard);
  let usageId: string | null = null;
  let usageLoadedId: string | null = null;
  let usageGen = 0;

  async function loadUsage(id: string) {
    if (!deps.readUsage) return;
    const gen = ++usageGen;
    usageRefresh.disabled = true;
    usageRefresh.textContent = "Reading usage…";
    usageStatus.className = "status-line";
    usageStatus.textContent = "Reading Grok token usage…";
    try {
      const u = await deps.readUsage(id);
      if (gen !== usageGen || id !== usageId) return;
      usageLoadedId = id;
      usageStatus.textContent = "";
      usageSource.textContent = u.source ? `Source: ${u.source}` : "";
      const num = (v: unknown): string => (typeof v === "number" && Number.isFinite(v) ? formatCount(v) : na);
      const count = (v: unknown): string => (typeof v === "number" && Number.isFinite(v) ? v.toLocaleString() : na);
      const hit = typeof u.cache_hit_percent === "number" && Number.isFinite(u.cache_hit_percent) ? `${u.cache_hit_percent.toFixed(1)}%` : na;
      const rows: [string, string][] = [
        ["Total tokens", num(u.total_tokens)],
        ["Launch tokens", num(u.launch_tokens)],
        ["Follow-up tokens", num(u.followup_tokens)],
        ["Cache read", num(u.cache_read_tokens)],
        ["Cache write", num(u.cache_write_tokens)],
        ["Cache hit", hit],
        ["Input tokens", num(u.input_tokens)],
        ["Output tokens", num(u.output_tokens)],
        ["Model steps", count(u.model_steps)],
        ["Follow-ups", count(u.followups)],
      ];
      usageGrid.replaceChildren(...rows.map(([k, v]) => el("div", {}, el("dt", {}, k), dd(v))));
    } catch (e) {
      if (gen !== usageGen || id !== usageId) return;
      usageStatus.className = "status-line bad";
      usageStatus.textContent = `Could not read Grok token usage: ${errMessage(e)}. Press Refresh usage to try again.`;
    } finally {
      if (gen === usageGen) {
        usageRefresh.disabled = false;
        usageRefresh.textContent = "Refresh usage";
      }
    }
  }
  usageCard.addEventListener("toggle", () => {
    if (usageCard.open && usageId && usageLoadedId !== usageId) void loadUsage(usageId);
  });
  usageRefresh.addEventListener("click", () => {
    if (usageId) void loadUsage(usageId);
  });
  let said = "";
  let listed = "";
  let lastRunSnap = "";
  let room = { profile: "", height: 0 };

  const fact = (name: string, value: HTMLElement) => el("div", { className: "fact" }, el("dt", {}, name), value);

  /** Heading and list of troubles, each redrawn only when it says something else: a poll must not take a text selection, nor repeat itself to a screen reader. */
  function head(i: Item, status: Status | undefined, run: RunAnswer | undefined, live: readonly string[], stream: string, samples: number): void {
    const gone = isGone(i.machine);
    const { word, rest } = nowLine(i, status, run, since(i.created));
    const list = attention(i, status, run, live, gone ? "" : stream);
    $("machine-body").classList.toggle("gone", gone);
    $("machine-body").classList.toggle("silent", Boolean(stream) && !samples);
    const line = JSON.stringify([i.machine, word, rest]);
    if (line !== said) {
      said = line;
      now.className = lampOf(i.machine);
      now.replaceChildren(el("strong", {}, word), rest);
    }
    const all = JSON.stringify([i.id, list]);
    if (all === listed) return;
    listed = all;
    $("troubles").replaceChildren(...list.map(({ tone, text, next, told }) => el("li", { className: tone, "aria-live": told ? "off" : "polite" },
      el("span", { className: `lamp ${tone}`, "aria-hidden": "true" }),
      el("div", {}, el("strong", {}, text), ...(next ? [el("span", { className: "next" }, next)] : [])),
    )));
  }

  return {
    head,

    facts(i, status) {
      const ago = since(i.created);
      const startedText = localTime(i.created);
      const startedFull = ago !== na ? `${startedText} ${ago} ago` : startedText;
      const versions = `sortie ${i.sortie_version ?? na}, gauntlet ${i.gauntlet_version ?? na}, microagent ${i.microagent_version ?? na}`;
      const runText = status ? status.run ?? na : "asking";
      const labelText = i.labels?.length ? i.labels.join("") : na;
      const checkout = i.dir || na;
      // Compare before building DOM: text that somebody is selecting stays where nothing changed.
      const now = [
        `Session ID${i.id}`,
        ...(i.name ? [`Name${i.name}`] : []),
        `Labels${labelText}`,
        `Checkout${checkout}`,
        `Machine${i.machine}`,
        `Run${runText}`,
        `Started${startedFull}`,
        `Versions${versions}`,
      ].join("\n");
      if (now === factsText) return;
      factsText = now;
      const started = el("dd", {}, startedText);
      if (ago !== na) started.append(" ", el("span", { className: "unit" }, `${ago} ago`));
      const rows: [string, string | HTMLElement][] = [
        ["Session ID", i.id],
        ...(i.name ? [["Name", i.name] as [string, string]] : []),
        ["Labels", i.labels?.length ? el("dd", { className: "label-chips" }, ...i.labels.map((l) => el("span", { className: "label-chip", lang: "und", dir: "auto" }, l))) : na],
        ["Checkout", i.dir || na],
        ["Machine", i.machine],
        ["Run", runText],
        ["Started", started],
        ["Versions", versions],
      ];
      session.replaceChildren(...rows.map(([name, v]) => fact(name, typeof v === "string" ? remoteText(dd(v)) : v)));
    },

    host(info) {
      if (!info) { uptime.textContent = na; host.replaceChildren(); return; }
      const os = remoteText(dd(info.os || na));
      host.replaceChildren(
        fact("Host", remoteText(dd(info.hostname))),
        fact("Kernel", remoteText(dd(info.kernel))),
        fact("OS", os),
        fact("CPU", remoteText(dd(`${info.cpus} x ${info.cpuModel ?? "unknown model"}`))),
        fact("Uptime", uptime),
      );
      if (!info.os) return;
      const { os: name } = info;
      void import("./distro.ts").then(({ distroIcon }) => { if (os.isConnected) os.prepend(distroIcon(name)); }, (e: unknown) => {
        // The OS name stands without it; say that a mark is missing, not only in the console.
        console.warn("sortie-manager: distro marks failed to load", e);
        if (os.isConnected) os.append(el("span", { className: "unit" }, ", logo unavailable"));
      });
    },

    uptime(text) {
      if (uptime.textContent !== text) uptime.textContent = text;
    },

    run(expected, r, traces) {
      const box = $("run-card");
      const agents = $("run-agents");
      const traceBox = $("run-traces");
      const known = r && !("error" in r) ? r : undefined;
      const runSnap = !expected ? "off" : JSON.stringify([known ? [known.live, known.tokPerS, known.tokPerAgentS, known.tokens, known.thinking, known.reviews, known.ok, known.failed, known.timeouts, known.skipped, known.other, known.linesAdded, known.linesRemoved, known.started, known.truncated, known.trend, known.byAgent] : Boolean(r), traces]);
      if (runSnap === lastRunSnap) return;
      lastRunSnap = runSnap;
      box.hidden = agents.hidden = !expected;
      const spans = known && traces ? [["review span", traces.reviews], ["microagent run", traces.microagentRuns], ["linked microagent run", traces.linkedRuns]] as const : [];
      traceBox.hidden = !spans.some(([, n]) => n !== null);
      traceBox.replaceChildren(...(traceBox.hidden ? [] : [el("span", {}, "Traces, last 30 minutes"), ...spans.map(([name, n]) => el("span", { className: "trace" }, el("b", { className: n === null ? "missing" : "" }, String(n ?? na)), ` ${name}${n === 1 ? "" : "s"}`))]));
      const none = r ? na : asking;
      const say = (text: (k: Run) => string): string => (known ? text(known) : none);
      const note = (parts: (k: Run) => (Node | string)[]): (Node | string)[] => (known ? parts(known) : []);
      // From the start of the run, and at least an hour wide.
      const trend = known?.trend.slice(Math.min(Math.max(0, known.trend.findIndex((v) => v !== null)), TREND_SPANS - 6)) ?? [];
      const peak = Math.max(0, ...trend.map((v) => v ?? 0));
      box.replaceChildren(...(expected ? [
        figure("Token rate", say((k) => `${formatCount(k.live ?? k.tokPerS)} tok/s`), note((k) => [k.live === null ? "10 min average" : "live", ...(peak > 0 ? [`, ${k.live === null ? "" : "10 min "}peak ${formatCount(peak)}`] : [])]), "lead"),
        figure("Per agent", say((k) => (k.tokPerAgentS === null ? na : `${formatCount(k.tokPerAgentS)} tok/s`)), note((k) => (k.tokPerAgentS === null ? [] : ["of working time"]))),
        figure("Tokens", say((k) => formatCount(k.tokens)), note((k) => [`${formatCount(k.thinking)} thinking`])),
        figure("Reviews done", say((k) => k.reviews.toLocaleString()), note(outcomes), "reviews"),
        figure("Lines changed", say((k) => (k.linesAdded === null ? na : `+${k.linesAdded.toLocaleString()}`)), note((k) => (k.linesRemoved === null ? [] : [`${k.linesRemoved.toLocaleString()} removed`]))),
        figure("Run age", say((k) => (k.started ? since(k.started) : na)), note((k) => [k.started ? `since ${shortTime(k.started)}` : "no run yet"])),
        ...(known?.truncated ? [el("p", { className: "hint" }, "The journal is long: these figures cover its newest reviews only.")] : []),
      ] : []));
      if (expected && peak > 0) box.querySelector(".figure-line")?.append(sparkline(trend, peak));
      agents.replaceChildren(...(expected ? [agentShares(known?.byAgent ?? {}, none)] : []));
    },

    usage(id, available) {
      if (!available || !id) {
        usageGen++;
        usageId = null;
        usageLoadedId = null;
        usageCard.open = false;
        usageCard.hidden = true;
        usageStatus.textContent = "";
        usageSource.textContent = "";
        usageGrid.replaceChildren();
        return;
      }
      if (usageId !== id) {
        usageGen++;
        usageId = id;
        usageLoadedId = null;
        usageCard.open = false;
        usageStatus.textContent = "";
        usageSource.textContent = "";
        usageGrid.replaceChildren();
      }
      usageCard.hidden = false;
    },

    asking(profile) {
      const box = $("profile-cards");
      if (box.querySelector(":is(.cell, .short)")) return;
      this.note(`Asking ${profile} on this machine…`);
      if (room.profile === profile) box.style.minHeight = `${room.height}px`;
      else room = { profile, height: 0 };
    },

    note(text, bad = false) {
      $("profile-cards").style.minHeight = "";
      $("profile-cards").replaceChildren(el("p", { className: bad ? "status-line bad" : "hint" }, text));
    },

    cards(cards) {
      const box = $("profile-cards");
      // Read as the answer lands, not at the ask: focus and scroll may have moved in between.
      const focus = document.activeElement as HTMLElement | null;
      const keyed = () => [...box.querySelectorAll<HTMLElement>("[data-focus-key]")];
      const places = new Map(keyed().map((e) => [e.dataset.focusKey, [e.scrollTop, e.scrollLeft] as const]));
      const short = cards.filter(isShort);
      box.style.minHeight = "";
      box.replaceChildren(
        ...(short.length ? [el("dl", { className: "short" }, ...short.flatMap(shortRows).map(([k, v]) => el("div", {}, remoteText(el("dt", {}, k)), remoteText(dd(v)))))] : []),
        ...cards.filter((c) => !isShort(c)).map((c) => cell(c)),
      );
      for (const e of keyed()) [e.scrollTop, e.scrollLeft] = places.get(e.dataset.focusKey) ?? [0, 0];
      refocus(focus, box);
      room.height = box.offsetHeight;
    },
  };

  function cell(c: Card): HTMLElement {
    const box = el("section", { className: "cell" }, el("h4", {}, c.title));
    if (c.kind === "kv") box.append(el("dl", { className: "pairs" }, ...c.rows.map(([k, v]) => el("div", {}, remoteText(el("dt", {}, k)), remoteText(dd(v))))));
    if (c.kind === "lines") {
      const body = lines(c.lines);
      body.dataset.focusKey = `lines:${c.title}`;
      box.append(body);
    }
    if (c.kind === "progress") {
      const bar = el("div", { className: "progress", role: "progressbar" });
      bar.setAttribute("aria-valuemin", "0");
      bar.setAttribute("aria-valuemax", String(c.total));
      bar.setAttribute("aria-valuenow", String(Math.min(Math.max(c.done, 0), Math.max(c.total, 0))));
      bar.setAttribute("aria-label", c.label);
      bar.setAttribute("aria-valuetext", `${bar.getAttribute("aria-valuenow")} of ${bar.getAttribute("aria-valuemax")}`);
      const fill = el("span", { "aria-hidden": "true" });
      // More done than the total would run past the bar, and a negative count would hide it.
      fill.style.width = `${Math.min(100, Math.max(0, (c.done / Math.max(c.total, 1)) * 100)).toFixed(1)}%`;
      bar.append(fill);
      box.append(bar, remoteText(el("p", { className: "hint" }, c.label)));
    }
    return box;
  }

  /** `git log --oneline` output as a list of buttons, anything else as it came. */
  function lines(text: string[]): HTMLElement {
    const commits = text.map((l) => COMMIT_LINE.exec(l));
    if (text.length && commits.every((m) => m)) return el("ul", { className: "commits", tabIndex: 0, "aria-label": "Recent commits. Scrollable.", lang: "und", dir: "auto" }, ...commits.map((m) => {
      const sha = m?.[1] ?? "";
      const open = el("button", { type: "button", className: "sha" }, sha);
      open.setAttribute("aria-label", `Show commit ${sha}: ${m?.[2] ?? ""}`);
      open.dataset.focusKey = `commit-${sha}`;
      open.addEventListener("click", () => deps.showCommit(sha));
      return el("li", {}, open, m?.[2] ?? "");
    }));
    // Scrollable text is keyboard-reachable (WCAG 2.1.1), and its language is not known (WCAG 3.1.2).
    const pre = el("pre", { tabIndex: 0, role: "region", "aria-label": "Machine output", lang: "und", dir: "auto" }, text.join("\n") || "no output");
    // Wrapping would split flags and break the pid columns; the region scrolls sideways instead.
    if (isProcessList(text)) pre.style.whiteSpace = "pre";
    return pre;
  }
}

/** A card that says one thing takes one line, not a box. */
export function isShort(c: Card): boolean {
  return c.kind === "lines" ? c.lines.length === 1 && !COMMIT_LINE.test(c.lines[0] ?? "") && (c.lines[0] ?? "").length <= 80 : c.kind === "kv" && c.rows.length === 1 && (c.rows[0]?.join("").length ?? 0) <= 80;
}

const shortRows = (c: Card): [string, string][] => (c.kind === "lines" ? [[c.title, c.lines[0] ?? ""]] : c.kind === "kv" ? c.rows : []);

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { attention, exitCode, isShort, nowLine, type RunAnswer } from "../web/machine.ts";
import type { Item, Run } from "../web/types.ts";

const item = (over: Partial<Item> = {}): Item => ({ id: "20261211-122115", name: "", repo: "acme/web", branch: "main", dir: "/src/web", profile: "gauntlet", backend: "grok", host: null, machine: "running", created: "2026-12-11T12:21:15Z", labels: [], ...over } as Item);
const run = (over: Partial<Run> = {}): Run => ({ live: 512, tokPerS: 90, tokPerAgentS: 40, tokens: 1, thinking: 0, reviews: 3, ok: 3, failed: 0, timeouts: 0, skipped: 0, other: 0, inFlight: 2, linesAdded: null, linesRemoved: null, byAgent: {}, started: null, truncated: false, ...over } as Run);
const status = (state: string | null, machine_error: string | null = null) => ({ run: state, machine: "running", machine_error });
const words = (...args: Parameters<typeof nowLine>) => { const { word, rest } = nowLine(...args); return word + rest; };
const texts = (list: ReturnType<typeof attention>) => list.map(({ tone, text }) => `${tone}: ${text}`);

test("the exit code comes from sortie's run state, and from nothing else", () => {
  expect([exitCode("exited 143"), exitCode("exited 0"), exitCode("exited -1")]).toEqual([143, 0, -1]);
  for (const state of ["running", "disabled", "unknown (ssh: no route)", "exited", "exited 1 (oom)", "", null, undefined]) expect(exitCode(state), String(state)).toBeNull();
});

test("the heading says the state, how long, and what the machine is doing", () => {
  expect(words(item(), status("running"), run(), "2h 0m")).toBe("Running for 2h 0m\u00a0· 2 reviews in flight");
  expect(words(item(), status("running"), run({ inFlight: 1, live: null }), "5m")).toBe("Running for 5m\u00a0· 1 review in flight");
  expect(words(item(), status("running"), run({ inFlight: 0, live: 0 }), "5m")).toBe("Running for 5m\u00a0· no review in flight");
  // An ended run has no reviews in flight, whatever its journal last said.
  expect(words(item(), status("exited 143"), run(), "5m")).toBe("Running for 5m\u00a0· run ended with exit 143");
  expect(words(item(), status("exited 0"), run(), "5m")).toBe("Running for 5m\u00a0· run finished");
  expect(words(item(), status("disabled"), undefined, "5m")).toBe("Running for 5m\u00a0· no profile runs");
  // Not known yet, or not readable: no claim. A stamp that names no instant gives no age.
  expect(words(item(), undefined, undefined, "5m")).toBe("Running for 5m");
  expect(words(item(), undefined, { error: "journal is not JSON" }, "n/a")).toBe("Running");
  expect(words(item({ machine: "stopped" }), status("exited 1"), run(), "2d 1h")).toBe("Stopped\u00a0· launched 2d 1h ago");
  // "Failed launched 2h ago" would read as a failed launch.
  for (const machine of ["failed", "finished", "refused", "unknown"]) expect(words(item({ machine }), undefined, undefined, "2h 0m")).toBe(`${machine.charAt(0).toUpperCase()}${machine.slice(1)}\u00a0· launched 2h 0m ago`);
  expect(words(item({ machine: "failed" }), undefined, undefined, "n/a")).toBe("Failed");
});

test("a quiet machine has nothing to list", () => {
  expect(attention(item(), status("running"), run(), [], "")).toEqual([]);
  expect(attention(item(), undefined, undefined, [], "")).toEqual([]);
  expect(attention(item(), status("exited 0"), run(), [], "")).toEqual([]);
});

test("troubles stand worst first, each as a sentence, without parentheses", () => {
  const error: RunAnswer = { error: "journal is not JSON" };
  expect(texts(attention(item(), status("exited 143", "ssh timed out"), error, ["/ is 94% full (6 GiB free)"], "Stream lost, retrying in 4s: reset"))).toEqual([
    "failed: The run ended with exit 143.",
    "failed: / is 94% full, 6 GiB free.",
    "caution: sortie could not ask this machine: ssh timed out.",
    "caution: The run's figures could not be read: journal is not JSON.",
    "caution: Stream lost, retrying in 4s: reset.",
  ]);
});

test("a machine that is gone names the way on, and promises no pull that needs it to answer", () => {
  for (const [machine, tone] of [["failed", "failed"], ["refused", "failed"], ["stopped", "idle"]] as const) {
    const [first, ...more] = attention(item({ machine }), status("exited 1"), undefined, [], "");
    expect(more, machine).toEqual([]); // the run's exit is no news about a machine that is down
    expect(first?.tone).toBe(tone);
    if (machine === "refused") expect(first?.next).not.toContain("Pull"); // it never ran
    else expect(first?.next).toContain("Pull work succeeds only if it still answers, and Release deletes what you have not pulled.");
    expect(first?.next).toContain("Clone launches a new one");
    expect(attention(item({ machine, profile: "k0s" }), undefined, undefined, [], "")[0]?.next).not.toContain("Pull"); // only gauntlet has the button
  }
});

test("a run that is nowhere on its machine is told as such, not as a quiet one", () => {
  const [first, ...more] = attention(item(), status("gone"), run(), [], "");
  expect(more).toEqual([]);
  expect([first?.tone, first?.text]).toEqual(["caution", "This machine has no run: neither a tmux session nor an exit code."]);
  expect(words(item(), status("gone"), run(), "5h 0m")).toBe("Running for 5h 0m\u00a0· no run found");
  expect(attention(item(), status("unknown (ssh: timed out)"), run(), [], "").map((t) => t.text)).toEqual(["The state of the run could not be read: ssh: timed out."]);
});

test("a finished machine is told to pull only where there is a Pull button", () => {
  const next = (profile: string) => attention(item({ machine: "finished", profile }), status("exited 0"), undefined, [], "")[0]?.next;
  expect(next("gauntlet")).toContain("Pull the work");
  expect(next("shell")).not.toContain("Pull");
});

test("only what no toast and no other line announces is read out from the list", () => {
  const told = (list: ReturnType<typeof attention>) => list.map((t) => Boolean(t.told));
  expect(told(attention(item(), status("exited 1"), undefined, ["memory pressure 23%"], "Stream lost"))).toEqual([false, true, true]);
});

test("a card that says one thing takes one line; commits and lists keep their box", () => {
  expect(isShort({ kind: "lines", title: "Uncommitted work", lines: ["clean"] })).toBe(true);
  expect(isShort({ kind: "kv", title: "Exit status", rows: [["Exit status", "still running"]] })).toBe(true);
  expect(isShort({ kind: "lines", title: "Commits", lines: ["4be81c2 fix: bound retry backoff"] })).toBe(false);
  expect(isShort({ kind: "lines", title: "Log", lines: ["a", "b"] })).toBe(false);
  expect(isShort({ kind: "lines", title: "Log", lines: [] })).toBe(false);
  expect(isShort({ kind: "lines", title: "Log", lines: ["x".repeat(81)] })).toBe(false);
  expect(isShort({ kind: "kv", title: "Worker", rows: [["a", "1"], ["b", "2"]] })).toBe(false);
  expect(isShort({ kind: "progress", title: "Frames", label: "1 of 2", done: 1, total: 2 })).toBe(false);
});

test("the page goes from the state of a machine to its detail", () => {
  const html = readFileSync("web/index.html", "utf8");
  const order = ["machine-title", "machine-actions", "troubles", "run-card", "telemetry-title", "scope", "profile-title", "run-agents", "profile-cards", "job-timeline"].map((id) => html.indexOf(` id="${id}"`));
  expect(order).not.toContain(-1);
  expect(order).toEqual([...order].sort((a, b) => a - b));
});

test("a machine never heard from says why once, in the alert, and still announces it from the telemetry line", () => {
  const css = readFileSync("web/machine.css", "utf8");
  expect(css).toContain(":where(#machine-body).silent #telemetry-state { position: absolute; clip-path: inset(50%); }"); // not `display: none`: a hidden status is not read out
});

test("a process table without processes says n/a where its rows begin, with no name of a column", () => {
  const css = readFileSync("web/machine.css", "utf8");
  // The one cell of that row is its first and its last: neither the column of the end buttons nor `PID` may claim it.
  expect(css).toContain("#processes td:not([colspan]):last-child { width: 2.5rem; padding-block: 0.125rem; text-align: right; }");
  expect(css).toContain('#processes td:not([colspan]):first-child::before { content: "PID "; }');
});

test("the machine sheet draws no bar without a reading, scrolls no panel over the charts and prints no control", () => {
  const css = readFileSync("web/machine.css", "utf8"), shared = readFileSync("web/style.css", "utf8");
  // Every measured bar has one body and one edge. At no reading the edge would stand at zero.
  for (const bar of [".bar-meter > span", ".memory > span", ".core .level"]) expect(shared + css, bar).toMatch(new RegExp(`${bar.replaceAll(".", "\\.")} \\{[^}]*background: var\\(--wash\\); border-(right|top): 3px solid var\\(--cyan\\);`));
  expect(shared).toContain(".missing > .bar-meter > span { display: none; }");
  expect(css).toContain(".core.missing .level { display: none; }");
  // Chromium puts a panel that scrolls on a layer of its own and leaves out the canvas behind it.
  expect(css).toMatch(/\.under \{ overflow: clip;/);
  const paper = css.slice(css.indexOf("@media print"));
  for (const control of [".actions", "#back-to-summary", ".section-head button", "#processes", "#job-timeline-refresh", "#log-search-form"]) expect(paper.slice(0, paper.indexOf("display: none")), control).toContain(control);
});

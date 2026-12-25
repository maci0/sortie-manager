import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addPage, addReading, counterSum, ratePerS, render, scrapeScript, type Page } from "../src/metrics.ts";
import { escLabel } from "../src/promlabel.ts";

test("escLabel escapes backslash, quote and LF, spells CR out, and passes everything else through", () => {
  // Shared by the fleet page merge and this process's registry: an order regression
  // (escaping backslash after quote/newline) double-escapes the inserted escapes, and
  // a missing CR/LF escape breaks the exposition line itself. Pin exact output.
  expect(escLabel("plain")).toBe("plain");
  expect(escLabel("")).toBe("");
  expect(escLabel("a\\b")).toBe("a\\\\b");
  expect(escLabel('say "hi"')).toBe('say \\"hi\\"');
  expect(escLabel("a\nb")).toBe("a\\nb");
  // The format has no `\r` escape and strict parsers refuse the page over one, so CR becomes the text `\r`.
  expect(escLabel("a\rb")).toBe("a\\\\rb");
  expect(escLabel("a\r\nb")).toBe("a\\\\r\\nb");
  // All four at once, backslash-adjacent: proves backslash-first ordering (a later
  // backslash pass would re-escape the \", \n, \r just inserted).
  expect(escLabel("\\\"\n\r")).toBe('\\\\\\"\\n\\\\r');
  // A literal backslash-n in the value stays a two-char sequence escaped once, distinct
  // from a real newline's \n: "\n" (backslash+n) -> "\\n", LF -> "\n".
  expect(escLabel("\\n")).toBe("\\\\n");
  expect(escLabel("\n")).toBe("\\n");
});

test("the in-place sample scan decides exactly what the full parse decides", () => {
  // fastSeries must accept precisely SAMPLE's language and render precisely the slow
  // path's series: a separator is required, braces always render, and CR/NUL take the
  // escaping path instead of leaking raw into the fleet page.
  const render1 = (text: string, labels: Record<string, string> = {}) => {
    const page: Page = new Map();
    addPage(page, text, labels);
    return render(page);
  };
  expect(render1('x{a="1"}5\n', { machine: "m" })).toBe("");
  expect(render1('x{a="a\rb"} 5\n', { machine: "m" })).toBe('# TYPE x untyped\nx{machine="m",a="a\\\\rb"} 5\n');
  expect(render1('x{a="a\x00b"} 5\n', { machine: "m" })).toBe('# TYPE x untyped\nx{machine="m",a="a\\\\b"} 5\n');
  expect(render1("x 5\n")).toBe("# TYPE x untyped\nx{} 5\n");
  expect(render1('x{a="-uuser:hunter2"} 5\n')).not.toContain("hunter2");
  expect(render1('x{a="1",a="2"} 5\n', { machine: "m" })).toBe("");
  expect(render1('x{a="1"} 5 1.5\n', { machine: "m" })).toBe("");
  // A colon is valid inside a sample name (Prometheus allows it): `x:foo` renders on
  // both paths, never as a bare `x` with the `:foo` tail dropped by the fast scan.
  expect(render1('x:foo{a="1"} 5\n', { machine: "m" })).toContain('x:foo{machine="m",a="1"} 5');
  // A CRLF page (Windows writer or a rewriting proxy) renders exactly as its LF twin:
  // the trailing CR is line ending, not part of the value or the TYPE word.
  expect(render1("# TYPE x counter\r\nx{a=\"1\"} 5\r\n", { machine: "m" })).toBe(
    render1("# TYPE x counter\nx{a=\"1\"} 5\n", { machine: "m" }),
  );
  expect(counterSum("# TYPE x counter\r\nx{a=\"1\"} 5\r\n", "x", { a: "1" })).toBe(5);
  // Same label set in any caller key order renders byte-identically (both paths).
  expect(render1('x{a="1"} 5\n', { machine: "m", repo: "r" })).toBe(render1('x{a="1"} 5\n', { repo: "r", machine: "m" }));
  expect(render1('x{a="a\\nb"} 5\n', { machine: "m", repo: "r" })).toBe(render1('x{a="a\\nb"} 5\n', { repo: "r", machine: "m" }));
});

test("HELP text folds to NFC, so NFD and NFC spellings of one help render identical bytes in any scrape order", () => {
  const nfd = "# TYPE m gauge\n# HELP m cafe\u0301\nm 1\n";
  const nfc = "# TYPE m gauge\n# HELP m café\nm 1\n";
  const render2 = (...pages: string[]) => {
    const page: Page = new Map();
    for (const p of pages) addPage(page, p, { machine: "m" });
    return render(page);
  };
  expect(render2(nfd, nfc)).toBe(render2(nfc, nfd));
  expect(render2(nfd, nfc)).toContain("# HELP m café\n");
});

test("disagreeing HELP/TYPE keep the smallest spelling in any scrape order, so a replay is byte-identical", () => {
  // DST leak pin: first-wins HELP/TYPE made the fleet page depend on scrape completion
  // order (scheduling), so the same sample set replayed two different pages. The canonical
  // pick is the lexicographically smallest spelling, independent of arrival order.
  const render2 = (...pairs: [string, string][]) => {
    const page: Page = new Map();
    for (const [machine, p] of pairs) addPage(page, p, { machine });
    return render(page);
  };
  const a = "# HELP m Beta help.\n# TYPE m gauge\nm{x=\"1\"} 1\n";
  const b = "# HELP m Alpha help.\n# TYPE m counter\nm{x=\"1\"} 2\n";
  expect(render2(["a", a], ["b", b])).toBe(render2(["b", b], ["a", a]));
  expect(render2(["a", a], ["b", b])).toContain("# HELP m Alpha help.\n");
  expect(render2(["a", a], ["b", b])).toContain("# TYPE m counter\n");
});

// Trimmed gauntlet scrape format.
const machineA = `# HELP gauntlet_tokens_total Tokens the review agents reported.
# TYPE gauntlet_tokens_total counter
gauntlet_tokens_total{gen_ai_agent_name="microagent",gauntlet_review="doc-review",gauntlet_token_type="output"} 1200
gauntlet_tokens_total{gen_ai_agent_name="microagent",gauntlet_review="doc-review",gauntlet_token_type="thinking"} 300
# TYPE gauntlet_review_duration_seconds histogram
gauntlet_review_duration_seconds_bucket{gen_ai_agent_name="microagent",gauntlet_review="doc-review",le="+Inf"} 2
gauntlet_review_duration_seconds_sum{gen_ai_agent_name="microagent",gauntlet_review="doc-review"} 90.5
gauntlet_review_duration_seconds_count{gen_ai_agent_name="microagent",gauntlet_review="doc-review"} 2
# TYPE gauntlet_reviews_in_flight gauge
gauntlet_reviews_in_flight 3
`;
const machineB = `# TYPE gauntlet_tokens_total counter
gauntlet_tokens_total{gen_ai_agent_name="codex",gauntlet_review="perf-review",gauntlet_token_type="output"} 50
not a sample line
gauntlet_tokens_total{broken="unterminated} 9
gauntlet_reviews_in_flight 1`; // last line cut mid-page: dropped

test("pages from several machines merge into one family each, labelled by machine and repo", () => {
  const page: Page = new Map();
  addPage(page, machineA, { machine: "20261211-122115", repo: "o/a" });
  addPage(page, machineB, { machine: "20261211-130000", repo: 'o/"b"' });
  // Families (by owner name) and samples within a family render sorted, not in merge order:
  // `gauntlet_review_duration_seconds` sorts before `gauntlet_tokens_total` ('r' < 't'), and
  // `_count` < `_sum` < `_bucket` would be the sample order — but here bucket/le="+Inf" is the
  // only bucket line, so sorted samples put bucket, count, sum.
  expect(render(page)).toBe(`# TYPE gauntlet_review_duration_seconds histogram
gauntlet_review_duration_seconds_bucket{machine="20261211-122115",repo="o/a",gen_ai_agent_name="microagent",gauntlet_review="doc-review",le="+Inf"} 2
gauntlet_review_duration_seconds_count{machine="20261211-122115",repo="o/a",gen_ai_agent_name="microagent",gauntlet_review="doc-review"} 2
gauntlet_review_duration_seconds_sum{machine="20261211-122115",repo="o/a",gen_ai_agent_name="microagent",gauntlet_review="doc-review"} 90.5
# TYPE gauntlet_reviews_in_flight gauge
gauntlet_reviews_in_flight{machine="20261211-122115",repo="o/a"} 3
# HELP gauntlet_tokens_total Tokens the review agents reported.
# TYPE gauntlet_tokens_total counter
gauntlet_tokens_total{machine="20261211-122115",repo="o/a",gen_ai_agent_name="microagent",gauntlet_review="doc-review",gauntlet_token_type="output"} 1200
gauntlet_tokens_total{machine="20261211-122115",repo="o/a",gen_ai_agent_name="microagent",gauntlet_review="doc-review",gauntlet_token_type="thinking"} 300
gauntlet_tokens_total{machine="20261211-130000",repo="o/\\"b\\"",gen_ai_agent_name="codex",gauntlet_review="perf-review",gauntlet_token_type="output"} 50
`);
});

test("a sample timestamp from the remote page survives the merge, so a skewed machine clock cannot masquerade as fresh", () => {
  const page: Page = new Map();
  addPage(page, "# TYPE gauntlet_tokens_total counter\ngauntlet_tokens_total{gen_ai_agent_name=\"x\"} 100 1796996340000\ngauntlet_tokens_total{gen_ai_agent_name=\"y\"} 200\n", { machine: "20261211-122115" });
  expect(render(page)).toBe(`# TYPE gauntlet_tokens_total counter
gauntlet_tokens_total{machine="20261211-122115",gen_ai_agent_name="x"} 100 1796996340000
gauntlet_tokens_total{machine="20261211-122115",gen_ai_agent_name="y"} 200
`);
});

test("token total sums the output samples (thinking is part of output); a page without it has none", () => {
  expect(counterSum(machineA, "gauntlet_tokens_total", { gauntlet_token_type: "output" })).toBe(1200);
  expect(counterSum("# TYPE x counter\n", "gauntlet_tokens_total", {})).toBeNull();
});

test("live rate: none before the span, increase over it, a restart counts from zero", () => {
  expect(ratePerS([], 60_000)).toBeNull();
  expect(ratePerS([{ at: 0, tokens: 100 }, { at: 30_000, tokens: 400 }], 60_000)).toBeNull();
  // the newest reading at least 60 s before the last is the start: 30 s to 90 s
  const r = [{ at: 0, tokens: 0 }, { at: 30_000, tokens: 600 }, { at: 60_000, tokens: 1200 }, { at: 90_000, tokens: 1800 }];
  expect(ratePerS(r, 60_000)).toBe(20);
  // gauntlet restarted between 30 s and 60 s: 600 then 200 is 200 new tokens, then 600 more
  expect(ratePerS([{ at: 0, tokens: 0 }, { at: 30_000, tokens: 600 }, { at: 60_000, tokens: 200 }, { at: 90_000, tokens: 800 }], 60_000)).toBe(800 / 60);
});

test("a machine's own machine or repo label is renamed, never duplicated; invalid samples are dropped", () => {
  const page: Page = new Map();
  addPage(
    page,
    `# TYPE target_info gauge
target_info{repo="from-otel",service_name="gauntlet",machine="m"} 1
# TYPE x gauge
x{a="1"b="2"} 1
x{a="1",a="2"} 1
x{a="1"} not-a-number
x{a="1",} 7
`,
    { machine: "20261211-122115", repo: "o/a" },
  );
  expect(render(page)).toBe(`# TYPE target_info gauge
target_info{machine="20261211-122115",repo="o/a",exported_repo="from-otel",service_name="gauntlet",exported_machine="m"} 1
# TYPE x gauge
x{machine="20261211-122115",repo="o/a",a="1"} 7
`);
});

test("a renamed label that meets its new name in any order drops the sample, never writes the name twice", () => {
  // Two injected labels: the first rename is over when the plain `exported_…` label and its namesake arrive.
  for (const own of [
    'repo="1",exported_machine="2",machine="3"',
    'repo="1",machine="2",exported_machine="3"',
    'exported_machine="1",repo="2",machine="3"',
    'machine="1",exported_repo="2",a="3",repo="4"',
  ]) {
    const page: Page = new Map();
    addPage(page, `x{${own}} 1\ngood 1\n`, { machine: "m", repo: "o/r" });
    expect(render(page), own).toBe('# TYPE good untyped\ngood{machine="m",repo="o/r"} 1\n');
  }
});

test("a remote page's own label values fold to NFC too: one spelling per agent across machines", () => {
  const page: Page = new Map();
  addPage(page, "# TYPE m gauge\nm{agent=\"cafe\u0301\"} 1\n", { machine: "a" });
  addPage(page, "# TYPE m gauge\nm{agent=\"caf\u00e9\"} 2\n", { machine: "b" });
  // Both spellings render NFC (identical label bytes apart from the machine label).
  expect(render(page)).toBe("# TYPE m gauge\nm{machine=\"a\",agent=\"caf\u00e9\"} 1\nm{machine=\"b\",agent=\"caf\u00e9\"} 2\n");
  // The fold applies to the logical value, not its escaped bytes: a backslash value followed
  // by e + combining acute composes to backslash + é, while an escaped newline followed by a
  // combining circumflex stays newline + mark (normalizing the escaped bytes would compose
  // the escape letter n with the mark and corrupt the value).
  const escaped: Page = new Map();
  addPage(escaped, "# TYPE m gauge\nm{agent=\"a\\\\e\u0301\"} 1\n", { machine: "a" });
  expect(render(escaped)).toBe("# TYPE m gauge\nm{machine=\"a\",agent=\"a\\\\\u00e9\"} 1\n");
  const escapedNl: Page = new Map();
  addPage(escapedNl, "# TYPE m gauge\nm{agent=\"a\\n\u0302b\"} 1\n", { machine: "a" });
  expect(render(escapedNl)).toBe("# TYPE m gauge\nm{machine=\"a\",agent=\"a\\n\u0302b\"} 1\n");
});

test("a repeated series in one machine's page renders once: duplicates would invalidate the fleet page", () => {
  const page: Page = new Map();
  addPage(page, "# TYPE m gauge\nm{x=\"1\"} 5\nm{x=\"1\"} 6\nm{x=\"1\"} 5 1000\nm{x=\"2\"} 7\n", { machine: "a" });
  expect(render(page)).toBe("# TYPE m gauge\nm{machine=\"a\",x=\"1\"} 5\nm{machine=\"a\",x=\"2\"} 7\n");
  // The same series from two machines stays two series (the injected labels differ).
  const two: Page = new Map();
  addPage(two, "m{x=\"1\"} 5\n", { machine: "a" });
  addPage(two, "m{x=\"1\"} 5\n", { machine: "b" });
  expect(render(two)).toBe("# TYPE m untyped\nm{machine=\"a\",x=\"1\"} 5\nm{machine=\"b\",x=\"1\"} 5\n");
});

test("render is order-independent: the same machines merged in either order render byte-identically", () => {
  // Replay invariant: fleet page bytes must not depend on ls/scrape completion order.
  // HELP text is pinned identical here (machines agreeing); disagreeing HELP stays first-wins.
  const build = (order: string[]): string => {
    const page: Page = new Map([["sortie_manager_scrape_up", { help: "Whether the machine's gauntlet metrics answered the last scrape.", type: "gauge", samples: [] }]]);
    for (const id of order) {
      const labels = { machine: id, repo: id === "a" ? "o/a" : "o/b" };
      addPage(page, "# TYPE sortie_manager_scrape_up gauge\nsortie_manager_scrape_up 1\n", labels);
      addPage(page, `# HELP m Tokens.\n# TYPE m gauge\nm{x="1"} ${id === "a" ? 1 : 2}\n`, labels);
    }
    return render(page);
  };
  expect(build(["a", "b"])).toBe(build(["b", "a"]));
});

test("label values escape CR, fold to NFC, and replace lone surrogates: one spelling per repo", () => {
  const page: Page = new Map();
  addPage(page, "# TYPE m gauge\nm 1\n", { machine: "20261211-122115", repo: "cafe\u0301" });
  expect(render(page)).toBe("# TYPE m gauge\nm{machine=\"20261211-122115\",repo=\"caf\u00e9\"} 1\n");
  const page2: Page = new Map();
  addPage(page2, "# TYPE m gauge\nm 1\n", { machine: "x", repo: "a\rb\ud800c" });
  expect(render(page2)).toContain('repo="a\\\\rb\uFFFDc"');
});

test("token readings: a failed scrape forgets them, a scrape that finished late is dropped", () => {
  const r = addReading(addReading([], 0, 100, 600_000), 60_000, 700, 600_000);
  expect(ratePerS(r, 60_000)).toBe(10);
  expect(addReading(r, 30_000, 400, 600_000)).toEqual(r);
  expect(addReading(r, 120_000, null, 600_000)).toEqual([]);
  expect(addReading(r, 650_000, 900, 600_000)).toEqual([{ at: 60_000, tokens: 700 }, { at: 650_000, tokens: 900 }]);
  // A scrape stamped at the last reading's instant replaces it: keeping both
  // left duplicate `at`s, so ratePerS started from the later duplicate and
  // dropped the tokens gained before it.
  expect(addReading(addReading([], 1_000, 100, 600_000), 1_000, 150, 600_000)).toEqual([{ at: 1_000, tokens: 150 }]);
});

test("scrapeScript splices only a valid session id: injection shapes are refused, legacy ids accepted", () => {
  // The id lands inside a double-quoted remote bash -c command; an unsanitised
  // id like `x"; reboot; #` would run on the machine, not just fail the scrape.
  for (const bad of ["x; reboot", 'x"); reboot; #', "../20261211-122115", "20261211-122115\nreboot", "$(reboot)", "", "20261211_122115"]) {
    expect(() => scrapeScript(bad), bad).toThrow("invalid session id");
  }
  expect(scrapeScript("1211-122115")).toContain("~/.sortie/1211-122115/env");
  expect(scrapeScript("20261211-122115")).toContain("~/.sortie/20261211-122115/env");
});

// The scrape script runs in the machine's login shell (here bash, HOME as the machine's home).
async function runScrape(envFile: string | null): Promise<{ code: number; out: string }> {
  const id = "20261211-122115";
  const home = join(import.meta.dir, "..", ".scratch", "scrape-home");
  mkdirSync(join(home, ".sortie", id), { recursive: true });
  if (envFile !== null) writeFileSync(join(home, ".sortie", id, "env"), envFile);
  const p = Bun.spawn(["bash", "-c", scrapeScript(id)], { env: { HOME: home, PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "ignore" });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  rmSync(home, { recursive: true });
  return { code, out };
}

test("the scrape reads the port the run's env file sets, last assignment winning", async () => {
  const page = "# TYPE gauntlet_reviews_in_flight gauge\ngauntlet_reviews_in_flight 2\n";
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(page) });
  try {
    const r = await runScrape(`OTEL_EXPORTER_PROMETHEUS_PORT=1\nOTEL_EXPORTER_PROMETHEUS_PORT= ${srv.port}\n`);
    expect(r).toEqual({ code: 0, out: page });
  } finally {
    await srv.stop(true);
  }
});

test("the scrape reads the port from a CRLF env file (trailing CR stripped)", async () => {
  const page = "# TYPE gauntlet_reviews_in_flight gauge\ngauntlet_reviews_in_flight 2\n";
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(page) });
  try {
    const r = await runScrape(`OTEL_EXPORTER_PROMETHEUS_PORT=${srv.port}\r\n`);
    expect(r).toEqual({ code: 0, out: page });
  } finally {
    await srv.stop(true);
  }
});

test("a scrape with nothing listening fails rather than answering an empty page", async () => {
  const r = await runScrape("OTEL_EXPORTER_PROMETHEUS_PORT=1\n");
  expect(r.out).toBe("");
  expect(r.code).not.toBe(0);
});

test("the scrape runs under POSIX sh too (pipefail is bash, named explicitly)", async () => {
  const id = "20261211-122115";
  const home = join(import.meta.dir, "..", ".scratch", `scrape-home-${Bun.randomUUIDv7()}`);
  mkdirSync(join(home, ".sortie", id), { recursive: true });
  writeFileSync(join(home, ".sortie", id, "env"), "OTEL_EXPORTER_PROMETHEUS_PORT=1\n");
  try {
    const shells = ["sh", "dash"].filter((s) => {
      if (!Bun.which(s)) {
        console.error(`SKIP scrape under ${s}: ${s} not on PATH (the other POSIX-shell leg still runs)`);
        return false;
      }
      return true;
    });
    // A PATH with neither sh nor dash must fail, not pass vacuously over zero shells.
    expect(shells, "posix scrape loop ran over no shell (need sh or dash on PATH)").not.toEqual([]);
    for (const sh of shells) {
      const p = Bun.spawn([sh, "-c", scrapeScript(id)], { env: { HOME: home, PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "ignore" });
      const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      expect({ sh, code, out }).toEqual({ sh, code: 7, out: "" }); // curl refused, not a shell error
    }
  } finally {
    rmSync(home, { recursive: true });
  }
});

test("the scrape falls back to wget where curl is absent (musl/BusyBox machines), still capped whole", async () => {
  // Minimal PATH: the tools the script needs except curl, plus a wget stub that
  // emulates its CLI (fetch URL to the -O target) over the real curl. A musl
  // image ships wget without curl (or neither); without the fallback the scrape
  // would 127 forever and that machine would read scrape_up 0 permanently.
  const curlBin = Bun.which("curl");
  if (!curlBin) throw new Error("test prerequisite missing from PATH: curl");
  const id = "20261211-122115";
  const root = join(import.meta.dir, "..", ".scratch", `scrape-wget-${Bun.randomUUIDv7()}`);
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(join(home, ".sortie", id), { recursive: true });
  mkdirSync(bin, { recursive: true });
  // Symlink the script's tools (resolved here, on the CI host) so PATH can exclude curl's directory.
  for (const tool of ["sed", "tail", "tr", "mktemp", "wc", "cat", "rm", "head"]) {
    const real = Bun.which(tool);
    if (!real) throw new Error(`test prerequisite missing from PATH: ${tool}`);
    await Bun.spawn(["ln", "-s", real, join(bin, tool)]).exited;
  }
  const shBin = Bun.which("sh");
  if (!shBin) throw new Error("test prerequisite missing from PATH: sh");
  await Bun.spawn(["ln", "-s", shBin, join(bin, "sh")]).exited;
  writeFileSync(join(bin, "wget"), `#!/bin/sh\nout=""; url=""\nwhile [ $# -gt 0 ]; do case "$1" in -O) shift; out=$1;; http*) url=$1;; esac; shift; done\n"${curlBin}" -fsS "$url" > "$out"\n`);
  await Bun.spawn(["chmod", "+x", join(bin, "wget")]).exited;
  const page = "# TYPE gauntlet_reviews_in_flight gauge\ngauntlet_reviews_in_flight 2\n";
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(page) });
  const big = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x".repeat(3 * 1024 * 1024)) });
  try {
    const run = async (port: number) => {
      writeFileSync(join(home, ".sortie", id, "env"), `OTEL_EXPORTER_PROMETHEUS_PORT=${port}\n`);
      const p2 = Bun.spawn(["sh", "-c", scrapeScript(id)], { env: { HOME: home, PATH: bin }, stdout: "pipe", stderr: "ignore" });
      const [out, code] = await Promise.all([new Response(p2.stdout).text(), p2.exited]);
      return { code, out };
    };
    expect(await run(defined(srv.port))).toEqual({ code: 0, out: page });
    const over = await run(defined(big.port));
    expect(over.code).not.toBe(0);
    expect(over.out).toBe("");
    // The wget leg's temp file must not survive the run.
    // Point TMPDIR at a scratch dir so a leak is visible here, not in /tmp.
    const leakDir = join(root, "tmp-leak");
    mkdirSync(leakDir, { recursive: true });
    writeFileSync(join(home, ".sortie", id, "env"), `OTEL_EXPORTER_PROMETHEUS_PORT=${defined(srv.port)}\n`);
    const leakRun = Bun.spawn(["sh", "-c", scrapeScript(id)], { env: { HOME: home, PATH: bin, TMPDIR: leakDir }, stdout: "pipe", stderr: "ignore" });
    const [leakOut, leakCode] = await Promise.all([new Response(leakRun.stdout).text(), leakRun.exited]);
    expect({ code: leakCode, out: leakOut }).toEqual({ code: 0, out: page });
    expect(readdirSync(leakDir)).toEqual([]);
    expect(scrapeScript(id)).toContain(`trap 'rm -f "$f"' 0`);
    // The temp path carries a template first: BSD `mktemp` refuses a bare
    // call (it needs XXXXXX) and GNU accepts the templated form, so the
    // template leads — and a BusyBox `mktemp` that rejects the template
    // falls back to the bare call only after that refusal.
    expect(scrapeScript(id)).toContain(`mktemp "\${TMPDIR:-/tmp}/scrape.XXXXXXXX"`);
    expect(scrapeScript(id)).toContain(`|| f=$(mktemp 2>/dev/null) || exit 1`);
  } finally {
    await srv.stop(true);
    await big.stop(true);
    rmSync(root, { recursive: true });
  }
});

test("counterSum folds page label values like addPage: unescaped and NFC, so NFD/escaped spellings match", () => {
  // The page spells the value NFD (e + combining acute); the where value is NFC.
  expect(counterSum('m{agent="cafe\u0301"} 7\n', "m", { agent: "caf\u00e9" })).toBe(7);
  // Exposition escaping: a literal backslash or quote in the value matches its escaped page form.
  expect(counterSum('m{agent="a\\\\b"} 5\n', "m", { agent: "a\\b" })).toBe(5);
  expect(counterSum('m{agent="a\\"b"} 5\n', "m", { agent: 'a"b' })).toBe(5);
  expect(counterSum('m{agent="a\\nb"} 5\n', "m", { agent: "a\nb" })).toBe(5);
  expect(counterSum('m{agent="other"} 5\n', "m", { agent: "caf\u00e9" })).toBeNull();
  // Both sides drop lone surrogates like addPage's fold: a UTF-8-decoded page carries U+FFFD
  // for invalid bytes, so a lone-surrogate where value names that same page value.
  expect(counterSum('m{agent="\uFFFD"} 5\n', "m", { agent: "\ud800" })).toBe(5);
  expect(counterSum('m{agent="\ud800"} 5\n', "m", { agent: "\uFFFD" })).toBe(5);
});

test("counterSum matches the full metric name at a line start, not a longer name ending in it", () => {
  expect(counterSum('x_gauntlet_tokens_total{gauntlet_token_type="output"} 999\n', "gauntlet_tokens_total", { gauntlet_token_type: "output" })).toBeNull();
  expect(ratePerS([{ at: 1000, tokens: 10 }], 0)).toBeNull();
});

test("a hostile label set with no closing brace is dropped at once, not backtracked over (REDoS)", () => {
  const hostile = `m{${' a="x"'.repeat(2000)}\n`;
  const start = Date.now();
  const page: Page = new Map();
  addPage(page, `# TYPE m gauge\n${hostile}`, { machine: "20261211-122115" });
  expect(render(page)).toBe("");
  expect(counterSum(`gauntlet_tokens_total{${' a="x"'.repeat(2000)}\n`, "gauntlet_tokens_total", { a: "x" })).toBeNull();
  expect(Date.now() - start).toBeLessThan(1000);
});

test("non-finite, negative and zero-span rates are null, never NaN or Infinity", () => {
  expect(ratePerS([{ at: 0, tokens: 0 }, { at: 60_000, tokens: 600 }], 0)).toBeNull();
  expect(ratePerS([{ at: 0, tokens: NaN }, { at: 60_000, tokens: 100 }], 60_000)).toBeNull();
  expect(ratePerS([{ at: 0, tokens: 0 }, { at: 60_000, tokens: Infinity }], 60_000)).toBeNull();
  expect(addReading([], 0, NaN, 600_000)).toEqual([]);
  expect(addReading([], 0, -5, 600_000)).toEqual([]);
  expect(counterSum('m{x="y"} -50\n', "m", { x: "y" })).toBeNull();
  expect(counterSum('m{x="y"} 1e308\nm{x="y"} 1e308\n', "m", { x: "y" })).toBeNull();
});

test("a credential-named label leaks no value on either merge path", () => {
  // The fleet page must not carry a credential value verbatim just because the
  // name carrying it (`token="..."`) is the label name: redact() on the bare value
  // alone sees no credential shape, so both paths must redact by name+value.
  const render1 = (text: string) => {
    const page: Page = new Map();
    addPage(page, text, { machine: "m" });
    return render(page);
  };
  for (const name of ["token", "password", "api_key", "secret", "passwd", "credential", "Authorization", "openai_api_key", "aws_access_key_id", "ssh_private_key_file", "apikey", "db_credentials"]) {
    const fast = render1(`m{${name}="hunter2-out"} 1\n`);
    const slow = render1(`m{${name}="hunter2-out",x="a\\\\b"} 1\n`); // backslash forces the slow path
    expect(fast, name).not.toContain("hunter2-out");
    expect(fast, name).toContain("[redacted]");
    expect(slow, name).not.toContain("hunter2-out");
    expect(slow, name).toContain("[redacted]");
  }
  // A name that only holds the letters is none: `keyspace` and `tokenizer` stay.
  expect(render1('m{keyspace="hunter2-out",tokenizer="t",cache_key="k"} 1\n')).toContain('keyspace="hunter2-out",tokenizer="t",cache_key="k"');
  // A value that merely contains the word, under an innocent name, is not a credential.
  expect(render1('m{note="token"} 1\n')).toContain('note="token"');
});

test("addPage and render redact credential-shaped remote text from the fleet page", () => {
  // A remote page is attacker-shaped text: its own label values, HELP text and the
  // injected repo label must not carry credential values to the fleet page verbatim.
  const secret = "hunter2-secret";
  const page: Page = new Map();
  addPage(page, `# HELP weird --token ${secret}\n# TYPE weird gauge\nweird{path="--api-key=${secret}"} 1\n`, { machine: "20261211-122115", repo: `--token=${secret}` });
  const out = render(page);
  expect(out).not.toContain(secret);
  expect(out).toContain("[redacted]");
});

test("a label value with escape sequences renders the same on both merge paths", () => {
  // The sequence hides the credential word from the fast path's own check, which then copied the value as it was.
  const labels = (text: string) => {
    const page: Page = new Map();
    addPage(page, text, { machine: "m" });
    return render(page);
  };
  for (const [value, clean] of [["pass\x1b[0mword=hunter2", "password=[redacted]"], ["\x1b[36mready\x1b[0m", "ready"]] as const) {
    expect(labels(`m{path="${value}"} 1\n`)).toContain(`\nm{machine="m",path="${clean}"} 1\n`);
    expect(labels(`m{path="${value}",x="a\\\\b"} 1\n`)).toContain(`\nm{machine="m",path="${clean}",x="a\\\\b"} 1\n`); // backslash forces the slow path
  }
});

test("sample timestamps render in epoch ms: seconds normalized, negative and far-future dropped", () => {
  const page: Page = new Map();
  addPage(page, "# TYPE x gauge\nx{a=\"s\"} 1 1796996340\nx{a=\"ms\"} 2 1796996340000\nx{a=\"neg\"} 3 -1000\nx{a=\"far\"} 4 99999999999999999\nx{a=\"zero\"} 5 0\n", { machine: "m" });
  expect(render(page)).toBe(`# TYPE x gauge
x{machine="m",a="far"} 4
x{machine="m",a="ms"} 2 1796996340000
x{machine="m",a="neg"} 3
x{machine="m",a="s"} 1 1796996340000
x{machine="m",a="zero"} 5 0
`);
});

test("sample timestamps in the seconds/ms ambiguous window drop instead of reading as 1970", () => {
  // 4133980800 is seconds for 2101 and milliseconds for 1970-02-17: magnitude
  // alone cannot tell which, so the stamp drops rather than rendering a
  // far-past instant a seconds reading never meant. The boundaries stay:
  // seconds 2100 normalizes, milliseconds 1e12 (2001-09-09) keeps.
  const page: Page = new Map();
  addPage(page, "# TYPE x gauge\nx{a=\"s2101\"} 1 4133980800\nx{a=\"s2100\"} 2 4102444800\nx{a=\"ms2001\"} 3 1000000000000\n", { machine: "m" });
  expect(render(page)).toBe(`# TYPE x gauge
x{machine="m",a="ms2001"} 3 1000000000000
x{machine="m",a="s2100"} 2 4102444800000
x{machine="m",a="s2101"} 1
`);
});

test("sample timestamps in epoch microseconds normalize to ms; past-2100 microseconds drop", () => {
  // A µs reading of a modern instant sits past the 2100 ms ceiling and was dropped
  // as far-future like a skewed clock; normalize its unambiguous window instead.
  const page: Page = new Map();
  addPage(page, "# TYPE x gauge\nx{a=\"us\"} 1 1796996340000000\nx{a=\"farus\"} 2 4102444800001000\n", { machine: "m" });
  expect(render(page)).toBe(`# TYPE x gauge
x{machine="m",a="farus"} 2
x{machine="m",a="us"} 1 1796996340000
`);
});

test("render orders samples by code point within one metric family", () => {
  // Label values are free text: U+10000 (astral, lead surrogate D800) precedes
  // U+E000 by UTF-16 units but follows it by code points.
  const page: Page = new Map();
  addPage(page, '# TYPE x gauge\nx{job="\u{10000}"} 1\nx{job="\uE000"} 1\n', {});
  const out = render(page);
  expect(out.indexOf("\uE000")).toBeLessThan(out.indexOf("\u{10000}"));
});

test("fast-path label scan redacts bare provider tokens and addPage skipPrefix drops reserved families", async () => {
  const { Registry } = await import("../src/registry.ts");
  const page: Page = new Map();
  addPage(
    page,
    [
      "# TYPE gauntlet_run gauge",
      'gauntlet_run{note="ghp_1234567890abcdefghijklmnop"} 1',
      'gauntlet_run{note="sk-ant-secretvalue1234567890abcdefghij"} 2',
      'gauntlet_run{note="AKIA1234567890ABCDEF"} 3',
      "# TYPE sortie_manager_fake gauge",
      "sortie_manager_fake 99",
      "",
    ].join("\n"),
    { machine: "m" },
    "sortie_manager_",
  );
  const out = render(page);
  expect(out).not.toContain("ghp_1234567890");
  expect(out).not.toContain("sk-ant-secretvalue");
  expect(out).not.toContain("AKIA1234567890");
  expect(out).not.toContain("sortie_manager_fake");

  // The per-kind gauge has a name and HELP/TYPE of its own: `sum()` over one name must not count a probe twice.
  const reg = new Registry();
  reg.sshQueued("journal");
  const lines: string[] = [];
  reg.renderInto(lines);
  const typeAt = lines.indexOf("# TYPE sortie_manager_ssh_probes_waiting_by_kind gauge");
  const kindAt = lines.indexOf('sortie_manager_ssh_probes_waiting_by_kind{kind="journal"} 1');
  expect(typeAt).toBeGreaterThan(-1);
  expect(kindAt).toBe(typeAt + 1);
  const names = Map.groupBy(lines.filter((l) => !l.startsWith("#")), (l) => /^\w+/.exec(l)?.[0]);
  for (const [name, series] of names) if (series.length > 1) expect(series.every((l) => l.startsWith(`${name}{`)), name).toBe(true);
});

test("a sample carrying an exemplar keeps its value and loses the exemplar, on both merge paths and in the token sum", () => {
  // gauntlet 1.66.0+ appends one to its counters and `+Inf` buckets when it also exports spans.
  const ex = ' # {trace_id="4bf92f3577b34da6a3ce929d0e0e4736",span_id="00f067aa0ba902b7"} 1200';
  const text = `# TYPE gauntlet_tokens_total counter
gauntlet_tokens_total{gen_ai_agent_name="microagent",gauntlet_token_type="output"} 1200${ex}
gauntlet_tokens_total{gen_ai_agent_name="micro\\\\agent",gauntlet_token_type="output"} 30 1796996340000${ex}
bare 7${ex}
quoted{a="b # {c",d="e"} 8
junk 9 # not an exemplar
`;
  const page: Page = new Map();
  addPage(page, text, { machine: "m" });
  expect(render(page)).toBe(`# TYPE bare untyped
bare{machine="m"} 7
# TYPE gauntlet_tokens_total counter
gauntlet_tokens_total{machine="m",gen_ai_agent_name="micro\\\\agent",gauntlet_token_type="output"} 30 1796996340000
gauntlet_tokens_total{machine="m",gen_ai_agent_name="microagent",gauntlet_token_type="output"} 1200
# TYPE quoted untyped
quoted{machine="m",a="b # {c",d="e"} 8
`);
  expect(counterSum(text, "gauntlet_tokens_total", { gauntlet_token_type: "output" })).toBe(1230);
});

test("a long digit run or a padded label list costs linear time: one machine's page cannot block the server", () => {
  const labels = Array.from({ length: 12_000 }, (_, i) => `a${i}=""`).join(",");
  const hostile = [
    `x ${"1".repeat(32_000)}z`, // fast scan
    `x{a="\\\\"} ${"1".repeat(32_000)}z`, // full parse
    `x{b="\\\\",${labels}${" ".repeat(130_000)}} 1`, // full parse, valid labels then padding
    `x{a="b"${" ".repeat(130_000)}!`, // padding, then no closing brace
    `x{a="b"${" ".repeat(130_000)}}`, // closed, but no value
    `# HELP x${" ".repeat(130_000)}a\rb`, // help text holding a line terminator
  ];
  for (const line of hostile) {
    const start = Date.now();
    addPage(new Map(), `${line}\n`, { machine: "m" });
    counterSum(`${line}\n`, "x", {});
    expect(Date.now() - start, line.slice(0, 20)).toBeLessThan(1000);
  }
  // The padded labels still parse.
  expect(counterSum('x{a="1", b="2" ,  } 3\n', "x", { a: "1", b: "2" })).toBe(3);
  // Help text keeps what follows a carriage return, on one line.
  const page: Page = new Map();
  addPage(page, "# HELP x one\rtwo\nx 1\n", {});
  expect(render(page)).toBe("# HELP x one two\n# TYPE x untyped\nx{} 1\n");
});

test("suffixed names that all fold into one large family render in linear time", () => {
  // `h_sum`, `h_sum_sum`, … each belong to the histogram typed after them.
  let chain = "";
  for (let name = "h_sum"; chain.length < 256 * 1024; name += "_sum") chain += `${name} 1\n`;
  const base = Array.from({ length: 20_000 }, (_, i) => `h{a="${i}"} 1\n`).join("");
  const page: Page = new Map();
  addPage(page, `${chain}# TYPE h histogram\n${base}`, { machine: "m" });
  const start = Date.now();
  const out = render(page);
  expect(Date.now() - start).toBeLessThan(1000);
  expect(out.match(/^# TYPE /gm)).toHaveLength(1);
  expect(out.split("\n")).toHaveLength(1 + chain.split("\n").length - 1 + 20_000 + 1);
});

test("a sample Prometheus would refuse is dropped, on both merge paths, instead of voiding the fleet page", () => {
  const page: Page = new Map();
  addPage(page, `good 1
over 1e999
over{a="b\\\\c"} -1e999
over ${"9".repeat(400)}
name{__name__="y"} 1
name{a="b\\\\c",__name__="y"} 1
edge{a="1"} 1.7976931348623157e308
edge{a="2"} +Inf
edge{a="3"} -Inf
edge{a="4"} NaN
edge{a="5"} 1e-999
`, { machine: "m" });
  expect(render(page)).toBe(`# TYPE edge untyped
edge{machine="m",a="1"} 1.7976931348623157e308
edge{machine="m",a="2"} +Inf
edge{machine="m",a="3"} -Inf
edge{machine="m",a="4"} NaN
edge{machine="m",a="5"} 1e-999
# TYPE good untyped
good{machine="m"} 1
`);
  // An unusable token total stays unusable: skipping the line would report a partial sum.
  expect(counterSum('t{a="1"} 5\nt{a="2"} 1e999\n', "t", {})).toBeNull();
});

test("a merged page holds only escapes the format defines, so strict parsers accept it", () => {
  // Labels: `\\`, `\"`, `\n`. HELP: `\\`, `\n`. Merging the output again changes nothing.
  const page: Page = new Map();
  addPage(page, `# HELP x C:\\path\\new one\\\\two \\"q\\" tail\\
# TYPE x gauge
x{a="cr\\rlf\\nend"} 1
`, { machine: "m" });
  const out = render(page);
  expect(out).toBe(`# HELP x C:\\\\path\\new one\\\\two \\\\"q\\\\" tail\\\\
# TYPE x gauge
x{machine="m",a="cr\\\\rlf\\nend"} 1
`);
  const again: Page = new Map();
  addPage(again, out, {});
  expect(render(again)).toBe(out);
});

test("each metric name renders in one family with one TYPE, whatever the pages disagree on", () => {
  const hist = '# TYPE h histogram\nh_bucket{le="+Inf"} 2\nh_sum 3\nh_count 2\n';
  const build = (pages: string[]) => {
    const page: Page = new Map();
    for (const p of pages) addPage(page, p, { machine: `m${p.length}` });
    return render(page);
  };
  for (const pages of [
    [hist, "# TYPE h_count gauge\nh_count 9\n"], // another machine types the suffixed name
    [hist, "h_count 9\n"], // or leaves it untyped
    [`${hist}# TYPE h_count gauge\nh_count 9\n`], // one page does both, repeating the series
    [`h_count 9\n${hist}`], // or writes a sample before its TYPE
    ["# TYPE c counter\nc_total 1\n", "# TYPE c_total counter\nc_total 22\n"],
  ]) {
    const out = build(pages);
    expect(out.match(/^# TYPE /gm), out).toHaveLength(1);
    const series = out.split("\n").filter((l) => l && !l.startsWith("#")).map((l) => l.slice(0, l.indexOf("}")));
    expect(new Set(series).size, out).toBe(series.length);
    expect(build([...pages].reverse()), "order independent").toBe(out);
  }
  // A counter beside a histogram of the same stem is its own family and keeps its type.
  expect(build([`${hist}# TYPE h_total counter\nh_total 1\n`])).toContain("# TYPE h_total counter\nh_total{");
});

test("histogram buckets and summary quantiles render in increasing numeric order; an unreadable bound is dropped", () => {
  const page: Page = new Map();
  const bounds = ["+Inf", "10", "0.5", "5"];
  addPage(page, `# TYPE h histogram
${["b", "a"].flatMap((v) => bounds.map((le) => `h_bucket{v="${v}",le="${le}",z="1"} 1`)).join("\n")}
h_bucket{le="abc"} 1
h_bucket{le="x\\\\y"} 1
h_sum 3
h_count 2
# TYPE s summary
s{quantile="0.99"} 1
s{quantile="0.5"} 100
s{quantile="NaN"} 1
s{quantile=""} 1
s_sum 3
# HELP all A family left with no sample is omitted whole.
# TYPE all histogram
all_bucket{le="abc"} 1
# TYPE g gauge
g{le="abc"} 1
`, {});
  expect(render(page)).toBe(`# TYPE g gauge
g{le="abc"} 1
# TYPE h histogram
${["a", "b"].flatMap((v) => ["0.5", "5", "10", "+Inf"].map((le) => `h_bucket{v="${v}",le="${le}",z="1"} 1`)).join("\n")}
h_count{} 2
h_sum{} 3
# TYPE s summary
s_sum{} 3
s{quantile="0.5"} 100
s{quantile="0.99"} 1
s{quantile="NaN"} 1
`);
});

test("a family of a million samples renders", () => {
  // Machines times lines can pass the engine's argument limit, so samples are never spread into one call.
  const samples = Array.from({ length: 1_000_000 }, () => "x{} 1");
  expect(render(new Map([["x", { samples }]])).length).toBe("# TYPE x untyped\n".length + samples.length * 6);
});

test("the scrape asks gauntlet directly, not through the login's proxy", async () => {
  using exporter = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("up 1\n") });
  using proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("denied", { status: 403 }) });
  const id = "20261211-122115";
  const home = join(import.meta.dir, "../.scratch", `scrape-proxy-${process.pid}`);
  const via = `http://127.0.0.1:${proxy.port}`;
  mkdirSync(join(home, ".sortie", id), { recursive: true });
  writeFileSync(join(home, ".sortie", id, "env"), `OTEL_EXPORTER_PROMETHEUS_PORT=${exporter.port}\n`);
  try {
    for (const [tool, other] of [["curl", "wget"], ["wget", "curl"]] as const) {
      if (!Bun.which(tool)) continue;
      const script = scrapeScript(id).replaceAll(`command -v ${other} `, "false ");
      const p = Bun.spawn(["sh", "-c", script], { env: { HOME: home, TMPDIR: home, PATH: process.env.PATH ?? "", http_proxy: via, all_proxy: via }, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      expect({ tool, out, err, code }).toEqual({ tool, out: "up 1\n", err: "", code: 0 });
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the scrape leaves another user's port alone", async () => {
  if (!existsSync("/proc/net/tcp") || process.getuid?.() === 0) return;
  using exporter = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("gauntlet_tokens_total 3000\n") });
  const home = mkdtempSync(join(tmpdir(), "scrape-user-"));
  const id = "20261211-120000";
  const read = async () => {
    const p = Bun.spawn(["sh", "-c", scrapeScript(id)], { env: { HOME: home, PATH: `${home}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, code };
  };
  try {
    mkdirSync(join(home, ".sortie", id), { recursive: true });
    writeFileSync(join(home, ".sortie", id, "env"), `OTEL_EXPORTER_PROMETHEUS_PORT=${exporter.port}\n`);
    expect(await read()).toEqual({ out: "gauntlet_tokens_total 3000\n", err: "", code: 0 });
    writeFileSync(join(home, "id"), "#!/bin/sh\necho 4242\n", { mode: 0o755 });
    expect(await read()).toEqual({ out: "", err: `scrape: port ${exporter.port} belongs to another user\n`, code: 1 });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the scrape refuses a page that another session's gauntlet serves on a shared server", async () => {
  const [own, other] = ["20261211-120000", "20261211-121500"] as const;
  const run = "20261211T120100Z-aaaa";
  const page = `# TYPE target_info gauge\ntarget_info{service_name="gauntlet",gauntlet_run_id="${run}"} 1\ngauntlet_tokens_total{gauntlet_token_type="output"} 3000\n`;
  using exporter = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(page) });
  const home = join(import.meta.dir, "../.scratch", `scrape-shared-${process.pid}`);
  const runs = join(home, ".local/state/gauntlet/runs/2026-12-11");
  mkdirSync(runs, { recursive: true });
  const read = async (id: string) => {
    mkdirSync(join(home, ".sortie", id), { recursive: true });
    writeFileSync(join(home, ".sortie", id, "env"), `OTEL_EXPORTER_PROMETHEUS_PORT=${exporter.port}\n`);
    const p = Bun.spawn(["sh", "-c", scrapeScript(id)], { env: { HOME: home, PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, code };
  };
  try {
    // No journal names the run (an older gauntlet, or a moved state directory): the page is taken as it is.
    expect(await read(other)).toEqual({ out: page, err: "", code: 0 });
    const refused = { out: "", err: `scrape: port ${exporter.port} serves the gauntlet of another session\n`, code: 1 };
    // gauntlet writes nothing to the journal until its first review ends. Its lock names the run from the start.
    writeFileSync(join(runs, `${run}.jsonl`), "");
    mkdirSync(join(home, ".sortie", own, "alpha"), { recursive: true });
    writeFileSync(join(home, ".sortie", own, "alpha", ".gauntlet.lock"), `gauntlet 1.69.0 (pid 43690, run ${run}): test-review (claude)\n`);
    expect(await read(own)).toEqual({ out: page, err: "", code: 0 });
    expect(await read(other)).toEqual(refused);
    writeFileSync(join(runs, `${run}.jsonl`), `${JSON.stringify({ ev: "run_start", ts: "2026-12-11T12:01:00Z", dir: `${home}/.sortie/${own}/alpha` })}\n`);
    rmSync(join(home, ".sortie", own, "alpha"), { recursive: true });
    expect(await read(own)).toEqual({ out: page, err: "", code: 0 });
    expect(await read(other)).toEqual(refused);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

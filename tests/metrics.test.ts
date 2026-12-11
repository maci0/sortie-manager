import { expect, test } from "bun:test";
import { addPage, counterSum, ratePerS, render, type Page } from "../src/metrics.ts";

// Shape of gauntlet's scrape page, trimmed.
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
  expect(render(page)).toBe(`# HELP gauntlet_tokens_total Tokens the review agents reported.
# TYPE gauntlet_tokens_total counter
gauntlet_tokens_total{machine="20261211-122115",repo="o/a",gen_ai_agent_name="microagent",gauntlet_review="doc-review",gauntlet_token_type="output"} 1200
gauntlet_tokens_total{machine="20261211-122115",repo="o/a",gen_ai_agent_name="microagent",gauntlet_review="doc-review",gauntlet_token_type="thinking"} 300
gauntlet_tokens_total{machine="20261211-130000",repo="o/\\"b\\"",gen_ai_agent_name="codex",gauntlet_review="perf-review",gauntlet_token_type="output"} 50
# TYPE gauntlet_review_duration_seconds histogram
gauntlet_review_duration_seconds_bucket{machine="20261211-122115",repo="o/a",gen_ai_agent_name="microagent",gauntlet_review="doc-review",le="+Inf"} 2
gauntlet_review_duration_seconds_sum{machine="20261211-122115",repo="o/a",gen_ai_agent_name="microagent",gauntlet_review="doc-review"} 90.5
gauntlet_review_duration_seconds_count{machine="20261211-122115",repo="o/a",gen_ai_agent_name="microagent",gauntlet_review="doc-review"} 2
# TYPE gauntlet_reviews_in_flight gauge
gauntlet_reviews_in_flight{machine="20261211-122115",repo="o/a"} 3
`);
});

test("token total sums a counter's samples; a page without it has none", () => {
  expect(counterSum(machineA, "gauntlet_tokens_total")).toBe(1500);
  expect(counterSum("# TYPE x counter\n", "gauntlet_tokens_total")).toBeNull();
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

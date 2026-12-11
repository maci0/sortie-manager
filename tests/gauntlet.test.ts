import { expect, test } from "bun:test";
import { aggregate, parseJournal, RATE_WINDOW_S } from "../src/gauntlet.ts";

const now = Date.parse("2026-12-11T13:40:00Z") / 1000;
const iso = (agoS: number) => new Date((now - agoS) * 1000).toISOString();
const ev = (o: Record<string, unknown>) => JSON.stringify({ dir: "/workspace", loop: 1, ...o });

// Shapes copied from a live journal (2026-12-11), trimmed.
const journal = [
  ev({ ev: "run_start", ts: iso(3600) }),
  ev({ ev: "review_start", ts: iso(1200), review: "bench-review", agent: "microagent", attempt: 1 }),
  ev({ ev: "review_end", ts: iso(900), review: "bench-review", agent: "microagent", attempt: 1, status: "ok", elapsed_s: 300, tokens: 30000, thinking: 10000, ins: 12, del: 3 }),
  ev({ ev: "review_start", ts: iso(500), review: "perf-review", agent: "codex", attempt: 1 }),
  ev({ ev: "review_start", ts: iso(400), review: "perf-review", agent: "claude", attempt: 2 }), // retry: attempt 1 never ends
  ev({ ev: "review_end", ts: iso(60), review: "perf-review", agent: "claude", attempt: 2, status: "fail", elapsed_s: 340, tokens: 6000 }),
  ev({ ev: "review_start", ts: iso(30), review: "doc-review", agent: "microagent", attempt: 1 }), // still running
  '{"ev":"review_end","ts":"2026-12-11T13:3', // cut by tail
].join("\n");

test("journal stats: outcomes, open reviews after a retry, token rates", () => {
  const s = parseJournal(`@@now\n${now}\n@@journal\n${journal}\n@@end\n`);
  expect(s).not.toBeNull();
  expect(s!.started).toBe(iso(3600));
  expect([s!.reviews, s!.ok, s!.failed, s!.inFlight]).toEqual([2, 1, 1, 1]);
  expect(s!.tokens).toBe(36000);
  expect(s!.thinking).toBe(10000);
  expect(s!.tokPerS).toBeCloseTo(6000 / RATE_WINDOW_S); // only perf-review ended inside the window
  expect(s!.tokPerAgentS).toBeCloseTo(36000 / 640);
  expect([s!.linesAdded, s!.linesRemoved]).toEqual([12, 3]);
  expect(s!.byAgent).toEqual({ microagent: { reviews: 1, tokens: 30000 }, claude: { reviews: 1, tokens: 6000 } });
});

test("a machine with no journal yet reports zero work and no agent rate", () => {
  const s = parseJournal(`@@now\n${now}\n@@journal\n@@end\n`)!;
  expect([s.started, s.reviews, s.tokPerAgentS, s.linesAdded]).toEqual([null, 0, null, null]);
  expect(parseJournal("@@now\n1\n")).toBeNull();
});

test("fleet aggregate sums machines and keeps unmeasured lines null", () => {
  const a = parseJournal(`@@now\n${now}\n@@journal\n${journal}\n@@end\n`)!;
  const b = parseJournal(`@@now\n${now}\n@@journal\n@@end\n`)!;
  const f = aggregate([a, a, b]);
  expect([f.machines, f.reviews, f.tokens, f.inFlight]).toEqual([3, 4, 72000, 2]);
  expect(f.tokPerS).toBeCloseTo((2 * 6000) / RATE_WINDOW_S);
  expect(f.linesAdded).toBe(24);
  expect(aggregate([b]).linesAdded).toBeNull();
  expect(f.byAgent.microagent).toEqual({ reviews: 2, tokens: 60000 });
});

/**
 * What `GET /api/gauntlet` answers: a copy of `RunStats` and `FleetStats` in `src/gauntlet.ts`, since `web/`
 * never imports `src/`. Keep the two in step; `tests/wire-types.test.ts` compares them.
 */

export type RunStats = {
  /** Null when the machine has no gauntlet journal yet. */
  started: string | null;
  reviews: number;
  ok: number;
  failed: number;
  timeouts: number;
  skipped: number;
  other: number;
  inFlight: number;
  tokens: number;
  thinking: number;
  /** Tokens of reviews that ended in the last RATE_WINDOW_S, per second of wall clock. */
  tokPerS: number;
  /** The same rate in each of the last 36 spans of RATE_WINDOW_S before the machine's own clock, oldest first, so the
   *  last value is `tokPerS`. Null before the run started and where a truncated journal no longer reaches. */
  trend: (number | null)[];
  /** How many of these spans, from the newest, the run was running in, or the longest of a fleet's runs. A null among them is a cut journal's. */
  trendSpans: number;
  /** Tokens per second of agent time, over every finished review that reported tokens. */
  tokPerAgentS: number | null;
  linesAdded: number | null;
  linesRemoved: number | null;
  /** The 32 agents with the most tokens (`MAX_AGENTS` on the server); the others are summed under `other`. */
  byAgent: Record<string, { reviews: number; tokens: number }>;
  /** The journal is longer than the server reads. All counts cover only the newest review events. */
  truncated: boolean;
};

export type FleetStats = Omit<RunStats, "started" | "tokPerAgentS"> & { machines: number };

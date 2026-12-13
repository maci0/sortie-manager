/**
 * Keep the page’s `/api/gauntlet` wire types in sync with server-computed
 * `RunStats`/`FleetStats` in `src/gauntlet.ts`. Like `Metrics` in app.ts and `Card` in `types.ts`, copy
 * them because web/ never imports src/.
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
  /** Tokens per second of agent time, over every finished review that reported tokens. */
  tokPerAgentS: number | null;
  linesAdded: number | null;
  linesRemoved: number | null;
  /** Top 32 agents by tokens plus an `other` overflow bucket (server `MAX_AGENTS`/`capAgents`). */
  byAgent: Record<string, { reviews: number; tokens: number }>;
  /** Journal exceeds the server's per-probe cap. All counts cover only the newest review events. */
  truncated: boolean;
};

export type FleetStats = Omit<RunStats, "started" | "tokPerAgentS"> & { machines: number };

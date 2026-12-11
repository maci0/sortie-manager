/**
 * The `/api/gauntlet` wire shapes as the page reads them. Mirrors `RunStats`/`FleetStats`
 * in `src/gauntlet.ts` (the server computes them): keep the two in step when a field changes.
 * The page owns its copy, like `Metrics` and `Card` in app.ts, so web/ never imports src/.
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
  byAgent: Record<string, { reviews: number; tokens: number }>;
  /** Journal exceeds the server's per-probe cap. All counts cover only the newest review events. */
  truncated: boolean;
};

export type FleetStats = Omit<RunStats, "started" | "tokPerAgentS"> & { machines: number };

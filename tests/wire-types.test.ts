import { expect, test } from "bun:test";
import { MAX_TTL_SECONDS, type LaunchLimits as RootLaunchLimits } from "../launchlimits.ts";
import { MAX_TTL_SECONDS as SERVER_MAX_TTL_SECONDS, type LaunchLimits as ServerLaunchLimits } from "../src/launchlimits.ts";
import type { FleetStats as ServerFleetStats, RunStats as ServerRunStats } from "../src/gauntlet.ts";
import type { AgentTelemetry as ServerAgentTelemetry } from "../src/agent-telemetry.ts";
import type { AgentTelemetry as WebAgentTelemetry } from "../web/agent-telemetry.ts";
import type { FleetStats as WebFleetStats, RunStats as WebRunStats } from "../web/gauntlet.ts";
import type { Card as ServerCard } from "../src/probes.ts";
import type { Card as WebCard } from "../web/types.ts";

// `web/` never imports `src/`, so wire types that ride both sides are hand-copied
// (`web/gauntlet.ts`, `web/agent-telemetry.ts`, `web/types.ts` Card) or shared via a
// root leaf (the TTL ceiling). These compile-time equalities are the drift pin the
// copies otherwise rely on a comment for: `bun run typecheck` fails if either side
// changes shape alone. The test body pins the one runtime value.
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;

// Held in a tuple the test reads, so `noUnusedLocals` stays satisfied without
// exporting from a test file (Biome `noExportsInTest`).
const eqChecks: [Assert<Equals<ServerRunStats, WebRunStats>>, Assert<Equals<ServerFleetStats, WebFleetStats>>, Assert<Equals<ServerAgentTelemetry, WebAgentTelemetry>>, Assert<Equals<ServerCard, WebCard>>, Assert<Equals<ServerLaunchLimits, RootLaunchLimits>>] = [true, true, true, true, true];

test("wire types copied across src/web stay equal, TTL ceiling single-sourced at root", () => {
  expect(eqChecks.every(Boolean)).toBe(true);
  expect(MAX_TTL_SECONDS).toBe(SERVER_MAX_TTL_SECONDS);
  expect(MAX_TTL_SECONDS).toBe(30 * 24 * 60 * 60);
});

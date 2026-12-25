import { expect, test } from "bun:test";
import { MAX_TTL_SECONDS } from "../launchlimits.ts";
import type { FleetStats as ServerFleetStats, RunStats as ServerRunStats } from "../src/gauntlet.ts";
import type { AgentTelemetry as ServerAgentTelemetry } from "../src/agent-telemetry.ts";
import type { AgentTelemetry as WebAgentTelemetry } from "../web/agent-telemetry.ts";
import type { FleetStats as WebFleetStats, RunStats as WebRunStats } from "../web/gauntlet.ts";
import type { Card as ServerCard } from "../src/probes.ts";
import type { Card as WebCard } from "../web/types.ts";

// `web/` does not import `src/`. The types of the answers are copied by hand (`web/gauntlet.ts`,
// `web/agent-telemetry.ts`, `Card` in `web/types.ts`), and `bun run typecheck` fails here when one side changes alone.
// Values both sides need stand in a module at the root, as the longest TTL does.
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;

// The test reads the tuple: `noUnusedLocals` allows no unused name, and Biome (`noExportsInTest`) no export from a test.
const eqChecks: [Assert<Equals<ServerRunStats, WebRunStats>>, Assert<Equals<ServerFleetStats, WebFleetStats>>, Assert<Equals<ServerAgentTelemetry, WebAgentTelemetry>>, Assert<Equals<ServerCard, WebCard>>] = [true, true, true, true];

test("the copied types of the answers are those of the server, and the longest TTL is 30 days", () => {
  expect(eqChecks.every(Boolean)).toBe(true);
  expect(MAX_TTL_SECONDS).toBe(30 * 24 * 60 * 60);
});

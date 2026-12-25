/**
 * Wire shapes that `app.ts` shares with the modules it loads, in a file of their own so that none
 * of those imports `app.ts` back.
 */

import type { RunStats } from "./gauntlet.ts";

/**
 * The machine states of sortie (backend.Status). `lampOf` (`web/viz/model.ts`) maps each to a lamp.
 * The wire carries a plain string (`Item.machine`), which nothing validates here: a state that is
 * not in this list reads as caution, never as idle.
 */
export type MachineState = "running" | "finished" | "unknown" | "failed" | "refused" | "stopped";

export type Item = {
  name?: string | null;
  labels?: string[];
  id: string;
  backend: string;
  machine: string;
  repo: string | null;
  branch: string | null;
  profile: string;
  created: string;
  sortie_version: string | null;
  gauntlet_version: string | null;
  microagent_version: string | null;
  dir?: string;
  host?: string | null;
};

export type Card =
  | { kind: "kv"; title: string; rows: [string, string][]; paths?: string[] }
  | { kind: "lines"; title: string; lines: string[] }
  | { kind: "progress"; title: string; done: number; total: number; label: string };

/** A gauntlet run plus its live token rate: `live` is tokens per second from gauntlet's Prometheus counter, null until two scrapes a minute apart (or a gauntlet without the endpoint). */
export type Run = RunStats & { live: number | null };

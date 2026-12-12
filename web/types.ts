/**
 * Wire shapes shared by the entry (`app.ts`) and the dashboard modules it
 * lazy-loads (`insights.ts`, `lanes.ts`, `profile-views.ts`). Owned here, as
 * a leaf, so those modules type against these without importing the
 * 2.4k-line entry back — that back-import was the `app <-> insights/lanes/
 * profile-views` cycle, and a type-only import of the entry also drags its
 * module init into every bundler graph that follows the edge.
 */

import type { RunStats } from "./gauntlet.ts";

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
  /** Added in sortie after 0.16.0; absent from older builds. */
  dir?: string;
  host?: string | null;
};

export type Card =
  | { kind: "kv"; title: string; rows: [string, string][]; paths?: string[] }
  | { kind: "lines"; title: string; lines: string[] }
  | { kind: "progress"; title: string; done: number; total: number; label: string };

/** A gauntlet run plus its live token rate: `live` is tokens per second from gauntlet's Prometheus counter, null until two scrapes a minute apart (or a gauntlet without the endpoint). */
export type Run = RunStats & { live: number | null };

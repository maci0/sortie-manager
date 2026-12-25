import { defined } from "../defined.ts";
// CPU of the local shell and bytes on the wire for two frames, Linux only. Both modes run without
// their idle sleeps.
import assert from "node:assert/strict";
import { collectOutput, GROUP_SPAWN } from "../src/spawn.ts";
import { collectorScript } from "../src/stats.ts";

const samples = { full: [] as number[], summary: [] as number[] };
const bytes = { full: [] as number[], summary: [] as number[] };
for (let i = 0; i < 11; i++) {
  for (const mode of ["full", "summary"] as const) {
    const script = `frames=0; ${collectorScript(1, mode === "summary" ? "summary" : "full")
      .replaceAll("sleep 1;", "frames=$((frames + 1)); [ $frames -lt 2 ] || exit 0;")}`;
    const proc = Bun.spawn(["sh", "-c", script], { ...GROUP_SPAWN, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const { code, out } = await collectOutput(proc, { maxBytes: 8388608, timeoutMs: 15000 });
    assert.equal(code, 0);
    assert.equal(out.match(/^@@end$/gm)?.length, mode === "full" ? 3 : 2);
    assert.equal(out.match(/^@@df$/gm)?.length, mode === "full" ? 2 : 1);
    assert.equal(out.match(/^@@pids$/gm)?.length ?? 0, mode === "full" ? 2 : 0);
    samples[mode].push(Number(defined(proc.resourceUsage()).cpuTime.total));
    bytes[mode].push(Buffer.byteLength(out));
  }
}
const median = (values: number[]) => values.sort((a, b) => a - b)[5];
for (const mode of ["full", "summary"] as const) console.log(mode, median(samples[mode]), "CPU us,", median(bytes[mode]), "bytes");

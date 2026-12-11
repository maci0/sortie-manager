import { expect, test } from "bun:test";
import { parseProbe, probeScript } from "../src/probes.ts";

test("probe scripts splice only a valid session id", () => {
  expect(() => probeScript("bench", "x; rm -rf ~")).toThrow("invalid session id");
  expect(probeScript("shell", "20261211-122115")).toBeNull();
  expect(probeScript("bench", "20261211-122115")).toContain("~/.sortie/20261211-122115/run.log");
});

test("bench: the last JSON line of run.log becomes the result card", () => {
  const out = '@@exit\n0\n@@result\n{"cpu_events_per_s":1234.5,"disk_write_mib_s":null,"nested":{"x":1}}\n@@runlog\nbench: cpu\nbench: done\n@@end\n';
  const cards = parseProbe("bench", out);
  expect(cards[0]).toEqual({ kind: "kv", title: "Profile", rows: [["Exit status", "0"]] });
  expect(cards[1]).toEqual({ kind: "kv", title: "Result", rows: [["cpu_events_per_s", "1234.5"], ["disk_write_mib_s", "n/a"]] });
  expect(cards[2]).toEqual({ kind: "lines", title: "Run log", lines: ["bench: cpu", "bench: done"] });
});

test("a script still running shows no exit status", () => {
  const cards = parseProbe("k0s", "@@processes\n@@kubelet\nok\n@@datadir\nbin\nmanifests\n@@exit\n@@result\n@@runlog\n@@end\n");
  expect(cards[0]).toEqual({ kind: "kv", title: "Profile", rows: [["Exit status", "still running"]] });
  expect(cards[1]).toEqual({ kind: "kv", title: "Worker", rows: [["Kubelet health", "ok"], ["Data dir entries", "2"]] });
});

test("blender progress comes from the frame range and the last Fra: line", () => {
  const out = '@@processes\n 812 600 blender --background --disable-autoexec /s.blend -o /out/frame-###### -F PNG -x 1 -f 10..19\n@@exit\n@@result\n@@runlog\nFra:12 Mem:1.2G\nFra:14 Mem:1.3G\n@@end\n';
  const p = parseProbe("blender", out).find((c) => c.kind === "progress");
  expect(p).toEqual({ kind: "progress", title: "Render", done: 4, total: 10, label: "frame 14 of 10..19" });
});

test("nomad agent JSON becomes a client card; missing fields say n/a", () => {
  const agent = JSON.stringify({ member: { Name: "vm-1" }, config: { Datacenter: "dc1", Client: { NodeClass: "" } }, stats: { client: { known_servers: "10.0.0.1:4647", num_allocations: "3" } } });
  const cards = parseProbe("nomad", `@@health\n{"client":{"ok":true}}\n@@agent\n${agent}\n@@exit\n@@result\n@@runlog\n@@end\n`);
  const client = cards.find((c) => c.title === "Nomad client");
  expect(client).toEqual({
    kind: "kv",
    title: "Nomad client",
    rows: [["Node", "vm-1"], ["Datacenter", "dc1"], ["Node class", "n/a"], ["Known servers", "10.0.0.1:4647"], ["Allocations", "3"], ["Last heartbeat", "n/a"]],
  });
});

test("an incomplete answer is named, not rendered as empty cards", () => {
  expect(parseProbe("bench", "@@exit\n0\n")).toEqual([{ kind: "lines", title: "Probe", lines: ["the probe printed no complete answer"] }]);
});

import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { componentsScript } from "../src/components.ts";
import { DESKTOP_SCRIPT } from "../src/desktop.ts";
import { journalScript } from "../src/gauntlet.ts";
import { paseoProbe } from "../src/paseo.ts";
import { parseProbe, probeScript } from "../src/probes.ts";
import { redact, redactDeep, redactLines } from "../src/redact.ts";
import { parseSortieError } from "../src/sortie.ts";
import { hasLoneSurrogate } from "../src/text.ts";

test("probe scripts take only a valid session id", () => {
  expect(() => probeScript("bench", "x; rm -rf ~")).toThrow("invalid session id");
  // The id is checked before the shell profile answers null, so a bad id never reads as
  // "no panel".
  for (const profile of ["bench", "gauntlet", "k0s", "nomad", "blender", "shell", "unknown-profile"]) {
    expect(() => probeScript(profile, "x; rm -rf ~"), profile).toThrow("invalid session id");
    expect(() => probeScript(profile, "$(reboot)"), profile).toThrow("invalid session id");
  }
  expect(probeScript("shell", "20261211-122115")).toBeNull();
  expect(probeScript("bench", "20261211-122115")).toContain("~/.sortie/20261211-122115/run.log");
  // The older form of the id, without the year.
  expect(probeScript("bench", "1211-122115")).toContain("~/.sortie/1211-122115/run.log");
});

test("bench: the last JSON line of run.log becomes the result card", () => {
  const out = '@@exit\n0\n@@result\n{"cpu_events_per_s":1234.5,"disk_write_mib_s":null,"nested":{"x":1}}\n@@runlog\nbench: cpu\nbench: done\n@@end\n';
  const cards = parseProbe("bench", out);
  expect(cards[0]).toEqual({ kind: "kv", title: "Profile", rows: [["Exit status", "0"]] });
  expect(cards[1]).toEqual({ kind: "kv", title: "Result", rows: [["cpu_events_per_s", "1234.5"], ["disk_write_mib_s", "n/a"]] });
  expect(cards[2]).toEqual({ kind: "lines", title: "Run log", lines: ["bench: cpu", "bench: done"] });
});

test("the reports of sortie's bench and geekbench show what they measured, before the rest", () => {
  const rows = (profile: string, report: object) => parseProbe(profile, `@@result\n${JSON.stringify(report)}\n@@end\n`).flatMap((c) => (c.kind === "kv" && c.title === "Result" ? c.rows : []));
  const about = { script_sha256: "4cede76e", started_utc: "2026-12-23T20:50:16Z", system: { vcpus: 32 } };
  expect(rows("bench", {
    errors: {}, profile: "bench", scale: "full", ...about, workload: { disk_mib: 256 },
    metrics: [
      { name: "cpu_sha256_1_thread", unit: "MiB/s", value: 1234.56789 },
      { name: "disk_4k_random_read_qd1", unit: "IOPS", value: 9120 },
      { name: "https_time_to_first_byte", unit: "s", value: 0.081 },
      "not a metric", { name: "no value", unit: "s" },
    ],
  })).toEqual([
    ["cpu_sha256_1_thread", "1234.56789 MiB/s"], ["disk_4k_random_read_qd1", "9120 IOPS"], ["https_time_to_first_byte", "0.081 s"],
    ["profile", "bench"], ["scale", "full"], ["script_sha256", "4cede76e"], ["started_utc", "2026-12-23T20:50:16Z"],
  ]);
  const rest: [string, string][] = [["profile", "geekbench"], ["script_sha256", "4cede76e"], ["started_utc", "2026-12-23T20:50:16Z"]];
  const report = { errors: {}, profile: "geekbench", ...about, metrics: [] };
  expect(rows("geekbench", { ...report, geekbench: { exit_code: 0, multi_core_score: 18400, single_core_score: 3120, version: "6.7.1" } }))
    .toEqual([["single_core_score", "3120"], ["multi_core_score", "18400"], ...rest]);
  // Without a license Geekbench uploads the result and prints its address alone.
  expect(rows("geekbench", { ...report, geekbench: { exit_code: 0, result_url: "https://browser.geekbench.com/v6/cpu/123" } }))
    .toEqual([["result_url", "https://browser.geekbench.com/v6/cpu/123"], ...rest]);
});

test("a script still running shows no exit status", () => {
  const cards = parseProbe("k0s", "@@processes\n@@kubelet\nok\n@@datadir\nbin\nmanifests\n@@exit\n@@result\n@@runlog\n@@end\n");
  expect(cards[0]).toEqual({ kind: "kv", title: "Profile", rows: [["Exit status", "still running"]] });
  expect(cards[1]).toEqual({ kind: "kv", title: "Worker", rows: [["Kubelet health", "ok"], ["Data dir entries", "2"]] });
});

test("blender progress comes from the frame range and the last Fra: line", () => {
  const out = '@@processes\n 812 600 blender --background --disable-autoexec /s.blend -o /out/frame-###### -F PNG -x 1 -f 10..19\n@@exit\n@@result\n@@runlog\nFra:12 Mem:1.2G\nFra:14 Mem:1.3G\n@@end\n';
  const p = parseProbe("blender", out).find((c) => c.kind === "progress");
  expect(p).toEqual({ kind: "progress", title: "Render", done: 5, total: 10, label: "frame 14 of 10 to 19" });
});

test("nomad agent JSON becomes a client card; missing fields say n/a", () => {
  // The answer of a Nomad 2.1.1 client. `member` describes servers, so its name is empty here.
  const agent = (NodeName: string) => JSON.stringify({ member: { Name: "", Status: "none" }, config: { NodeName, Datacenter: "dc1", Client: { NodeClass: "" } }, stats: { client: { node_id: "4c9c3d92-a5a2-27ff-f3c1-17bce1153ed6", known_servers: "10.0.0.1:4647", num_allocations: "3" } } });
  const client = (name: string) => parseProbe("nomad", `@@health\n{"client":{"ok":true}}\n@@agent\n${agent(name)}\n@@exit\n@@result\n@@runlog\n@@end\n`).find((c) => c.title === "Nomad client");
  expect(client("")).toMatchObject({ rows: expect.arrayContaining([["Node", "4c9c3d92-a5a2-27ff-f3c1-17bce1153ed6"]]) });
  expect(client("vm-1")).toEqual({
    kind: "kv",
    title: "Nomad client",
    rows: [["Node", "vm-1"], ["Datacenter", "dc1"], ["Node class", "n/a"], ["Known servers", "10.0.0.1:4647"], ["Allocations", "3"], ["Last heartbeat", "n/a"]],
  });
});

test("a non-object agent/tailscale JSON document falls back to its raw-text card", () => {
  for (const doc of ["null", '"x"', "[1]", "42"]) {
    const nomad = parseProbe("nomad", `@@agent\n${doc}\n@@end\n`).find((c) => c.title === "Nomad client");
    expect(nomad).toEqual({ kind: "lines", title: "Nomad client", lines: [doc] });
    const ts = parseProbe("k0s", `@@tailscale\n${doc}\n@@end\n`).find((c) => c.title === "Tailscale paths");
    expect(ts).toEqual({ kind: "lines", title: "Tailscale paths", lines: [doc] });
  }
});

test("a CRLF error line still parses", () => { const r = parseSortieError('progress 1\r\n{"error":{"kind":"spawn","message":"boom"}}\r\n', 3); expect(r).toEqual({ ok: false, kind: "spawn", message: "boom", exitCode: 3 }); });

test("error tails and card cuts never end in a lone surrogate", () => {
  const tail = parseSortieError(`${"x".repeat(4095)}\u{1f600}${"y".repeat(100)}`, 1).message;
  expect([...tail].some((c) => { const cp = c.codePointAt(0) ?? 0; return cp >= 0xd800 && cp <= 0xdfff; })).toBe(false);
  const cards = parseProbe("nomad", `@@health\nok\n@@agent\n${"a".repeat(299)}\u{1f600}\n@@end\n`);
  const card = cards.find((c) => c.title === "Nomad client");
  const line = card && card.kind === "lines" ? defined(card.lines[0]) : "";
  expect(line.length).toBe(299);
  expect([...line].some((c) => { const cp = c.codePointAt(0) ?? 0; return cp >= 0xd800 && cp <= 0xdfff; })).toBe(false);
});

test("a process line that the remote cut by bytes is cut again without a split cluster or lone surrogate", () => {
  const smile = "\u{1f600}";
  // 199 ASCII characters, an emoji and a tail: the emoji is character 200 and stays
  // whole, and the tail is dropped.
  const cards = parseProbe("gauntlet", `@@processes\n${"a".repeat(199)}${smile}tail\n@@end\n`);
  const line = cards.find((c) => c.title === "Agents");
  const text = line && line.kind === "lines" ? defined(line.lines[0]) : "";
  expect([...text].some((c) => { const cp = c.codePointAt(0) ?? 0; return cp >= 0xd800 && cp <= 0xdfff; })).toBe(false);
  expect(text).toBe("a".repeat(199) + smile);
  // 200 characters with a combining mark each are 200 characters.
  const marks = parseProbe("gauntlet", `@@processes\n${"e\u0301".repeat(200)}tail\n@@end\n`);
  const marksLine = marks.find((c) => c.title === "Agents");
  const marksText = marksLine && marksLine.kind === "lines" ? defined(marksLine.lines[0]) : "";
  expect(marksText).toBe("e\u0301".repeat(200));
});

test("process lists name their columns and write ages, and an empty one says so", () => {
  const agents = (rows: string) => parseProbe("gauntlet", `@@processes\n${rows}@@end\n`).find((c) => c.title === "Agents");
  expect(agents("  7191  5400 gauntlet -j 6 --push\n 30912   130 microagent  -p\n")).toMatchObject({ lines: ["  PID     AGE  COMMAND", " 7191  1h 30m  gauntlet -j 6 --push", "30912      2m  microagent  -p"] });
  expect(agents("")).toMatchObject({ lines: ["none found"] });
  expect(agents("@@nops\n")).toMatchObject({ lines: ["n/a, this machine has no ps command"] });
  for (const profile of ["gauntlet", "k0s"]) expect(probeScript(profile, "20261211-122110")).toContain("command -v ps >/dev/null 2>&1 || echo @@nops;");
});

test("an incomplete answer is named and shows no empty cards", () => {
  expect(parseProbe("bench", "@@exit\n0\n")).toEqual([{ kind: "lines", title: "Probe", lines: ["the probe printed no complete answer"] }]);
});

test("process lines never show a credential flag's value", () => {
  const out = "@@commits\n@@worktree\n@@processes\n 442 11762 node serve --auth-token 18477c531a0a0d7b --port 26053 --pty-auth-token=5a52c22e --api-key k1\n@@end\n";
  const agents = parseProbe("gauntlet", out).find((c) => c.title === "Agents");
  expect(agents).toEqual({ kind: "lines", title: "Agents", lines: ["PID     AGE  COMMAND", "442  3h 16m  node serve --auth-token [redacted] --port 26053 --pty-auth-token=[redacted] --api-key [redacted]"] });
});

test("the gauntlet probe lists agents by command name, with bounded command lines", () => {
  // BSD and BusyBox ps have no `-C`, so awk filters `ps -eo pid,etimes,args` by the
  // basename of the command.
  expect(probeScript("gauntlet", "20261211-122115")).toContain("ps -eo pid,etimes,args");
  expect(probeScript("gauntlet", "20261211-122115")).not.toContain("-C gauntlet");
});

test("every awk of the process list runs with LC_ALL=C", () => {
  // In a UTF-8 locale `[0-9]` is a collation range, and `substr` counts
  // characters in gawk but bytes in mawk and BusyBox, so the start of the
  // arguments would depend on the machine. There are three forms: etimes, pid
  // and args, bare ps.
  for (const profile of ["gauntlet", "k0s", "blender"]) {
    const script = defined(probeScript(profile, "20261211-122115"));
    expect(script.match(/LC_ALL=C awk '\$1 ~ /g), profile).toHaveLength(3);
  }
  // The gauntlet match and the search for the tailscaled split fields and test
  // words, so they need it too.
  expect(defined(probeScript("gauntlet", "20261211-122115"))).toContain("LC_ALL=C awk '{n=split($3,a,\"/\");");
  expect(defined(probeScript("k0s", "20261211-122115"))).toContain("| LC_ALL=C awk '{for(i=1;i<=NF;i++) if($i ~ /tailscaled/) {print $i; exit}}')");
});

test("kubelet/nomad cards fetch through wget where curl is absent (musl/BusyBox machines)", async () => {
  // A small musl image has wget and no curl, and the card would show the shell's
  // `curl: not found`. The stub takes wget's options (URL last, body to stdout) and
  // fetches with the real curl; the PATH of the sections leaves out curl's folder.
  const curlBin = Bun.which("curl");
  const sh = Bun.which("sh");
  if (!curlBin || !sh) throw new Error(`test prerequisite missing from PATH: ${!curlBin ? "curl" : "sh"}`);
  const root = join(import.meta.dir, "..", ".scratch", `fetch-wget-${Bun.randomUUIDv7()}`);
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  try {
    for (const tool of ["head"]) {
      const real = Bun.which(tool);
      if (!real) throw new Error(`test prerequisite missing from PATH: ${tool}`);
      await Bun.spawn(["ln", "-s", real, join(bin, tool)]).exited;
    }
    // GNU and BusyBox both document `-O -`. The stub accepts no combined
    // `-qO-`, which some wgets do not parse.
    const stub = ["#!/bin/sh", 'for a in "$@"; do case "$a" in -qO-*) echo "combined -O refused" >&2; exit 2;; esac; last=$a; done', `exec "${curlBin}" -fsS "$last"`, ""].join("\n");
    writeFileSync(join(bin, "wget"), stub);
    await Bun.spawn(["chmod", "+x", join(bin, "wget")]).exited;
    const emptyBin = join(root, "bin-empty");
    mkdirSync(emptyBin, { recursive: true });
    const run = async (script: string, path: string) => {
      const proc = Bun.spawn([sh, "-c", script], { env: { PATH: path }, stdout: "pipe", stderr: "ignore" });
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      return { code, out };
    };
    // With neither tool, one plain line stands where the answer would be.
    const k0s = defined(probeScript("k0s", "20261211-122115"));
    const neither = await run(k0s.slice(k0s.indexOf("echo @@kubelet"), k0s.indexOf("echo @@datadir")), emptyBin);
    expect(neither.out).toBe("@@kubelet\ncurl or wget required\n");
    // The port refuses: the fetch fails and there is still a card.
    const refused = await run(k0s.slice(k0s.indexOf("echo @@kubelet"), k0s.indexOf("echo @@datadir")), bin);
    expect(refused.out.startsWith("@@kubelet\n")).toBe(true);
    const nomad = defined(probeScript("nomad", "20261211-122115"));
    const agent = await run(nomad.slice(nomad.indexOf("echo @@agent"), nomad.indexOf("echo @@exit")), bin);
    expect(agent.out.startsWith("@@agent\n")).toBe(true);
  } finally {
    rmSync(root, { recursive: true });
  }
});

test("process panels still list agents where ps has no etimes (BusyBox/musl ps)", async () => {
  // BusyBox ps does not know `etimes` and exits nonzero. The probe must then ask
  // for pid and args (without the age), and the exit 0 of the first awk on no
  // input must not hide that: POSIX sh has no pipefail.
  const sh = Bun.which("sh");
  if (!sh) throw new Error("test prerequisite missing from PATH: sh");
  const root = join(import.meta.dir, "..", ".scratch", `ps-fallback-${Bun.randomUUIDv7()}`);
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  try {
    const stub = [
      "#!/bin/sh",
      'case "$*" in',
      '*etimes*) echo "ps: bad keyword" >&2; exit 1;;',
      "*args*) printf '%s\\n' \"  PID COMMAND\" \"  123 /bin/gauntlet -j 6\" \"  124 /usr/bin/microagent review\" \"  125 /usr/bin/kubelet --flag\" \"  126 /usr/bin/blender -b -f 1..9\" \"  127 /bin/true\";;",
      "esac",
      "",
    ].join("\n");
    writeFileSync(join(bin, "ps"), stub);
    await Bun.spawn(["chmod", "+x", join(bin, "ps")]).exited;
    const env = { PATH: `${bin}:${process.env.PATH ?? ""}` };
    const run = async (script: string) => {
      const proc = Bun.spawn([sh, "-c", script], { env, stdout: "pipe", stderr: "ignore" });
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      return { code, out };
    };
    const gauntlet = defined(probeScript("gauntlet", "20261211-122115"));
    const g = await run(gauntlet.slice(gauntlet.indexOf("echo @@processes"), gauntlet.indexOf("echo @@exit")));
    expect(g.code).toBe(0);
    expect(g.out).toContain("/bin/gauntlet -j 6");
    expect(g.out).toContain("/usr/bin/microagent review");
    expect(g.out).not.toContain("/bin/true");
    const k0s = defined(probeScript("k0s", "20261211-122115"));
    const k = await run(k0s.slice(k0s.indexOf("echo @@processes"), k0s.indexOf("echo @@kubelet")));
    expect(k.out).toContain("kubelet");
    const blender = defined(probeScript("blender", "20261211-122115"));
    const b = await run(blender.slice(blender.indexOf("echo @@processes"), blender.indexOf("echo @@exit")));
    expect(b.out).toContain("blender -b -f 1..9");
    // The header row is no process.
    expect(g.out).not.toContain("COMMAND");
  } finally {
    rmSync(root, { recursive: true });
  }
});


test("process panels still list agents where ps rejects -o entirely (bare-ps BusyBox)", async () => {
  // Common builds of BusyBox refuse every `-o`, so the second form is empty
  // too. The bare `ps` (`PID USER TIME COMMAND`, no age) is the third, for all
  // three process panels.
  const sh = Bun.which("sh");
  if (!sh) throw new Error("test prerequisite missing from PATH: sh");
  const root = join(import.meta.dir, "..", ".scratch", `ps-bare-${Bun.randomUUIDv7()}`);
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  try {
    const stub = [
      "#!/bin/sh",
      'case "$*" in',
      "*-*) echo \"ps: unrecognized option\" >&2; exit 1;;",
      '""*) printf \'%s\\n\' "  PID USER TIME COMMAND" "  123 root 0:00 /bin/gauntlet -j 6" "  124 root 0:00 /usr/bin/microagent review" "  125 root 0:00 /usr/bin/kubelet --flag" "  126 root 0:00 /usr/bin/blender -b -f 1..9" "  127 root 0:00 /bin/true";;',
      "esac",
      "",
    ].join("\n");
    writeFileSync(join(bin, "ps"), stub);
    await Bun.spawn(["chmod", "+x", join(bin, "ps")]).exited;
    const env = { PATH: `${bin}:${process.env.PATH ?? ""}` };
    const run = async (script: string) => {
      const proc = Bun.spawn([sh, "-c", script], { env, stdout: "pipe", stderr: "ignore" });
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      return { code, out };
    };
    const gauntlet = defined(probeScript("gauntlet", "20261211-122115"));
    const g = await run(gauntlet.slice(gauntlet.indexOf("echo @@processes"), gauntlet.indexOf("echo @@exit")));
    expect(g.code).toBe(0);
    expect(g.out).toContain("123 - /bin/gauntlet -j 6");
    expect(g.out).toContain("124 - /usr/bin/microagent review");
    expect(g.out).not.toContain("/bin/true");
    const k0s = defined(probeScript("k0s", "20261211-122115"));
    const k = await run(k0s.slice(k0s.indexOf("echo @@processes"), k0s.indexOf("echo @@kubelet")));
    expect(k.out).toContain("kubelet");
    const blender = defined(probeScript("blender", "20261211-122115"));
    const b = await run(blender.slice(blender.indexOf("echo @@processes"), blender.indexOf("echo @@exit")));
    expect(b.out).toContain("blender -b -f 1..9");
    expect(g.out).not.toContain("COMMAND");
  } finally {
    rmSync(root, { recursive: true });
  }
});

test("k0s: tailscale peers show their path, a peer relay ahead of a direct address", () => {
  const status = JSON.stringify({
    Peer: {
      a: { HostName: "worker-d", Online: true, Active: true, CurAddr: "", Relay: "iad", PeerRelay: "203.0.113.40:40000:vni:7" },
      b: { HostName: "control", Online: true, Active: true, CurAddr: "198.51.100.7:41641", Relay: "sin", PeerRelay: "" },
      c: { HostName: "fallback", Online: true, Active: true, CurAddr: "", Relay: "nyc", PeerRelay: "" },
      d: { HostName: "quiet", Online: true, Active: false, CurAddr: "", Relay: "iad", PeerRelay: "" },
      e: { HostName: "gone", Online: false, Relay: "nyc" },
    },
  });
  const card = (out: string) => parseProbe("k0s", out).find((c) => c.title === "Tailscale paths");
  expect(card(`@@processes\n@@kubelet\nok\n@@datadir\n@@tailscale\n${status}\n@@exit\n@@result\n@@runlog\n@@end\n`)).toEqual({
    kind: "kv",
    title: "Tailscale paths",
    paths: ["Direct", "DERP", "Offline", "Idle", "Peer relay"],
    rows: [["control", "direct 198.51.100.7:41641"], ["fallback", "DERP nyc"], ["gone", "offline"], ["quiet", "idle, home DERP iad"], ["worker-d", "peer relay 203.0.113.40:40000:vni:7"]],
  });
  expect(card("@@processes\n@@kubelet\nok\n@@datadir\n@@tailscale\n@@exit\n@@result\n@@runlog\n@@end\n")).toBeUndefined(); // no tailscaled: no card
  expect(card("@@processes\n@@kubelet\n@@datadir\n@@tailscale\nfailed to connect to local tailscaled\n@@exit\n@@result\n@@runlog\n@@end\n")).toEqual({ kind: "lines", title: "Tailscale paths", lines: ["failed to connect to local tailscaled"] });
  // Sorted by code point: "Zebra" comes before "apple" on every host.
  const mixed = JSON.stringify({ Peer: { a: { HostName: "apple", Online: true }, b: { HostName: "Zebra", Online: true } } });
  const mixedCard = card(`@@tailscale\n${mixed}\n@@end\n`);
  expect(mixedCard?.kind === "kv" ? mixedCard.rows.map((r) => r[0]) : []).toEqual(["Zebra", "apple"]);
});

test("k0s: a tailscaled that is stopped or logged out is not connected, not idle", () => {
  // tailscaled 1.106 still lists its peers after `tailscale down` or once the node key has expired.
  const lines = (BackendState: string, Peer: object | null) =>
    parseProbe("k0s", `@@tailscale\n${JSON.stringify({ BackendState, Peer })}\n@@end\n`).find((c) => c.title === "Tailscale paths");
  const peers = { "nodekey:a": { HostName: "worker-two", Online: true, Active: false, CurAddr: "", Relay: "lab", PeerRelay: "" } };
  expect(lines("NeedsLogin", peers)).toEqual({ kind: "lines", title: "Tailscale paths", lines: ["not connected: NeedsLogin"] });
  expect(lines("NeedsLogin", null)).toEqual({ kind: "lines", title: "Tailscale paths", lines: ["not connected: NeedsLogin"] });
  expect(lines("Stopped", peers)).toEqual({ kind: "lines", title: "Tailscale paths", lines: ["not connected: Stopped"] });
  expect(lines("Running", peers)).toMatchObject({ kind: "kv", rows: [["worker-two", "idle, home DERP lab"]] });
});

test("the tailscale probe calls the client beside the running tailscaled with its socket, and nothing without one", async () => {
  const script = defined(probeScript("k0s", "20261211-122115"));
  const section = script.slice(script.indexOf("echo @@tailscale"), script.indexOf("echo @@exit"));
  const dir = join(import.meta.dir, "..", ".scratch", "ts-probe");
  mkdirSync(dir, { recursive: true });
  // The stub ps comes first in PATH, or the host's tailscaled would be found.
  const run = async (psLines: string) => {
    writeFileSync(join(dir, "ps"), `#!/bin/sh\nprintf '%s\\n' "bash -c other" ${psLines}\n`, { mode: 0o755 });
    const proc = Bun.spawn(["bash", "-c", section], { stdout: "pipe", stderr: "ignore", env: { PATH: `${dir}:${process.env.PATH}` } });
    return new Response(proc.stdout).text();
  };
  writeFileSync(join(dir, "tailscale"), '#!/bin/sh\nprintf \'{"args":"%s"}\\n\' "$*"\n', { mode: 0o755 });
  try {
    expect(await run(`"${dir}/tailscaled --state=/x/s --socket=/x/ts.sock --tun=ts0"`)).toBe('@@tailscale\n{"args":"--socket=/x/ts.sock status --json"}\n');
    expect(await run(`"/bin/sh ${dir}/tailscaled"`)).toBe('@@tailscale\n{"args":"status --json"}\n'); // default socket
    expect(await run("")).toBe("@@tailscale\n");
    // The `cut` of macOS prints a last line without a newline as it came, and the next header must not join
    // it.
    writeFileSync(join(dir, "cut"), "#!/bin/sh\nx=$(cat; echo .)\nprintf '%s' \"${x%.}\"\n", { mode: 0o755 });
    expect(await run(`"/bin/sh ${dir}/tailscaled"`)).toBe('@@tailscale\n{"args":"status --json"}\n');
    rmSync(join(dir, "cut"));
    // Without `-o` in BusyBox ps the first form finds nothing, and the bare
    // `ps` must find the daemon.
    const busy = async (psLines: string) => {
      writeFileSync(join(dir, "ps"), `#!/bin/sh\ncase "$1" in -e*) exit 1;; esac\nprintf '%s\\n' "bash -c other" ${psLines}\n`, { mode: 0o755 });
      const proc = Bun.spawn(["bash", "-c", section], { stdout: "pipe", stderr: "ignore", env: { PATH: `${dir}:${process.env.PATH}` } });
      return new Response(proc.stdout).text();
    };
    expect(await busy(`"${dir}/tailscaled --state=/x/s --socket=/x/ts.sock --tun=ts0"`)).toBe('@@tailscale\n{"args":"--socket=/x/ts.sock status --json"}\n');
    // A tailnet of 400 devices: tailscaled 1.106 writes at least 1,100 bytes for each.
    const Peer = Object.fromEntries(Array.from({ length: 400 }, (_, n) => [`nodekey:${n}`, { HostName: `laptop-${n}`, Online: false, PublicKey: "k".repeat(1000) }]));
    writeFileSync(join(dir, "status.json"), JSON.stringify({ BackendState: "Running", Peer }, null, 2));
    writeFileSync(join(dir, "tailscale"), `#!/bin/sh\ncat "${dir}/status.json"\n`, { mode: 0o755 });
    const card = parseProbe("k0s", `${await run(`"${dir}/tailscaled"`)}@@end\n`).find((c) => c.title === "Tailscale paths");
    expect(card?.kind === "kv" && card.rows.length).toBe(400);
    // POSIX head has no `-c`; tailscale uses `cut`, and nomad uses `awk` byte capping instead of `dd bs=1`.
    expect(script).not.toContain("head -c");
    const nomadScript = defined(probeScript("nomad", "20261211-122115"));
    expect(nomadScript).toContain("LC_ALL=C awk -v c=200000");
    expect(nomadScript).not.toContain("dd bs=1");
    expect(nomadScript).not.toContain("head -c");
    const awkCap = /LC_ALL=C awk -v c=200000 '[^']+'/.exec(nomadScript)?.[0];
    if (!awkCap) throw new Error("nomad agent awk cap missing");
    const multi = Bun.spawnSync(["sh", "-c", awkCap.replace("200000", "5")], { stdin: new TextEncoder().encode("abc\ndef\n") });
    expect(multi.stdout.toString()).toBe("abc\nd");
    const exact = Bun.spawnSync(["sh", "-c", awkCap.replace("200000", "4")], { stdin: new TextEncoder().encode("abc\ndef\n") });
    expect(exact.stdout.toString()).toBe("abc\n");
    const single = Bun.spawnSync(["sh", "-c", awkCap.replace("200000", "6")], { stdin: new TextEncoder().encode("abcdefghij") });
    expect(single.stdout.toString()).toBe("abcdef");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("blender reversed or overflowing frame ranges show no progress card", () => {
  const rev = "@@processes\n1 1 blender -f 19..10\n@@runlog\nFra:15\n@@end\n";
  expect(parseProbe("blender", rev).find((c) => c.kind === "progress")).toBeUndefined();
  const huge = "@@processes\n1 1 blender -f 0..99999999999999999999\n@@runlog\nFra:5\n@@end\n";
  expect(parseProbe("blender", huge).find((c) => c.kind === "progress")).toBeUndefined();
});

test("blender progress counts the frame in progress, from the first frame to the last", () => {
  const at = (fra: number) => parseProbe("blender", `@@processes\n1 1 blender -f 10..19\n@@runlog\nFra:${fra}\n@@end\n`).find((c) => c.kind === "progress");
  expect(at(10)).toMatchObject({ done: 1, total: 10 });
  expect(at(19)).toMatchObject({ done: 10, total: 10 });
  expect(at(99)).toMatchObject({ done: 10, total: 10 });
});

test("the tailscale probe trusts the client beside the daemon only when this user or root owns it", async () => {
  const script = defined(probeScript("k0s", "20261211-122115"));
  const section = script.slice(script.indexOf("echo @@tailscale"), script.indexOf("echo @@exit"));
  expect(section).toContain("stat -L -c %u");
  expect(section).toContain('cown" = "$me"');
  expect(section).toContain('cown" = "0"');
  expect(section).toContain("grep -Eq");
  // A stripped BusyBox grep has no `-o` and would find no daemon, so awk scans
  // the words.
  expect(section).not.toContain("grep -o");
  expect(section).toContain("for(i=1;i<=NF;i++)");
  // In a UTF-8 collation `[A-Za-z]` is wider than ASCII, so the check of the
  // socket path needs `LC_ALL=C`.
  expect(section).toContain("LC_ALL=C grep -Eq '^/[A-Za-z0-9_./-]+$'");
  const dir = join(import.meta.dir, "..", ".scratch", "ts-probe-owner");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ps"), "#!/bin/sh\nprintf '%s\\n' \"tailscaled --socket=/tmp/s;id\"\n", { mode: 0o755 });
  writeFileSync(join(dir, "tailscale"), '#!/bin/sh\nprintf \'{"args":"%s"}\\n\' "$*"\n', { mode: 0o755 });
  try {
    const proc = Bun.spawn(["bash", "-c", section], { stdout: "pipe", stderr: "ignore", env: { PATH: `${dir}:${process.env.PATH}` } });
    const out = await new Response(proc.stdout).text();
    expect(out).toBe('@@tailscale\n{"args":"status --json"}\n');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("run-log lines never show a credential flag's value", () => {
  const out = "@@runlog\nwave --auth-token abc123 done\n@@end\n";
  const cards = parseProbe("gauntlet", out);
  const runlog = cards.find((c) => c.title === "Run log");
  expect(runlog?.kind === "lines" ? runlog.lines : []).toEqual(["wave --auth-token [redacted] done"]);
  expect(JSON.stringify(cards)).not.toContain("abc123");
});

test("a lone surrogate in remote text becomes U+FFFD", () => {
  const out = "@@runlog\nline with \ud800 lone\n@@end\n"; // a real lone surrogate in the line
  const cards = parseProbe("gauntlet", out);
  expect(JSON.stringify(cards)).not.toContain("\\ud800");
  const runlog = cards.find((c) => c.title === "Run log");
  expect(runlog?.kind === "lines" ? runlog.lines : []).toEqual(["line with \uFFFD lone"]);
  // The processes section is cut by graphemes as well, and the cut must not leave a half.
  const proc = parseProbe("gauntlet", "@@commits\n@@worktree\n@@processes\n442 x\ud800y\n@@end\n");
  const agents = proc.find((c) => c.title === "Agents");
  expect(agents).toEqual({ kind: "lines", title: "Agents", lines: ["442 x\uFFFDy"] });
  expect(hasLoneSurrogate(JSON.stringify(proc))).toBe(false);
});

test("a colored run log hides credentials and shows no escape codes", () => {
  const log = ["\x1b[0;36m(APIServer pid=12)\x1b[0;0m INFO ready", "\x1b[36mtoken\x1b[0m=hunter2", '\x1b[34;1m"password"\x1b[0m: \x1b[0;32m"hunter2"\x1b[0m'];
  const cards = parseProbe("shell", `@@exit\n@@result\nnot json \x1b[36mtoken\x1b[0m=hunter2\n@@runlog\n${log.join("\n")}\n@@end\n`);
  expect(JSON.stringify(cards)).not.toContain("hunter2");
  expect(cards.find((c) => c.title === "Run log")).toEqual({ kind: "lines", title: "Run log", lines: ["(APIServer pid=12) INFO ready", "token=[redacted]", '"password": [redacted]'] });
});

test("credential assignments and authorization headers are redacted too", () => {
  const out = [
    "@@runlog",
    "TOKEN=abc123 wave done",
    "curl -H Authorization: Bearer abc123 https://x",
    "wave --apikey=abc123 --private-key abc123 done",
    "@@end",
    "",
  ].join("\n");
  const cards = parseProbe("gauntlet", out);
  const runlog = cards.find((c) => c.title === "Run log");
  expect(runlog?.kind === "lines" ? runlog.lines : []).toEqual([
    "TOKEN=[redacted] wave done",
    "curl -H Authorization: Bearer [redacted] https://x",
    "wave --apikey=[redacted] --private-key [redacted] done",
  ]);
  expect(JSON.stringify(cards)).not.toContain("abc123");
});

test("bare bearer, colon headers, URL and curl-user passwords are redacted; ordinary text is not", () => {
  expect(redact("Bearer abc.def")).toBe("Bearer [redacted]");
  expect(redact("Authorization: Token abc123")).toBe("Authorization: Token [redacted]");
  expect(redact("Authorization: abc123")).toBe("Authorization: [redacted]");
  expect(redact("password: hunter2 rest")).toBe("password: [redacted] rest");
  expect(redact("x-api-key: secret123")).toBe("x-api-key: [redacted]");
  expect(redact("curl -u admin:hunter2 https://internal/")).toBe("curl -u admin:[redacted] https://internal/");
  // The attached and the long spelling of the same curl option.
  expect(redact("curl -uadmin:hunter2 https://internal/")).toBe("curl -uadmin:[redacted] https://internal/");
  // The attached spelling at the start of a line.
  expect(redact("-uadmin:hunter2 run")).toBe("-uadmin:[redacted] run");
  expect(redact("curl --user admin:hunter2 https://internal/")).toBe("curl --user admin:[redacted] https://internal/");
  expect(redact("curl --user=admin:hunter2 https://internal/")).toBe("curl --user=admin:[redacted] https://internal/");
  expect(redact("-u admin:hunter2 run")).toBe("-u admin:[redacted] run");
  expect(redact("https://user:pass@host/path")).toBe("https://user:[redacted]@host/path");
  expect(redact("the authorize endpoint returned 200")).toBe("the authorize endpoint returned 200");
  expect(redact("time: 12:30 meeting")).toBe("time: 12:30 meeting");
});

// These stand alone, without a credential's name before them, so the patterns by name do not
// see them.
test("spaced assignments and bare credential values are redacted", () => {
  expect(redact("SOME_TOKEN = 'spaced-secret'")).toBe("SOME_TOKEN = [redacted]");
  expect(redact("ghp_1234567890abcdefghij")).toBe("[redacted]");
  // A line is scanned only when the hint matches, so the hint must cover every GitHub prefix in
  // SECRET_BARE.
  expect(redact("gho_1234567890abcdefghij")).toBe("[redacted]");
  expect(redact("ghu_1234567890abcdefghij")).toBe("[redacted]");
  expect(redact("ghs_1234567890abcdefghij")).toBe("[redacted]");
  expect(redact("ghr_1234567890abcdefghij")).toBe("[redacted]");
  expect(redact("sk-proj-1234567890abcdefghijklmnopqrstuvwx")).toBe("[redacted]");
  expect(redact("-----BEGIN PRIVATE KEY-----")).toBe("[redacted]");
  expect(redact("x -----BEGIN RSA PRIVATE KEY----- y")).toBe("x [redacted] y");
});

test("a private key is hidden however its lines were joined, prefixed or cut", () => {
  const [begin, end] = ["-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----"];
  const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj";
  expect(redact(`agent --private-key ${begin} ${body} ${body} aZ9= ${end} run`)).toBe("agent --private-key [redacted] run"); // as `ps` prints it
  expect(redact(`agent --private-key ${begin} ${body} ${body.slice(0, 20)}`)).toBe("agent --private-key [redacted]");
  expect(redact(`x ${begin}${body}${end} y`)).toBe("x [redacted] y");
  const log = ["app | start", `app | ${begin}`, `app | ${body}`, "app | aZ9=", `app | ${end}`, "app | done"];
  expect(redactLines(log)).toEqual(["app | start", "app | [redacted]", "[redacted]", "[redacted]", "[redacted]", "app | done"]);
  expect(redactLines(log.slice(1, 3))).toEqual(["app | [redacted]", "[redacted]"]);
  // A tail that starts inside the key: its END line tells what stands above.
  expect(redactLines([body, body, "aZ9=", end, "done"])).toEqual(["[redacted]", "[redacted]", "[redacted]", "[redacted]", "done"]);
  expect(redactLines(["ok", ...log.slice(2)])).toEqual(["ok", "[redacted]", "[redacted]", "[redacted]", "app | done"]);
  expect(redact(`${begin} not found in file`)).toBe("[redacted] not found in file");
});

test("a URL password at the end of what a process card shows is redacted", () => {
  const row = `  30912    130 microagent --task ${"x".repeat(135)} --remote https://deploy:s3cr3tpassw0rdvalue@git.example.com/acme/ledger.git`;
  // The machine must send the whole word, because only the `@` behind it shows what it is.
  const cut = Number(/processes; .*?\| cut -c1-(\d+)/.exec(probeScript("gauntlet", "20261211-122115") ?? "")?.[1]);
  const card = parseProbe("gauntlet", `@@commits\n@@worktree\n@@processes\n${row.slice(0, cut)}\n@@end\n`).at(-1);
  expect(JSON.stringify(card)).toContain("https://deploy:[red");
  expect(JSON.stringify(card)).not.toContain("s3cr3t");
});

test("counts, answers and directories under a name like a password's stay, provider keys go", () => {
  for (const kept of ["OLD_PWD=/home/me", "BUILD_PWD=/workspace", "TESTS_PASS=12 TESTS_FAIL=0", "UNIT_PASS=yes", "ALL_PASS: true", "npm_config_cache=/x", "hf_hub_download"]) expect(redact(kept)).toBe(kept);
  for (const name of ["MYSQL_PWD=/x9Kd8", "DB_PASS=1234", "DB_PASS=yes1"]) expect(redact(name)).toBe(`${name.split("=")[0]}=[redacted]`);
  for (const key of [`xai-${"aB3".repeat(26)}`, "tskey-auth-kABCDEF1CNTRL-abcdefghijklmnopqrstuv", `AIza${"a1_".repeat(11)}ab`, `glpat-${"a1".repeat(10)}`, `npm_${"a1".repeat(18)}`, `hf_${"a1".repeat(17)}`]) {
    expect(redact(`rejected: ${key}.`)).toBe("rejected: [redacted].");
  }
});

test("a quoted word full of backslashes is scanned in linear time", () => {
  const start = performance.now();
  expect(redact(`["TOKEN=${"\\a".repeat(4000)}"x`)).not.toContain("\\a\\a");
  expect(performance.now() - start).toBeLessThan(1000);
});

test("JSON-shaped credential fields are redacted whole, quotes and comma included", () => {
  // `result` cards and run logs mostly carry JSON: a quoted key with a quoted value.
  expect(redact('{"password":"hunter2"}')).toBe('{"password":[redacted]}');
  expect(redact('{"password": "hunter2", "token": "abc def"}')).toBe('{"password": [redacted], "token": [redacted]}');
  expect(redact('{"api_key":"xyz","ok":1}')).toBe('{"api_key":[redacted],"ok":1}');
  expect(redact('{"Authorization":"Bearer abc123"}')).toBe('{"Authorization":"[redacted]"}');
  expect(redact('{"client_secret":"s3cr3t"}')).toBe('{"client_secret":[redacted]}');
  expect(redact('{"note":"hello","password":"hunter2"}')).toBe('{"note":"hello","password":[redacted]}');
  // A number or another bare value after the colon is redacted too.
});

test("spaced and compact credential separators redact the value and keep the separator", () => {
  // With the separator itself taken for the value, the line read
  // `api-key [redacted] hunter2`.
  expect(redact("api-key = hunter2 rest")).toBe("api-key = [redacted] rest");
  expect(redact("TOKEN = hunter2 rest")).toBe("TOKEN = [redacted] rest");
  expect(redact("x-api-key : hunter2 rest")).toBe("x-api-key : [redacted] rest");
  expect(redact("--api-key : hunter2 rest")).toBe("--api-key : [redacted] rest");
  // Headers and JSON have no space after the colon.
  expect(redact("password:hunter2 rest")).toBe("password:[redacted] rest");
  expect(redact("x-api-key:hunter2 rest")).toBe("x-api-key:[redacted] rest");
  expect(redact('"password":"hunter2"')).toBe('"password":[redacted]');
  expect(redact("Authorization:hunter2 rest")).toBe("Authorization:[redacted] rest");
});

test("quoted credential values are redacted whole, not just their first word", () => {
  const out = '@@runlog\nwave --token "abc def" done\nwave --api-key=\'x y z\' done\n@@end\n';
  const cards = parseProbe("gauntlet", out);
  const runlog = cards.find((c) => c.title === "Run log");
  expect(runlog?.kind === "lines" ? runlog.lines : []).toEqual(["wave --token [redacted] done", "wave --api-key=[redacted] done"]);
  expect(JSON.stringify(cards)).not.toContain("abc");
  expect(JSON.stringify(cards)).not.toContain("x y z");
});

test("redactDeep redacts every string in a parsed value, keys included, and leaves other values alone", () => {
  // The server sends the answers of sortie (ls, status, doctor, launch copies) through
  // redactDeep. A failed check can print a credential in a nested field or key.
  expect(redactDeep({ checks: [{ message: "aws_secret_access_key=AKIAIOSFODNN7EXAMPLE token=ghp_1234567890abcdefghijklmnopqrstuv" }] })).toEqual({
    checks: [{ message: "aws_secret_access_key=[redacted] token=[redacted]" }],
  });
  expect(redactDeep(["--token abc123", { nested: ["Bearer abc.def", 42, true, null] }])).toEqual(["--token [redacted]", { nested: ["Bearer [redacted]", 42, true, null] }]);
  // Keys are remote text too.
  expect(redactDeep({ "token=abc123": "ok", "aws_secret_access_key=AKIAIOSFODNN7EXAMPLE": 1 })).toEqual({ "token=[redacted]": "ok", "aws_secret_access_key=[redacted]": 1 });
  expect(redactDeep("Bearer abc.def")).toBe("Bearer [redacted]");
  expect(redactDeep(42)).toBe(42);
  expect(redactDeep(null)).toBeNull();
  expect(redactDeep([])).toEqual([]);
  expect(redactDeep({})).toEqual({});
  // By intent: a value without a name, prefix or assignment is ordinary text, as in
  // redact. `{"password":"hunter2"}` alone is not hidden.
  expect(redactDeep({ password: "hunter2" })).toEqual({ password: "hunter2" });
});

test("nested JSON lone surrogates cannot reach a card field", () => {
  // In a line, the escape "\ud800" is six ASCII characters; the lone half appears only
  // after JSON.parse. Every field from remote JSON (result, nomad, tailscale) is
  // cleaned then.
  const result = parseProbe("shell", '@@result\n{"k\\ud800x":"a\\ud800b","n":2}\n@@end\n');
  expect(JSON.stringify(result)).toContain("a\uFFFDb");
  expect(hasLoneSurrogate(JSON.stringify(result))).toBe(false);
  expect(result).toEqual([{ kind: "kv", title: "Result", rows: [["k\uFFFDx", "a\uFFFDb"], ["n", "2"]] }]);
  const nomad = parseProbe("nomad", '@@agent\n{"config":{"NodeName":"a\\ud800b"}}\n@@end\n');
  expect(JSON.stringify(nomad)).toContain("a\uFFFDb");
  expect(hasLoneSurrogate(JSON.stringify(nomad))).toBe(false);
  const ts = parseProbe("k0s", '@@tailscale\n{"Peer":{"p":{"HostName":"a\\ud800b","Online":true,"CurAddr":"c\\udc00d"}}}\n@@end\n');
  expect(JSON.stringify(ts)).toContain("a\uFFFDb");
  expect(JSON.stringify(ts)).toContain("direct c\uFFFDd");
  expect(hasLoneSurrogate(JSON.stringify(ts))).toBe(false);
  // The order of the keys does not matter.
  expect(parseProbe("x", '@@result\n{"b":1,"a":2}\n@@end\n')).toEqual(parseProbe("x", '@@result\n{"a":2,"b":1}\n@@end\n'));
});

test("credentials escaped in JSON are redacted after the parse", () => {
  // A `\uXXXX` escape hides the credential from the redaction of the line. Result keys and
  // values, the Nomad agent's Name and the Tailscale HostName are redacted again after
  // JSON.parse.
  expect(parseProbe("bench", '@@result\n{"note":"Bearer\\u0020USECRETVALUE1"}\n@@end\n'))
    .toEqual([{ kind: "kv", title: "Result", rows: [["note", "Bearer [redacted]"]] }]);
  const nomad = parseProbe("nomad", '@@agent\n{"config":{"NodeName":"Bearer\\u0020NSECRETVALUE1"}}\n@@end\n');
  expect(JSON.stringify(nomad)).not.toContain("NSECRETVALUE1");
  expect(nomad).toContainEqual({ kind: "kv", title: "Nomad client", rows: [["Node", "Bearer [redacted]"], ["Datacenter", "n/a"], ["Node class", "n/a"], ["Known servers", "n/a"], ["Allocations", "n/a"], ["Last heartbeat", "n/a"]] });
  const ts = parseProbe("k0s", '@@tailscale\n{"Peer":{"p":{"HostName":"Bearer\\u0020TSECRETVALUE1","CurAddr":""}}}\n@@end\n');
  expect(JSON.stringify(ts)).not.toContain("TSECRETVALUE1");
});

test("every finite remote script runs under POSIX sh, not only under bash", async () => {
  // These scripts run in the login shell of the machine, which can be dash or BusyBox sh. A
  // bashism would fail there without an error, as empty cards. Each script that ends runs
  // here under the sh on PATH, with a stub HOME (on macOS, /bin/sh is bash in POSIX mode).
  const sh = Bun.which("sh") ?? Bun.which("dash");
  if (!sh) throw new Error("test prerequisite missing from PATH: sh (POSIX-shell leg)");
  const id = "20261211-122115";
  const home = join(tmpdir(), `manager-posix-sh-${Bun.randomUUIDv7()}`);
  const bin = join(home, ".sortie", id, "bin");
  mkdirSync(bin, { recursive: true });
  // componentsScript runs both updaters and exits with the first failure: here gauntlet
  // fails and microagent passes.
  writeFileSync(join(bin, "gauntlet"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  writeFileSync(join(bin, "microagent"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const run = async (script: string) => {
    const proc = Bun.spawn([sh, "-c", script], { stdin: "ignore", stdout: "pipe", stderr: "pipe", cwd: join(import.meta.dir, ".."), env: { ...process.env, HOME: home }, timeout: 60_000 });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out, err };
  };
  try {
    for (const profile of ["gauntlet", "k0s", "nomad", "blender", "bench"]) {
      const r = await run(defined(probeScript(profile, id)));
      expect({ profile, code: r.code, framed: r.out.includes("@@end") }, profile).toEqual({ profile, code: 0, framed: true });
      expect(r.err, profile).toBe("");
    }
    const journal = await run(journalScript(id));
    expect(journal.code).toBe(0);
    expect(journal.out).toContain("@@journal");
    expect(journal.out).toContain("@@end");
    expect(journal.err).toBe("");
    const components = await run(componentsScript(id, true));
    expect(components.code).toBe(3);
    // There is no profile.pid, so the probe ends at its first read with exit 1.
    for (const agents of [false, true]) {
      const paseo = await run(paseoProbe(id, agents));
      expect(paseo.code).toBe(1);
      expect(paseo.err).not.toContain("Syntax error");
    }
    // Only the outer script must parse here. The /dev/tcp pump runs in a bash of its
    // own.
    const desktop = await run(DESKTOP_SCRIPT);
    expect(desktop.err).not.toContain("Syntax error");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

/**
 * Runs a profile's probe under sh, with stub commands first on PATH and the given files in a stub session directory,
 * and parses what it prints.
 */
async function runProbe(profile: string, opts: { bin?: Record<string, string>; files?: Record<string, string>; edit?: (script: string) => string }) {
  const id = "20261211-122115";
  const root = join(import.meta.dir, "..", ".scratch", `probe-${Bun.randomUUIDv7()}`);
  const bin = join(root, "bin");
  const session = join(root, ".sortie", id);
  mkdirSync(bin, { recursive: true });
  mkdirSync(session, { recursive: true });
  for (const [name, body] of Object.entries(opts.bin ?? {})) writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  for (const [name, body] of Object.entries(opts.files ?? {})) {
    mkdirSync(dirname(join(session, name)), { recursive: true });
    writeFileSync(join(session, name), body);
  }
  try {
    const script = defined(probeScript(profile, id));
    const proc = Bun.spawn(["sh", "-c", opts.edit?.(script) ?? script], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: root } });
    return parseProbe(profile, await new Response(proc.stdout).text());
  } finally {
    rmSync(root, { recursive: true });
  }
}
const cardOf = (cards: ReturnType<typeof parseProbe>, title: string) => cards.find((c) => c.title === title);

test("answers and logs without a final newline keep the next section and the frame end", async () => {
  // The kubelet's `ok` and Nomad's compact JSON have no final newline, and a run.log can end
  // inside a line: the next `@@` header was then printed onto that line.
  const curl = 'for a; do u=$a; done; case "$u" in *10248*) printf ok;; *health*) printf \'{"client":{"ok":true}}\';; *) printf \'{"config":{"NodeName":"vm-1"}}\';; esac';
  const files = { "run.log": "step 1\nstep 2: 42%" };
  const log = { kind: "lines", title: "Run log", lines: ["step 1", "step 2: 42%"] };
  const k0s = await runProbe("k0s", { bin: { curl }, files });
  expect(cardOf(k0s, "Worker")).toMatchObject({ rows: [["Kubelet health", "ok"], ["Data dir entries", expect.any(String)]] });
  expect(cardOf(k0s, "Run log")).toEqual(log as never);
  const nomad = await runProbe("nomad", { bin: { curl }, files });
  expect(cardOf(nomad, "Client health")).toEqual({ kind: "lines", title: "Client health", lines: ['{"client":{"ok":true}}'] });
  expect(cardOf(nomad, "Nomad client")).toMatchObject({ rows: expect.arrayContaining([["Node", "vm-1"]]) });
  expect(cardOf(nomad, "Run log")).toEqual(log as never);
  expect(cardOf(await runProbe("bench", { files }), "Run log")).toEqual(log as never);
});

test("a Nomad worker with TLS is asked over HTTPS with its own certificate and token", async () => {
  // Nomad answers plain HTTP on a TLS listener with 400, so a healthy worker showed an error.
  const curl = [
    'args="$*"; [ "$1 $2" = "-K -" ] && conf=$(cat)',
    'case "$args" in *abc-123*) echo "token on argv";; esac',
    'case "$args" in *"--cacert $HOME/.sortie/"*"/ca.pem --cert $HOME/"*"/cert.pem --key $HOME/"*"/key.pem https://127.0.0.1:4646/"*) ;; *) echo "curl: (22) The requested URL returned error: 400" >&2; exit 22;; esac',
    'case "$args" in *health*) printf \'{"client":{"ok":true}}\'; exit;; esac',
    'if [ "$conf" = \'header = "X-Nomad-Token: abc-123"\' ]; then printf \'{"config":{"NodeName":"vm-1"}}\'; else echo "curl: (22) The requested URL returned error: 403" >&2; exit 22; fi',
  ].join("\n");
  const tls = { "nomad-tls/ca.pem": "", "nomad-tls/cert.pem": "", "nomad-tls/key.pem": "" };
  const withToken = await runProbe("nomad", { bin: { curl }, files: { ...tls, "nomad-tls/token": "abc-123" } });
  expect(cardOf(withToken, "Client health")).toEqual({ kind: "lines", title: "Client health", lines: ['{"client":{"ok":true}}'] });
  expect(cardOf(withToken, "Nomad client")).toMatchObject({ rows: expect.arrayContaining([["Node", "vm-1"]]) });
  const without = await runProbe("nomad", { bin: { curl }, files: tls });
  expect(cardOf(without, "Client health")).toEqual({ kind: "lines", title: "Client health", lines: ['{"client":{"ok":true}}'] });
  expect(cardOf(without, "Nomad client")).toEqual({ kind: "lines", title: "Nomad client", lines: ["curl: (22) The requested URL returned error: 403"] });
});

test("a run without an exit status is still running only while its tmux session exists", async () => {
  // A reboot ends the run without an exit-code file. sortie calls that run gone.
  const tmux = (code: number) => `[ "$*" = "has-session -t =sortie-20261211-122115" ] && exit ${code}; exit 0`;
  const status = async (code: number, files: Record<string, string>) => cardOf(await runProbe("bench", { bin: { tmux: tmux(code) }, files }), "Profile");
  expect(await status(1, { "run.log": "x\n" })).toMatchObject({ rows: [["Exit status", "n/a (no tmux session)"]] });
  expect(await status(0, { "run.log": "x\n" })).toMatchObject({ rows: [["Exit status", "still running"]] });
  expect(await status(1, { "run.log": "x\n", "exit-code": "3\n" })).toMatchObject({ rows: [["Exit status", "3"]] });
});

test("a run log holding diff hunks or a literal @@end is shown whole", async () => {
  // `@@ -1,3 +1,4 @@` at the start of a line read as a section header, and the log stopped there.
  const cards = await runProbe("bench", { files: { "run.log": "before\n@@ -1,3 +1,4 @@ func main\n+added\n@@end\nafter\n" } });
  expect(cardOf(cards, "Run log")).toEqual({ kind: "lines", title: "Run log", lines: ["before", " @@ -1,3 +1,4 @@ func main", "+added", " @@end", "after"] });
});

test("remote JSON is parsed before it is redacted, so credential-named fields cannot break a card", () => {
  // As real services print it. Redacted first, `"PublicKey": "nodekey:…",` and
  // `"TokenTTL":30000000000}` became invalid JSON, and the card showed raw text.
  const peer = { ID: "n2", PublicKey: "nodekey:bbbb", HostName: "worker", Online: true, Active: true, CurAddr: "198.51.100.7:41641", Relay: "iad" };
  const status = JSON.stringify({ Version: "1.80.0", HaveNodeKey: true, Self: { PublicKey: "nodekey:aaaa", HostName: "me" }, Peer: { "nodekey:bbbb": peer } }, null, 2).replaceAll("\n", "");
  expect(cardOf(parseProbe("k0s", `@@tailscale\n${status}\n@@end\n`), "Tailscale paths")).toEqual({
    kind: "kv", title: "Tailscale paths", rows: [["worker", "direct 198.51.100.7:41641"]], paths: ["Direct"],
  });
  const agent = JSON.stringify({ config: { NodeName: "vm-1", ACL: { ReplicationToken: "", TokenTTL: 30000000000 }, Datacenter: "dc1", Client: { NodeClass: "gpu" } }, stats: { client: { num_allocations: "3" } } });
  expect(cardOf(parseProbe("nomad", `@@agent\n${agent}\n@@end\n`), "Nomad client")).toMatchObject({
    kind: "kv", rows: [["Node", "vm-1"], ["Datacenter", "dc1"], ["Node class", "gpu"], ["Known servers", "n/a"], ["Allocations", "3"], ["Last heartbeat", "n/a"]],
  });
  expect(parseProbe("bench", '@@result\n{"tokens_per_s": 123.4, "wall_s": 9}\n@@end\n')).toEqual([{ kind: "kv", title: "Result", rows: [["tokens_per_s", "123.4"], ["wall_s", "9"]] }]);
});

test("a result field named like a credential hides its value", () => {
  const result = { password: "hunter2", api_key: "k-123", admin_password: 4711, has_token: true, secret: null, note: "--token abc123 ok" };
  expect(parseProbe("bench", `@@result\n${JSON.stringify(result)}\n@@end\n`)).toEqual([{
    kind: "kv", title: "Result",
    rows: [["admin_password", "[redacted]"], ["api_key", "[redacted]"], ["has_token", "true"], ["note", "--token [redacted] ok"], ["password", "[redacted]"], ["secret", "n/a"]],
  }]);
  // Color codes in a harmless name are dropped; they do not make it a credential.
  expect(parseProbe("bench", `@@result\n${JSON.stringify({ "\x1b[36mscore\x1b[0m": "fast", "\x1b[36mtoken\x1b[0m": "abc123" })}\n@@end\n`)).toEqual([{
    kind: "kv", title: "Result", rows: [["score", "fast"], ["token", "[redacted]"]],
  }]);
  // A plural in the name excuses a count and not a second credential word: `keystore` holds `keys`.
  expect(parseProbe("bench", '@@result\n{"input_tokens": 512, "keystore_password": 123456}\n@@end\n')).toEqual([{
    kind: "kv", title: "Result", rows: [["input_tokens", "512"], ["keystore_password", "[redacted]"]],
  }]);
  // Text that is not JSON is redacted before it is cut for display.
  const raw = JSON.stringify(parseProbe("nomad", "@@agent\nPermission denied: token=abc123\n@@end\n"));
  expect(raw).toContain("token=[redacted]");
  expect(raw).not.toContain("abc123");
});

test("the k0s probe does not list its own shell or take it for tailscaled", async () => {
  // sshd runs the probe as `$SHELL -c SCRIPT`, so ps shows the text of the script, which names
  // `kubelet` and `tailscaled`: three false rows in each panel, and a `tailscale: not found`
  // card.
  const id = "20261211-122115";
  const script = defined(probeScript("k0s", id));
  const ps = `cat <<'ROWS'\n  PID ELAPSED COMMAND\n  700    5000 /usr/bin/kubelet --node-ip=10.0.0.2\n  900       0 bash -c ${script}\nROWS`;
  const cards = await runProbe("k0s", { bin: { ps, tailscale: "echo called" } });
  const rows = cardOf(cards, "Processes");
  expect(rows).toMatchObject({ lines: ["PID     AGE  COMMAND", "700  1h 23m  /usr/bin/kubelet --node-ip=10.0.0.2"] });
  expect(cardOf(cards, "Tailscale paths")).toBeUndefined();
});

test("an unreadable k0s data directory reads n/a", async () => {
  // While k0s was still installing, the line `ls: cannot access …` counted as an entry.
  const entries = async (make: string | null) => {
    const dir = join(import.meta.dir, "..", ".scratch", `k0s-data-${Bun.randomUUIDv7()}`);
    if (make !== null) mkdirSync(join(dir, make), { recursive: true });
    try {
      const worker = cardOf(await runProbe("k0s", { edit: (s) => s.replaceAll("/var/lib/k0s-sortie", dir) }), "Worker");
      return worker?.kind === "kv" ? worker.rows[1] : null;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  expect(await entries(null)).toEqual(["Data dir entries", "n/a"]);
  expect(await entries("")).toEqual(["Data dir entries", "0"]);
  expect(await entries("bin")).toEqual(["Data dir entries", "1"]);
});

test("process panels read BusyBox ps built without -o, whose columns are PID USER VSZ STAT COMMAND", async () => {
  // The builds that refuse `-o` print these columns (procps/ps.c without ENABLE_DESKTOP).
  // With field 4 as the command, STAT was read and no agent matched.
  const ps = [
    'case "$*" in *-*) echo "ps: invalid option" >&2; exit 1;; esac',
    "cat <<'ROWS'",
    "  PID USER       VSZ STAT COMMAND",
    "    2 root         0 SW   [kthreadd]",
    "  123 root      1216 S    /bin/gauntlet -j 6",
    "  124 root      1216 S N  /usr/bin/microagent review",
    "123456 root      1216 S    /bin/gauntlet -j 7",
    "ROWS",
  ].join("\n");
  const rows = cardOf(await runProbe("gauntlet", { bin: { ps } }), "Agents");
  // This ps gives no age: n/a, not zero minutes.
  expect(rows).toMatchObject({ lines: ["   PID  AGE  COMMAND", "   123  n/a  /bin/gauntlet -j 6", "   124  n/a  /usr/bin/microagent review", "123456  n/a  /bin/gauntlet -j 7"] });
});

/**
 * A checkout with one commit for the gauntlet probe, and an environment that keeps git away from the host's
 * configuration.
 */
function checkout(): { dir: string; env: Record<string, string>; git: (...args: string[]) => string } {
  const dir = join(import.meta.dir, "..", ".scratch", `checkout-${Bun.randomUUIDv7()}`);
  mkdirSync(dir, { recursive: true });
  const env = { PATH: process.env.PATH ?? "", HOME: dir, GIT_CEILING_DIRECTORIES: join(dir, ".."), GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, env, encoding: "utf8", timeout: 60_000 });
  git("init", "-q", "--template="); // without the sample hooks, a dozen files that take seconds on a busy host
  writeFileSync(join(dir, "a.txt"), "one\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "first");
  return { dir, env, git };
}
const probeIn = (at: { dir: string; env: Record<string, string> }) =>
  parseProbe("gauntlet", execFileSync("sh", ["-c", defined(probeScript("gauntlet", "20261211-122115"))], { cwd: at.dir, env: at.env, encoding: "utf8", timeout: 60_000 }));

test("the gauntlet probe leaves the checkout's index alone", () => {
  // A plain `git status` writes the index again, under index.lock, when the times of a file
  // changed. An agent's `git commit` in that moment fails with "Unable to create index.lock:
  // File exists".
  const repo = checkout();
  try {
    const index = join(repo.dir, ".git", "index");
    utimesSync(join(repo.dir, "a.txt"), 1_700_000_000, 1_700_000_000);
    const before = readFileSync(index);
    expect(cardOf(probeIn(repo), "Uncommitted work")).toEqual({ kind: "lines", title: "Uncommitted work", lines: ["clean"] });
    expect(readFileSync(index).equals(before)).toBe(true);
    repo.git("status", "--short");
    expect(readFileSync(index).equals(before), "a plain status should write it again").toBe(false);
  } finally {
    rmSync(repo.dir, { recursive: true });
  }
});

test("uncommitted work reads n/a when git cannot tell", () => {
  const repo = checkout();
  const work = () => cardOf(probeIn(repo), "Uncommitted work");
  try {
    writeFileSync(join(repo.dir, "a.txt"), "two\n");
    expect(work()).toMatchObject({ lines: [" M a.txt"] });
    repo.git("checkout", "-q", "a.txt");
    repo.git("config", "status.branch", "true"); // adds a `## main` line to --short
    expect(work()).toMatchObject({ lines: ["clean"] });
    writeFileSync(join(repo.dir, ".git", "index"), "junk");
    expect(work()).toMatchObject({ lines: ["n/a"] });
    rmSync(join(repo.dir, ".git"), { recursive: true }); // sortie ssh stays in the home directory until the checkout exists
    expect(work()).toMatchObject({ lines: ["n/a"] });
  } finally {
    rmSync(repo.dir, { recursive: true });
  }
});

test("a progress bar in the run log shows its last state, as a terminal does", async () => {
  // Hours of updates are one line of many megabytes. Past the output cap the end of the frame was lost, and every card
  // with it.
  const bar = Array.from({ length: 200 }, (_, i) => `\rEpoch 1/3: ${i}/200`).join("");
  const cards = await runProbe("bench", { files: { "run.log": `loading\r\n${bar}\n10%\r@@ 20%\r\n${bar}` } });
  expect(cardOf(cards, "Run log")).toEqual({ kind: "lines", title: "Run log", lines: ["loading", "Epoch 1/3: 199/200", " @@ 20%", "Epoch 1/3: 199/200"] });
});

test("the kubelet and Nomad APIs are asked directly and not through the login's proxy", async () => {
  // A proxy refuses loopback addresses, so a healthy worker read "403" where http_proxy was set without no_proxy.
  using api = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  using proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("denied", { status: 403 }) });
  const via = `http://127.0.0.1:${proxy.port}`;
  const health = async (without: string) => {
    const edit = (s: string) => `http_proxy=${via} all_proxy=${via}; export http_proxy all_proxy; ${s.replaceAll("127.0.0.1:10248", `127.0.0.1:${api.port}`).replaceAll(`command -v ${without} `, "false ")}`;
    const worker = cardOf(await runProbe("k0s", { edit }), "Worker");
    return worker?.kind === "kv" ? worker.rows[0] : null;
  };
  if (Bun.which("curl")) expect(await health("wget")).toEqual(["Kubelet health", "ok"]);
  if (Bun.which("wget")) expect(await health("curl")).toEqual(["Kubelet health", "ok"]);
});

test("tailscale paths survive the client's version warning", () => {
  // The client writes it to stderr, before the JSON, while a tailscaled from before an upgrade still runs.
  const warning = 'Warning: client version "1.90.1" != tailscaled server version "1.88.0"';
  const status = '{  "Peer": {"p": {"HostName": "worker", "Online": true, "Active": true, "CurAddr": "198.51.100.7:41641"}}}';
  expect(cardOf(parseProbe("k0s", `@@tailscale\n${warning}${status}\n@@end\n`), "Tailscale paths")).toMatchObject({ kind: "kv", rows: [["worker", "direct 198.51.100.7:41641"]] });
  expect(cardOf(parseProbe("k0s", `@@tailscale\n${warning}failed to connect\n@@end\n`), "Tailscale paths")).toMatchObject({ kind: "lines", lines: [`${warning}failed to connect`] });
});

test("blender progress takes the frame range of this session's own render", async () => {
  // Two sessions on one server: the first process listed is the other session's.
  const line = (pid: number, range: string) => `echo "  ${pid} 60 blender --background /s.blend -F PNG -x 1 -f ${range}"`;
  const others = [101, 102, 103, 104, 105].map((pid) => line(pid, "1..100"));
  const progress = async (ps: string[], files: Record<string, string>) => cardOf(await runProbe("blender", { bin: { ps: ps.join("\n") }, files: { "run.log": "Fra: 550 | Mem: 9M\n", ...files } }), "Render");
  const own = { kind: "progress", title: "Render", done: 50, total: 100, label: "frame 550 of 501 to 600" };
  expect(await progress([...others, line(777, "501..600")], { "profile.pid": "777\n" })).toEqual(own as never);
  // After it ended, the range of the other render says nothing about this log.
  expect(await progress(others, { "profile.pid": "777\n", "exit-code": "0\n" })).toBeUndefined();
  // In a container (--image) sortie writes no pid.
  expect(await progress([line(777, "501..600")], {})).toEqual(own as never);
});

test("blender progress reads the log lines of Blender 5", () => {
  const log = (frame: number) => [
    `00:00.594  render           | Rendering frame ${frame}`,
    `00:00.594  render           | Fra: ${frame} | Mem: 0M | Synchronizing object | Light`,
    `00:00.608  render           | Fra: ${frame} | Mem: 1M | Finished`,
    `00:00.610  render           | Saved: '/out/frame-0000${frame}.png'`,
    "00:00.610  render           | Time: 00:00.00 (Saving: 00:00.00)",
  ].join("\n");
  const cards = parseProbe("blender", `@@processes\n 812 600 blender --background --disable-autoexec /s.blend -o /out/frame-###### -F PNG -x 1 -f 10..12\n@@runlog\n${log(10)}\n${log(11)}\n@@end\n`);
  expect(cards.find((c) => c.kind === "progress")).toEqual({ kind: "progress", title: "Render", done: 2, total: 3, label: "frame 11 of 10 to 12" });
});

test("a run log line of many megabytes does not take the panel with it", async () => {
  // The server keeps the first 8 MiB of an answer, so a longer one loses its frame end and every card.
  const cards = await runProbe("bench", { files: { "exit-code": "0\n", "run.log": `start\n${JSON.stringify({ rows: "x".repeat(5_000_000) })}\ndone\n` } });
  expect(JSON.stringify(cards).length).toBeLessThan(8 * 1024 * 1024);
  expect(cardOf(cards, "Profile")).toMatchObject({ rows: [["Exit status", "0"]] });
  expect(cardOf(cards, "Run log")).toMatchObject({ lines: ["start", expect.stringMatching(/^\{"rows":"x+$/), "done"] });
});

test.skipIf(process.platform !== "linux")("the agent list leaves out the agents of another session on the same server", async () => {
  // run.sh sets MICROAGENT_CONFIG for gauntlet, which passes it on to every agent. One started by hand has none.
  const agent = (session?: string) => Bun.spawn(["sleep", "60"], { env: { PATH: process.env.PATH ?? "", ...(session && { MICROAGENT_CONFIG: `/home/you/.sortie/${session}/microagent.toml` }) } });
  const agents = [agent("20261211-122115"), agent("20261211-150000"), agent()] as const;
  try {
    const ps = agents.map((a) => `echo "  ${a.pid}     5 /usr/bin/microagent review"`).join("\n");
    const card = cardOf(await runProbe("gauntlet", { bin: { ps } }), "Agents");
    expect(card?.kind === "lines" ? card.lines.slice(1).map((l) => l.trim().split(" ")[0]) : null).toEqual([agents[0], agents[2]].map((a) => String(a.pid)));
  } finally {
    for (const a of agents) a.kill();
  }
});

test("a result shows a large integer with the digits the job printed", () => {
  // A time in nanoseconds or a 64-bit seed is past 2^53, where a parsed number loses its last digits.
  const rows = (line: string) => {
    const card = cardOf(parseProbe("bench", `@@result\n${line}\n@@end\n`), "Result");
    return card?.kind === "kv" ? card.rows : null;
  };
  expect(rows('{"start_ns": 1766543210123456789, "low": -9223372036854775808, "mb_per_s": 12.5, "n": 3}')).toEqual([["low", "-9223372036854775808"], ["mb_per_s", "12.5"], ["n", "3"], ["start_ns", "1766543210123456789"]]);
  expect(rows('{"api_token": 1766543210123456789, "tokens": 1766543210123456789}')).toEqual([["api_token", "[redacted]"], ["tokens", "1766543210123456789"]]);
  expect(rows(`{"n": ${"9".repeat(500_000)}}`)).toEqual([["n", "Infinity"]]); // never converted, which is slow
});

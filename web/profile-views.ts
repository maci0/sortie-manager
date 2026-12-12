import type { Item, Run } from "./app.ts";
import { dashCard } from "./dashboard.ts";
import { el, svg } from "./dom.ts";
import { lampOf } from "./viz/model.ts";

type Focus = { title: string; note: string; field: "workspace" | "runner" | "host" | "checkout" | "version" | "reviews" };

// Defaults describe the launch contract. A running machine alone cannot confirm service readiness.
const profiles: Record<string, Focus> = {
  shell: { title: "Interactive workspaces", note: "Select a session to attach or inspect live resource use.", field: "workspace" },
  devcontainer: { title: "Dev containers", note: "Check startup logs before opening the workspace.", field: "workspace" },
  "code-server": { title: "Editor hosts", note: "Default editor port 8080. Check startup logs before forwarding.", field: "workspace" },
  jupyter: { title: "Notebook hosts", note: "Default JupyterLab port 8888. Inspect memory and GPU use per session.", field: "workspace" },
  gauntlet: { title: "Review queue", note: "Review counts come from the latest available journal.", field: "reviews" },
  paseo: { title: "Agent hosts", note: "Open a host for daemon version, agent counts and local forwarding.", field: "host" },
  docker: { title: "Docker hosts", note: "Inspect disk, memory and setup logs before scheduling builds.", field: "host" },
  buildkit: { title: "Build outputs", note: "Open a build to check its exit status, logs and artifacts.", field: "checkout" },
  playwright: { title: "Browser workers", note: "Check the WebSocket endpoint in the worker log. Default port 3000.", field: "host" },
  postgres: { title: "Database hosts", note: "Default port 5432. Check initialization logs and disk capacity.", field: "host" },
  redis: { title: "Cache hosts", note: "Default port 6379. Inspect memory, disk and snapshot logs.", field: "host" },
  ollama: { title: "Ollama hosts", note: "Default port 11434. Check model loading and GPU memory per host.", field: "host" },
  vllm: { title: "Inference hosts", note: "Default port 8000. Check model loading, GPU use and memory per host.", field: "host" },
  ray: { title: "Ray jobs", note: "Open a job to inspect processes, script output and artifacts.", field: "checkout" },
  ghrunner: { title: "GitHub Actions runners", note: "Expected registration names. Check GitHub Actions for online status and assigned jobs.", field: "runner" },
  blender: { title: "Render workers", note: "Select a worker for frame progress, render logs and GPU activity.", field: "host" },
  nomad: { title: "Nomad clients", note: "Select a client for agent health. Use Nomad for jobs and allocations when configured.", field: "host" },
  k0s: { title: "Kubernetes workers", note: "Open a worker for kubelet health and observed Tailscale paths. Machine state does not establish node readiness.", field: "host" },
  bench: { title: "Benchmark runs", note: "Open a run to compare CPU, memory, disk and network results.", field: "version" },
  geekbench: { title: "Geekbench runs", note: "Open a run to check the report and any published result.", field: "version" },
};
const script: Focus = { title: "Script runs", note: "Select a run to inspect its log, exit status and artifacts.", field: "checkout" };

export function profileFocus(name: string): Focus {
  return Object.hasOwn(profiles, name) ? profiles[name]! : script;
}

function network(): HTMLElement {
  const card = dashCard("k0s · Grok lab reference architecture");
  card.classList.add("wide");
  const diagram = svg("svg", { viewBox: "0 0 760 156", width: "100%", role: "img",
    "aria-label": "Controller and Tailscale gateway connect directly to workers over UDP. Encrypted worker traffic uses the EC2 peer relay in us-east-1 on UDP 40000, with public DERP fallback." });
  diagram.style.minWidth = "37rem";
  diagram.style.maxHeight = "13rem";
  const blue = "var(--cyan)", violet = "var(--magenta)", gold = "var(--amber)";
  function label(x: number, y: number, text: string, color: string, size = 11) {
    const node = svg("text", { x, y, fill: color, "text-anchor": "middle", "font-size": size });
    node.textContent = text;
    diagram.append(node);
  }
  function node(x: number, y: number, name: string, detail: string, color: string) {
    diagram.append(svg("rect", { x: x - 85, y: y - 23, width: 170, height: 46, rx: 8, fill: "var(--panel)", stroke: color }));
    label(x, y - 3, name, color, 13);
    label(x, y + 13, detail, "var(--dim)");
  }
  for (const [d, stroke, dash] of [
    ["M177 78 H205 V30 H280 M205 78 V126 H280", blue, "none"],
    ["M450 30 H504 Q520 30 520 46 V110 Q520 126 504 126 H450 M520 78 H575", violet, "none"],
    ["M450 30 Q470 30 470 60 V96 Q470 126 450 126", gold, "4 4"],
  ] as const) diagram.append(svg("path", { d, stroke, "stroke-width": 2, "stroke-dasharray": dash, fill: "none" }));
  node(92, 78, "Controller + gateway", "API 26443 · Konnectivity 28132", blue);
  node(365, 30, "Worker A", "Pod bridge", "var(--green)");
  node(365, 126, "Worker B", "Pod bridge", "var(--green)");
  node(660, 78, "EC2 peer relay", "us-east-1 · UDP 40000", violet);
  label(138, 40, "Direct UDP", blue);
  label(386, 82, "Public DERP fallback", gold);
  label(658, 40, "Encrypted worker traffic", violet);
  const scroll = el("div", {}, diagram);
  scroll.style.overflowX = "auto";
  card.append(scroll);
  return card;
}

export function profilePanel(profile: string, items: Item[], runs: Record<string, Run | { error: string }>, select: (id: string, focus: boolean) => void): HTMLElement[] {
  const { field, title, note } = profileFocus(profile);
  const headings = { workspace: "Branch", checkout: "Repository", host: "Host / backend", version: "Sortie version", runner: "Expected runner", reviews: "In flight / completed" };
  const body = el("tbody");
  const table = el("table", { className: "grid", "aria-label": title },
    el("thead", {}, el("tr", {}, ...["Session", headings[field], "Machine state"].map((name) => el("th", { scope: "col" }, name)))), body);
  for (const i of items) {
    const run = runs[i.id];
    const value = field === "runner" ? "sortie-" + i.id
      : field === "reviews" ? run && !("error" in run) ? `${run.inFlight} / ${run.reviews}` : null
      : field === "workspace" ? i.branch
      : field === "checkout" ? i.repo
      : field === "version" ? i.sortie_version
      : i.host || i.backend;
    const open = el("button", { type: "button", className: "mini" }, i.name ? `${i.name} · ${i.id}` : i.id);
    open.dataset.focusKey = "session:" + i.id;
    open.onclick = () => select(i.id, true);
    body.append(el("tr", {}, el("td", {}, open), el("td", {}, value || "n/a"),
      el("td", {}, el("span", { className: "lamp " + lampOf(i.machine), "aria-hidden": "true" }), i.machine)));
  }
  const scroll = el("div", {}, table);
  scroll.style.overflow = "auto";
  scroll.style.maxHeight = "13rem";
  const card = dashCard(title, el("p", { className: "hint" }, note), scroll);
  card.classList.add("wide");
  return profile === "k0s" ? [network(), card] : [card];
}

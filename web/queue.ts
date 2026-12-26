/** What became of queued launches while nobody looks at the queue: the count on its button, a toast, and the line that said they were submitted. */
import { dropPeriod, el, errMessage } from "./dom.ts";
import { backoffMs, pollTimer, type BrowserTimers, type PollTimer } from "./timers.ts";

export type Copy = { state: "queued" | "running" | "started" | "failed" | "cancelled"; message?: string; session?: string; warnings?: string[] };
/** `from` is the folder of the checkout. */
export type Job = { id: string; from: string; copies: Copy[] };

const POLL_MS = 5_000;
const SEEN_KEY = "sortie-manager.queue-seen";
/** A longer reason is read in the queue. */
const REASON_MAX = 160;

const pending = (job: Job): number => job.copies.filter((c) => c.state === "queued" || c.state === "running").length;
const lost = (job: Job): Copy[] => job.copies.filter((c) => c.state === "failed" || c.state === "cancelled");
const warnedCopies = (job: Job): Copy[] => job.copies.filter((c) => c.state === "started" && Boolean(c.warnings?.length));
const machines = (n: number): string => `${n} machine${n === 1 ? "" : "s"}`;

/** What warned so far on started copies, with the warning text when short enough. */
export function warningText(job: Job): string {
  const hits = warnedCopies(job);
  const unique = [...new Set(hits.flatMap((c) => c.warnings ?? []).map((w) => dropPeriod(w.trim())).filter(Boolean))];
  const detail = unique.join("; ");
  const what = hits.length === 1 ? "started with a warning" : `${hits.length} machines started with warnings`;
  return `${job.from}: ${what}${detail && detail.length <= REASON_MAX && !detail.includes("\n") ? `: ${detail}` : ""}`;
}

/** What failed so far, with the reason where all failed copies give the same one. */
export function failureText(job: Job): string {
  const bad = lost(job);
  const reasons = new Set(bad.map((c) => dropPeriod(c.message ?? "")));
  const [reason = ""] = reasons;
  const what = job.copies.length === 1 ? "the machine did not start" : `${bad.length} of ${job.copies.length} machines did not start`;
  return `${job.from}: ${what}${reasons.size === 1 && reason && reason.length <= REASON_MAX && !reason.includes("\n") ? `: ${reason}` : ""}`;
}

/** What to say of a batch once none of its copies is on its way any more. */
export function resultText(job: Job): string | null {
  const [all, bad] = [job.copies.length, lost(job).length];
  if (pending(job)) return null;
  if (bad) return `${all === 1 ? "The machine" : `${bad} of ${all} machines`} from ${job.from} did not start. The queue says why.`;
  return `${all === 1 ? "The machine" : `All ${all} machines`} from ${job.from} started.`;
}

type Page = {
  button: HTMLElement;
  read: () => Promise<{ jobs: Job[] }>;
  /** False while nobody would see or hear of it. */
  active: () => boolean;
  /** More machines have started than at the last look. */
  started: () => void;
  failed: (text: string, job: string) => void;
  /** A copy started with sortie warnings (for example a Grok hold warning). */
  warned?: (text: string, job: string) => void;
  /** Takes the place of the line about the submitted batch. `seen`: the open queue shows the same. */
  ended: (text: string, bad: boolean, seen: boolean) => void;
  storeGet: (key: string) => string | null;
  storeSet: (key: string, value: string) => boolean;
  timers: BrowserTimers;
};

/** Reads the queue only while something in it is on its way. */
export class QueueWatch {
  private readonly page: Page;
  private readonly name: string;
  private readonly badge = el("span", { className: "badge", "aria-hidden": "true", hidden: true });
  /** Failures this page has said, by job. Those from before it was opened count as said: they are only on the button. */
  private readonly told = new Map<string, number>();
  private readonly toldWarnings = new Map<string, number>();
  private running: number | null = null;
  /** The batch the page's line is about. */
  private batch: string | null = null;
  private readonly poll: PollTimer;
  private failures = 0;
  private waitingVisible = false;
  /** The record of the seen failures, where the browser had no room to store it. */
  private unstored: string | null = null;
  private readonly onVisible = () => {
    if (document.hidden || !this.waitingVisible) return;
    this.unwatchVisible();
    if (this.page.active()) void this.read();
    else this.pauseUntilVisible();
  };

  constructor(page: Page) {
    this.page = page;
    this.poll = pollTimer(page.timers, () => true, () => {
      if (this.page.active()) void this.read();
      else this.pauseUntilVisible();
    });
    this.name = page.button.getAttribute("aria-label") ?? "";
    page.button.append(this.badge);
  }

  /** `job` was submitted here, and the page's line says so. */
  submitted(job: string): void {
    this.batch = job;
    this.failures = 0;
    this.unwatchVisible();
    void this.read();
  }

  async read(): Promise<void> {
    try {
      this.take((await this.page.read()).jobs, false);
    } catch (e) {
      this.failures++;
      console.warn(`sortie-manager: cannot read the provisioning queue: ${errMessage(e)}`);
      if (this.batch !== null || this.badge.childElementCount) this.arm(backoffMs(POLL_MS, this.failures, 60_000));
    }
  }

  /** `seen`: the queue is open and shows these jobs. */
  take(jobs: Job[], seen: boolean): void {
    if (this.running === null) {
      for (const job of jobs) {
        if (job.id === this.batch) continue;
        this.told.set(job.id, lost(job).length);
        this.toldWarnings.set(job.id, warnedCopies(job).length);
      }
    }
    const was = this.seen();
    const now: Record<string, number> = {};
    let [unseen, waiting, running] = [0, 0, 0];
    for (const job of jobs) {
      const bad = lost(job).length;
      const warned = warnedCopies(job).length;
      waiting += pending(job);
      running += job.copies.filter((c) => c.state === "started").length;
      if (warned > (this.toldWarnings.get(job.id) ?? 0)) {
        if (!seen) this.page.warned?.(warningText(job), job.id);
        this.toldWarnings.set(job.id, warned);
      }
      if (!bad) continue;
      const known = seen ? bad : Math.min(bad, was[job.id] ?? 0);
      if (known) now[job.id] = known;
      unseen += bad - known;
      if (bad > Math.max(known, this.told.get(job.id) ?? 0)) this.page.failed(failureText(job), job.id);
      this.told.set(job.id, bad);
    }
    const record = JSON.stringify(now);
    if (record !== JSON.stringify(was)) this.unstored = this.page.storeSet(SEEN_KEY, record) ? null : record;
    if (this.running !== null && running > this.running) this.page.started();
    this.running = running;
    this.mark(waiting, unseen);
    if (this.batch !== null) {
      const job = jobs.find((j) => j.id === this.batch);
      const text = job ? resultText(job) : "";
      if (text !== null) {
        this.batch = null;
        this.page.ended(text, Boolean(job && lost(job).length), seen);
      }
    }
    this.failures = 0;
    this.poll.disarm();
    this.unwatchVisible();
    if (waiting) this.arm(POLL_MS);
  }

  private unwatchVisible(): void {
    if (!this.waitingVisible) return;
    this.waitingVisible = false;
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", this.onVisible);
    }
  }

  private pauseUntilVisible(): void {
    if (this.waitingVisible) return;
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      this.waitingVisible = true;
      document.addEventListener("visibilitychange", this.onVisible);
    }
  }

  private arm(delayMs: number): void {
    this.poll.disarm();
    if (!this.page.active()) {
      this.pauseUntilVisible();
      return;
    }
    this.poll.arm(delayMs);
  }

  /** A failure counts until the queue has shown it; before that, how many are on their way. */
  private mark(waiting: number, unseen: number): void {
    const part = (lamp: string, n: number) => [el("span", { className: `lamp ${lamp}` }), String(n)];
    this.badge.hidden = !(waiting || unseen);
    this.badge.className = `badge ${unseen ? "failed" : ""}`;
    this.badge.replaceChildren(...(unseen ? part("failed", unseen) : waiting ? part("busy", waiting) : []));
    this.page.button.setAttribute("aria-label", [this.name, ...(waiting ? [`${machines(waiting)} on the way`] : []), ...(unseen ? [`${machines(unseen)} did not start`] : [])].join(", "));
  }

  private seen(): Record<string, number> {
    try {
      const kept: unknown = JSON.parse(this.unstored ?? this.page.storeGet(SEEN_KEY) ?? "{}");
      return Object.fromEntries(Object.entries(kept ?? {}).filter((e): e is [string, number] => Number.isSafeInteger(e[1]) && e[1] > 0));
    } catch (e) {
      console.warn("sortie-manager: invalid record of the seen queue", e);
      return {};
    }
  }
}

import { errFields, logLine } from "./log.ts";
import { ridField } from "./requestctx.ts";

type Refusal = { status: 429 | 503; message: string };
/** `release(n)` gives back `n` of the reserved machines, `release()` all that are left. `log` writes the reason of a refusal: the caller logs only one it answers with, as a repeated launch can still join its job. */
type Admission = { release: (n?: number) => void } | Refusal & { log: () => void };

export class LocalLaunchBudget {
  private reserved = 0;
  private waiting = 0;
  private tail = Promise.resolve();

  private readonly ts: () => number;

  // Clock for the log lines: the server's, so a replayed run stamps the same instant.
  constructor(ts: () => number = () => Date.now()) {
    this.ts = ts;
  }

  async reserve(count: number, max: number, localCount: () => Promise<number | null>): Promise<Admission> {
    const full = { status: 429, message: `Local machine budget is ${max} saved sessions including pending launches` } as const;
    const refuse = (admission: Refusal, fields: Record<string, unknown>): Admission => {
      const line = { ...ridField(), count, max, reserved: this.reserved, ...fields };
      return { ...admission, log: () => logLine("warn", "launch budget refused", line, undefined, this.ts) };
    };
    // A count that is no count (0, negative, fractional, NaN) would add room when released, or
    // claim too little: refuse it as over the budget.
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(max) || max < 1 || count > max) return refuse(full, { reason: "invalid count" });
    if (this.waiting >= 16) return refuse({ status: 429, message: "Machine budget checks are busy. Try again shortly." }, { reason: "busy", waiting: this.waiting });
    this.waiting++;
    const previous = this.tail;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.tail = promise;
    // One reservation at a time: wait for the one before, which ends its turn in `finally`.
    await previous;
    try {
      // A launch that settles while the count is read may be missing from it, so its
      // reservation counts as of now.
      const reserved = this.reserved;
      // Logged, as the 503 below reads the same for every cause.
      const current = await localCount().catch((e: unknown) => {
        logLine("warn", "launch budget count failed", { ...ridField(), ...errFields(e) }, undefined, this.ts);
        return null;
      });
      // Anything but a count fails like an unreadable one: a negative or NaN number would pass
      // the sum below with every place taken.
      if (current === null || !Number.isSafeInteger(current) || current < 0) return refuse({ status: 503, message: "Cannot read the local sortie session count. Launch blocked by the machine budget." }, { reason: "count unreadable", current: current === null ? null : "invalid" });
      if (current + reserved + count > max) return refuse(full, { reason: "full", current });
      this.reserved += count;
      let left = count;
      return { release: (n = left) => {
        const freed = Math.min(n, left);
        left -= freed;
        this.reserved -= freed;
      } };
    } finally {
      this.waiting--;
      resolve();
    }
  }
}

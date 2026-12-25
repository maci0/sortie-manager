import { errFields, logLine } from "./log.ts";
import { ridField } from "./requestctx.ts";

/** `release(n)` gives back `n` of the reserved machines, `release()` all that are left. */
type Admission = { release: (n?: number) => void } | { status: 429 | 503; message: string };

export class LocalLaunchBudget {
  private reserved = 0;
  private waiting = 0;
  private tail = Promise.resolve();

  private readonly ts: () => number;

  // `ts` stamps this budget's log lines (wall clock; an ALS-bound per-request clock still
  // wins inside a request via logLine). Production wires the server's injected `ts` so a
  // replay stamps the same instant; the default keeps the real wall clock.
  constructor(ts: () => number = () => Date.now()) {
    this.ts = ts;
  }

  async reserve(count: number, max: number, localCount: () => Promise<number | null>): Promise<Admission> {
    const full = { status: 429, message: `Local machine budget is ${max} saved sessions including pending launches` } as const;
    // Every refusal below logs once with rid + counts: the 429/503 alone left an
    // operator with no line naming why launches were refused or how full the budget was.
    const refuse = (admission: typeof full | { status: 429 | 503; message: string }, fields: Record<string, unknown>): Admission => {
      logLine("warn", "launch budget refused", { ...ridField(), count, max, reserved: this.reserved, ...fields }, undefined, this.ts);
      return admission;
    };
    // A caller that reaches the aggregate with a non-count (0, negative, fractional, NaN) must
    // not mint headroom (`reserved -= count` on release) or understate its claim (`0.5` machines
    // admitted at a full store). Refuse like a full budget rather than admitting it.
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(max) || max < 1 || count > max) return refuse(full, { reason: "invalid count" });
    if (this.waiting >= 16) return refuse({ status: 429, message: "Machine budget checks are busy. Try again shortly." }, { reason: "busy", waiting: this.waiting });
    this.waiting++;
    const previous = this.tail;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.tail = promise;
    // Name a bearer whose tail rejected so the stall pivots on the first failure.
    await previous.catch((e: unknown) => {
      logLine("warn", "launch budget predecessor failed", { ...ridField(), ...errFields(e) }, undefined, this.ts);
    });
    try {
      // A launch that settles while info is running may be absent from its snapshot.
      const reserved = this.reserved;
      // A throwing count probe blocks the launch below; name its cause here instead of
      // swallowing it into the same bare 503 a plain sortie failure answers.
      const current = await localCount().catch((e: unknown) => {
        logLine("warn", "launch budget count failed", { ...ridField(), ...errFields(e) }, undefined, this.ts);
        return null;
      });
      // A non-count current (negative, fractional, NaN/Infinity, or past safe-integer range,
      // from a probe that coerced one) must fail closed like a null read: `current + reserved +
      // count > max` alone admits it — a negative or NaN current makes the sum pass at a full
      // store, understating saved sessions the budget exists to count.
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

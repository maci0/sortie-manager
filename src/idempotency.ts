/**
 * Bounded dedup ledger for one logical operation retried under one idempotency key.
 * A duplicate (sequential or concurrent) joins the first execution's promise and
 * replays its settled response body instead of re-running the side effect.
 * Keys expire after `ttlMs` and the ledger caps at `maxEntries`, oldest evicted
 * first, so retention cannot grow without bound. A caller that reuses a key with
 * a different payload hash gets `mismatch`, never the first payload's side effects.
 */
export type DedupResult<T> = { kind: "ran"; value: T } | { kind: "mismatch" };

export class DedupLedger<T> {
  private readonly entries = new Map<string, { hash: string; at: number; promise: Promise<T> }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** Runs `run` once per (key, hash); a concurrent or later duplicate within the window joins it. */
  async once(key: string, hash: string, run: () => Promise<T>): Promise<DedupResult<T>> {
    const t = this.now();
    for (const [k, e] of this.entries) if (t - e.at >= this.ttlMs) this.entries.delete(k);
    const hit = this.entries.get(key);
    if (hit) {
      if (hit.hash !== hash) return { kind: "mismatch" };
      return { kind: "ran", value: await hit.promise };
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    let promise!: Promise<T>;
    try {
      promise = run();
    } catch (e) {
      promise = Promise.reject(e);
    }
    // A rejected execution frees its key at once: the retry may run again.
    const entry = { hash, at: t, promise };
    this.entries.set(key, entry);
    void promise.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return { kind: "ran", value: await promise };
  }
}

/** Valid inbound idempotency key: bounded printable token, else none (operation runs unguarded, as before). */
export function idempotencyKey(headers: Headers): string | null {
  const k = headers.get("idempotency-key") ?? "";
  return /^[A-Za-z0-9._-]{1,128}$/.test(k) ? k : null;
}

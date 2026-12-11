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
  private readonly entries = new Map<string, { hash: string; at: number; promise: Promise<T>; claim?: boolean }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    private readonly now: () => number = () => performance.now(),
  ) {}

  private prune(t: number): void {
    for (const [k, e] of this.entries) if (t - e.at >= this.ttlMs) this.entries.delete(k);
  }

  private cap(): void {
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /** Runs `run` once per (key, hash); a concurrent or later duplicate within the window joins it. */
  async once(key: string, hash: string, run: () => Promise<T>): Promise<DedupResult<T>> {
    return this.every(key, hash, run, false);
  }

  /**
   * Like `once`, but the entry is dropped as soon as the run settles: concurrent duplicates
   * join the in-flight execution, while a later call runs again. For operations a caller may
   * legitimately repeat (an update check, a re-install), where only the overlap is harmful.
   */
  async coalesce(key: string, hash: string, run: () => Promise<T>): Promise<DedupResult<T>> {
    return this.every(key, hash, run, true);
  }

  private async every(key: string, hash: string, run: () => Promise<T>, evictOnSettle: boolean): Promise<DedupResult<T>> {
    const t = this.now();
    this.prune(t);
    const hit = this.entries.get(key);
    if (hit) {
      // A claim stands for an operation running outside this ledger (a spawned process):
      // joining it would replay a placeholder, so a duplicate reports a conflict instead.
      if (hit.claim) return { kind: "mismatch" };
      if (hit.hash !== hash) return { kind: "mismatch" };
      return { kind: "ran", value: await hit.promise };
    }
    this.cap();
    let promise!: Promise<T>;
    try {
      promise = run();
    } catch (e) {
      promise = Promise.reject(e);
    }
    const entry = { hash, at: t, promise };
    this.entries.set(key, entry);
    // A rejected execution frees its key at once: the retry may run again. With evictOnSettle
    // success frees it too, so only duplicates overlapping the run itself join it.
    const cleanup = () => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    };
    if (evictOnSettle) void promise.then(cleanup, cleanup);
    else void promise.catch(cleanup);
    return { kind: "ran", value: await promise };
  }

  /**
   * Claims `key` for a caller that runs its operation outside this ledger (a spawned process):
   * `claimed` for the first caller, `hit` while a claim stands, `mismatch` when the key was
   * claimed for a different payload. The claim stands until `release` or the TTL sweep on a
   * later call, whichever comes first, so a vanished holder cannot block the key for good.
   */
  claim(key: string, hash: string): "claimed" | "hit" | "mismatch" {
    const t = this.now();
    this.prune(t);
    const hit = this.entries.get(key);
    if (hit) return hit.hash !== hash ? "mismatch" : "hit";
    this.cap();
    this.entries.set(key, { hash, at: t, promise: Promise.resolve(null as unknown as T), claim: true });
    return "claimed";
  }

  /** Frees a claim taken with `claim`; releasing an unclaimed key is a no-op. */
  release(key: string): void {
    this.entries.delete(key);
  }
}

/** A bounded printable token, else none. */
export function validIdempotencyKey(v: string | null): string | null {
  return v !== null && /^[A-Za-z0-9._-]{1,128}$/.test(v) ? v : null;
}

/** Valid inbound idempotency key: bounded printable token, else none (operation runs unguarded, as before). */
export function idempotencyKey(headers: Headers): string | null {
  return validIdempotencyKey(headers.get("idempotency-key"));
}

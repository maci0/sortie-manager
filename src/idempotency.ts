/** Deduplicates concurrent/retried requests by key+payload hash (mismatch -> error; settled keys expire after `ttlMs`, oldest evicted at `maxEntries`). */
import { defined } from "../defined.ts";
import { pastMs } from "./clock.ts";
import { errFields, logLine } from "./log.ts";
import { ridField } from "./requestctx.ts";

export type DedupResult<T> = { kind: "ran"; value: T } | { kind: "mismatch" };

// `claim`: in-flight op (`claimScoped` has no promise; `guarded` carries its run promise).
type Entry<T> = { hash: string; at: number; promise?: Promise<T>; claim?: boolean; settled?: boolean; token?: object; scopedClient?: boolean };

export class DedupLedger<T> {
  private readonly entries = new Map<string, Entry<T>>();

  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(
    ttlMs: number,
    maxEntries: number,
    now: () => number = () => performance.now(),
  ) {
    // A NaN or Infinity cap would never evict (`size >= NaN` is never true) and a negative or
    // fractional TTL would expire entries nobody asked to expire. A TTL of zero (expire at
    // once) and a cap of one are allowed.
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 0) throw new Error("dedup ttl must be a non-negative integer");
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new Error("dedup capacity must be a positive integer");
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
  }

  private prune(t: number): void {
    // An entry in flight outlives the TTL until it settles: without it a duplicate would run
    // the effect again. After a clock step back `pastMs` keeps entries until the clock passes
    // `at + ttlMs` again.
    for (const [k, e] of this.entries) {
      if (!e.claim && !e.settled) continue;
      if (e.claim && !e.settled && e.promise) continue;
      if (pastMs(t, e.at, this.ttlMs)) this.entries.delete(k);
    }
  }

  private cap(): void {
    // Evicts the oldest settled entries. Runs in flight and claims stay, so the size can pass
    // the cap while they last: a claim ends by `release`, when its run settles, or by its TTL.
    while (this.entries.size >= this.maxEntries) {
      let victim: string | undefined;
      for (const [k, e] of this.entries) {
        if (e.claim || !e.settled) continue;
        victim = k;
        break;
      }
      if (victim === undefined) break;
      this.entries.delete(victim);
    }
  }

  /** Seeds a settled replay under `key` for an external op (e.g. terminal install); returns false if a live entry owns `key`. */
  seedReplay(key: string, hash: string, value: T): boolean {
    const t = this.now();
    this.prune(t);
    const hit = this.entries.get(key);
    if (hit) {
      if (hit.hash !== hash) return false;
      if (hit.claim && !pastMs(t, hit.at, this.ttlMs)) return false;
      if (!hit.claim) return false;
      this.entries.delete(key);
    }
    this.cap();
    this.entries.set(key, { hash, at: t, settled: true, promise: Promise.resolve(value) });
    return true;
  }

  private startRun(run: () => Promise<T>, target: Entry<T>, settle: (v: T) => void, fail: (e: unknown) => void): Promise<T> {
    let promise: Promise<T>;
    try {
      promise = run();
    } catch (e) {
      promise = Promise.reject(e);
    }
    target.promise = promise;
    void promise.then(settle, fail);
    return promise;
  }

  private async runEntry(key: string, hash: string, t: number, run: () => Promise<T>, opKey?: string): Promise<DedupResult<T>> {
    this.cap();
    // The key is taken before `run` starts, with a promise of its own: a duplicate that
    // arrives while `run` is still in its synchronous part (`run` calls the ledger) joins that
    // promise and does not run again.
    const { promise: entryPromise, resolve: settleEntry, reject: failEntry } = Promise.withResolvers<T>();
    // Nobody may have joined: a failure must not count as an unhandled rejection.
    void entryPromise.catch(() => {});
    const at = Math.min(t, this.now());
    const hasOp = opKey !== undefined;
    const opEntry: Entry<T> = hasOp ? { hash, at, promise: entryPromise, claim: true, token: {} } : { hash, at, promise: entryPromise };
    const clientEntry: Entry<T> = hasOp && key !== opKey ? { hash, at, promise: entryPromise } : opEntry;
    this.entries.set(opKey ?? key, opEntry);
    if (clientEntry !== opEntry) this.entries.set(key, clientEntry);
    const promise = this.startRun(run, opEntry, settleEntry, failEntry);
    void promise.then(
      () => {
        opEntry.settled = true;
        clientEntry.settled = true;
        if (hasOp) {
          // Drop `opKey` so subsequent deliberate calls run again; start `clientKey` replay TTL from settlement.
          if (this.entries.get(opKey) === opEntry) this.entries.delete(opKey);
          clientEntry.at = this.now();
        }
      },
      () => {
        // A failed run frees its key at once, so a retry may run.
        opEntry.settled = true;
        clientEntry.settled = true;
        if (hasOp && this.entries.get(opKey) === opEntry) this.entries.delete(opKey);
        if (this.entries.get(key) === clientEntry) this.entries.delete(key);
      },
    );
    return { kind: "ran", value: await promise };
  }

  /** Runs `run` once per key and hash; a duplicate within the window, at the same time or later, joins it. */
  async once(key: string, hash: string, run: () => Promise<T>): Promise<DedupResult<T>> {
    const t = this.now();
    this.prune(t);
    const hit = this.entries.get(key);
    if (hit) {
      // A live claim is an operation in progress, usually outside this ledger (a spawned
      // process) with no outcome to join: a conflict.
      if (hit.claim && !pastMs(t, hit.at, this.ttlMs)) return { kind: "mismatch" };
      // Checked before the takeover below: only the same payload may take over an expired
      // claim. Another one would remove the guard of an operation that may still run, and a
      // second copy could start.
      if (hit.hash !== hash) return { kind: "mismatch" };
      // An expired claim has no outcome to replay: take over the key and run.
      if (hit.claim) this.entries.delete(key);
      else return { kind: "ran", value: await defined(hit.promise) };
    }
    return this.runEntry(key, hash, t, run);
  }

  /** Whether an unexpired claim for `key` and `hash` stands, without making one: the launch
   * guard asks the ledger of the other transport before it starts a second machine. Settled
   * entries do not count: nothing is running behind them. */
  peek(key: string, hash: string): boolean {
    const t = this.now();
    this.prune(t);
    const e = this.entries.get(key);
    return e !== undefined && e.hash === hash && e.claim === true && !e.settled && !pastMs(t, e.at, this.ttlMs);
  }

  /** Runs `run` once per `opKey` (coalescing concurrent callers); stores replay under `clientKey` until TTL or `forget`. */
  async guarded(clientKey: string | null, opKey: string, hash: string, run: () => Promise<T>): Promise<DedupResult<T>> {
    const t = this.now();
    this.prune(t);
    // The caller's own key first: its outcome answers its retry, whatever run holds `opKey` by
    // then.
    const own = clientKey ? this.entries.get(clientKey) : undefined;
    if (own && !own.claim) return own.hash !== hash ? { kind: "mismatch" } : { kind: "ran", value: await defined(own.promise) };
    const opHit = this.entries.get(opKey);
    if (opHit) {
      // Without a promise the operation runs outside this ledger (a terminal): there is no
      // outcome to join. With one it is in flight at any age (`prune` keeps it past the TTL):
      // join it.
      if (!opHit.claim || !opHit.promise || opHit.hash !== hash) return { kind: "mismatch" };
      const value = await opHit.promise;
      // Nobody awaits this seed, so a failure is logged. The joiner has its `value`; only the
      // replay for its later retries is lost.
      if (clientKey && clientKey !== opKey) void this.once(clientKey, hash, async () => value).catch((e: unknown) => {
        // Without a clock argument: the clock may be what failed, and calling it here would
        // lose the line.
        logLine("warn", "idempotency replay seed failed", { ...ridField(), clientKey, opKey, ...errFields(e) });
      });
      return { kind: "ran", value };
    }
    // A terminal's claim on this key alone (its operation already ended) has no outcome to replay.
    if (own) return { kind: "mismatch" };
    return this.runEntry(clientKey ?? opKey, hash, t, run, opKey);
  }

  /** Claims an external op (e.g. `/ws/launch`) under `opKey` (+ optional `clientKey`) sharing one token; duplicates get `hit`/`mismatch`. */
  claimScoped(clientKey: string | null, opKey: string, hash: string): { verdict: "claimed"; token: object } | { verdict: "hit" | "mismatch" } | { verdict: "replay"; value: Promise<T> } {
    const t = this.now();
    this.prune(t);
    const opHit = this.entries.get(opKey);
    if (opHit) {
      if (opHit.hash !== hash) return { verdict: "mismatch" };
      // The caller's own entry replays when it has one. Else the operation belongs to another
      // caller, whose outcome is not this one's to replay: refused.
      const scoped = clientKey ? this.entries.get(clientKey) : undefined;
      if (scoped && !scoped.claim) return scoped.hash !== hash ? { verdict: "mismatch" } : { verdict: "replay", value: defined(scoped.promise) };
      return { verdict: "hit" };
    }
    if (clientKey && clientKey !== opKey) {
      const hit = this.entries.get(clientKey);
      // A finished run under the client's own key, over either transport, replays: a retry
      // after a lost response must not start a second copy.
      if (hit && !hit.claim) return hit.hash !== hash ? { verdict: "mismatch" } : { verdict: "replay", value: defined(hit.promise) };
      if (hit) return { verdict: hit.hash !== hash ? "mismatch" : "hit" };
    }
    this.cap();
    const token = {};
    this.entries.set(opKey, { hash, at: t, claim: true, token });
    if (clientKey && clientKey !== opKey) this.entries.set(clientKey, { hash, at: t, claim: true, token, scopedClient: true });
    return { verdict: "claimed", token };
  }

  /** Extends claim TTL if `token` still matches (prevents expiry during long-running ops). */
  refresh(key: string, token?: object): void {
    const e = this.entries.get(key);
    if (!e?.claim || (token !== undefined && e.token !== token)) return;
    e.at = this.now();
    // Both keys of a `claimScoped` pair bear the token: neither may expire while the other
    // lives.
    if (token !== undefined) for (const other of this.entries.values()) if (other !== e && other.claim && other.token === token) other.at = e.at;
  }

  /** Releases claim if `token` matches (or unconditionally when `token` omitted). */
  release(key: string, token?: object): void {
    const e = this.entries.get(key);
    if (!e) return;
    if (token !== undefined && e.token !== token) return;
    this.entries.delete(key);
    // Releasing the client key (a failed spawn or upgrade: nothing ran) frees the operation
    // key with it. Releasing the operation key (a launch that exited) frees only that one: the
    // client key stays for its window, which `refresh` restarts at exit.
    if (token !== undefined && e.scopedClient) for (const [k, other] of this.entries) if (other.claim && other.token === token) this.entries.delete(k);
  }

  /** Drops a settled outcome (e.g. on failure) only if entry still holds `value`. */
  forget(key: string, value: T): void {
    const e = this.entries.get(key);
    if (!e?.settled) return;
    if (e.claim && !e.promise) return;
    void defined(e.promise).then(
      (v) => {
        if (v === value && this.entries.get(key) === e) this.entries.delete(key);
      },
      () => {},
    );
  }
}

/** The key when it is 1 to 128 of `A-Z a-z 0-9 . _ -`, else null. */
export function validIdempotencyKey(v: string | null): string | null {
  return v !== null && /^[A-Za-z0-9._-]{1,128}$/.test(v) ? v : null;
}

/** The request's `idempotency-key` header, when valid. */
export function idempotencyKey(headers: Headers): string | null {
  return validIdempotencyKey(headers.get("idempotency-key"));
}

/**
 * Retries with the same key and payload, at the same time or later, join the first promise and
 * replay its settled response body without repeating the effect. A different payload hash
 * yields `mismatch`: no replay, no run. Settled keys expire after `ttlMs`, and at `maxEntries`
 * the oldest settled entry goes first.
 */
import { defined } from "../defined.ts";
import { pastMs } from "./clock.ts";
import { errFields, logLine } from "./log.ts";
import { ridField } from "./requestctx.ts";

export type DedupResult<T> = { kind: "ran"; value: T } | { kind: "mismatch" };

// `claim`: an operation in progress. One made by `claimScoped` runs outside this ledger and
// has no `promise`, as there is no result to hand out; one made by `guarded` has the promise
// of its run.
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

  /**
   * Stores a finished outcome under a client key, for an operation that ran outside this
   * ledger (an install in a terminal), so a retry with that key replays it. Returns false when
   * a live entry holds the key: that operation has not finished, and its outcome is not this
   * one. The caller releases its own claim first.
   */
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
    this.cap();
    // The key is taken before `run` starts, with a promise of its own: a duplicate that
    // arrives while `run` is still in its synchronous part (`run` calls the ledger) joins that
    // promise and does not run again.
    const { promise: entryPromise, resolve: settleEntry, reject: failEntry } = Promise.withResolvers<T>();
    // Nobody may have joined: a failure must not count as an unhandled rejection.
    void entryPromise.catch(() => {});
    const entry: Entry<T> = { hash, at: Math.min(t, this.now()), promise: entryPromise };
    this.entries.set(key, entry);
    const promise = this.startRun(run, entry, settleEntry, failEntry);
    // A failed run frees its key at once, so a retry may run.
    const cleanup = () => {
      entry.settled = true;
      if (this.entries.get(key) === entry) this.entries.delete(key);
    };
    void promise.then(
      () => {
        entry.settled = true;
      },
      cleanup,
    );
    return { kind: "ran", value: await promise };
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

  /**
   * Runs `run` once per operation `opKey`, whatever key its callers bear. The first caller
   * claims `opKey` before `run` starts, so a duplicate without a key, or with another one,
   * joins that run. `clientKey` keeps the outcome for the window, also that of a joiner, so
   * later retries replay it. The claim on `opKey` ends when the run settles, failed or not;
   * `forget` on `clientKey` drops the kept outcome.
   */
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
    this.cap();
    const token = {};
    const { promise: entryPromise, resolve: settleEntry, reject: failEntry } = Promise.withResolvers<T>();
    void entryPromise.catch(() => {});
    const opEntry: Entry<T> = { hash, at: Math.min(t, this.now()), promise: entryPromise, claim: true, token };
    this.entries.set(opKey, opEntry);
    const key = clientKey ?? opKey;
    const clientEntry: Entry<T> = clientKey ? { hash, at: opEntry.at, promise: entryPromise } : opEntry;
    if (clientKey) this.entries.set(clientKey, clientEntry);
    const promise = this.startRun(run, opEntry, settleEntry, failEntry);
    void promise.then(
      () => {
        opEntry.settled = true;
        clientEntry.settled = true;
        // Gone, so a later deliberate call runs again and only `clientKey` replays. Left in
        // place it would hold room `cap` cannot reclaim, and live replays would be evicted for
        // it.
        if (this.entries.get(opKey) === opEntry) this.entries.delete(opKey);
        // The replay window starts now: a run longer than the TTL would settle already
        // expired, and a retry after a lost response would run it again.
        clientEntry.at = this.now();
      },
      () => {
        opEntry.settled = true;
        clientEntry.settled = true;
        if (this.entries.get(opKey) === opEntry) this.entries.delete(opKey);
        if (this.entries.get(key) === clientEntry) this.entries.delete(key);
      },
    );
    return { kind: "ran", value: await promise };
  }

  /**
   * Claims an operation that runs outside this ledger (a launch in a terminal) for every
   * caller, with a key or without. The first caller gets `opKey` and its own `clientKey`, when
   * it bears one, under one token; a duplicate without a key, or with another one, gets `hit`
   * and must not start a second copy. `release` and `refresh` with that token act on both
   * keys, so neither stays behind until its TTL.
   */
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

  /**
   * Restarts the TTL of a claim, only while `token` is still its token. An operation can
   * outlive the TTL (a long components install, a terminal launch kept for retries after it
   * exits), and losing the guard would let a duplicate in. A holder whose claim was taken over
   * changes nothing.
   */
  refresh(key: string, token?: object): void {
    const e = this.entries.get(key);
    if (!e?.claim || (token !== undefined && e.token !== token)) return;
    e.at = this.now();
    // Both keys of a `claimScoped` pair bear the token: neither may expire while the other
    // lives.
    if (token !== undefined) for (const other of this.entries.values()) if (other !== e && other.claim && other.token === token) other.at = e.at;
  }

  /**
   * Frees a claim, only while `token` is still its token: a holder whose claim expired and was
   * taken over, even by the same payload, must not free its successor's. Without a `token` the
   * key is freed in any case (tests).
   */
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

  /**
   * Drops a settled outcome so the operation can run again, for a caller that got a failure
   * back. Only while the entry still holds that caller's own result object, so nobody can drop
   * a successor's.
   */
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

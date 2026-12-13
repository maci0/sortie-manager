/**
 * Sequential and concurrent retries with the same key and payload join the first promise and
 * replay its settled response body without repeating effects. A different payload hash
 * yields `mismatch` without replay or execution. Keys expire after `ttlMs`. Evict oldest
 * first at `maxEntries`.
 */
import { defined } from "../defined.ts";
import { pastMs } from "./clock.ts";
import { errFields, logLine } from "./log.ts";
import { ridField } from "./requestctx.ts";

export type DedupResult<T> = { kind: "ran"; value: T } | { kind: "mismatch" };

// A claim entry (`claim: true`) owns no result: `promise` stays absent until
// `once`/`every` stores a real one, so awaiting a claim never yields a fabricated value.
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
    // Retention and the size cap are this ledger's own invariants, guarded here like
    // `bounded()` guards its parallel: a NaN/Infinity cap never evicts (`size >= NaN`
    // never holds), so the ledger grows without bound, and a negative or fractional
    // ttl expires entries the caller never asked to expire. Zero ttl (expire at once,
    // the fuzz model's case) and a cap of one are admitted.
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 0) throw new Error("dedup ttl must be a non-negative integer");
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new Error("dedup capacity must be a positive integer");
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
  }

  private prune(t: number): void {
    // An in-flight entry joins concurrent duplicates, so it outlives the retention TTL until
    // it settles; pruning it would let a duplicate run the side effect again under the same key.
    // A `guarded` op claim whose runner settled but whose caller held it for a forget-gated
    // release (a settled failure the page retries) prunes like any settled entry.
    // `pastMs` reads a backwards clock step as "not past": the entry survives
    // until the clock passes `at + ttlMs` in forward time (see src/clock.ts).
    for (const [k, e] of this.entries) {
      if (!e.claim && !e.settled) continue;
      if (e.claim && !e.settled && e.promise) continue;
      if (pastMs(t, e.at, this.ttlMs)) this.entries.delete(k);
    }
  }

  private cap(): void {
    // Evict the oldest settled entry; in-flight entries stay until they settle, so the cap is a
    // soft bound while work runs (a claim entry's promise is already resolved but it stands
    // until release/TTL, so claims settle only via release, never via this sweep).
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
   * Seeds a settled replay entry under a client key (no run): an operation that ran
   * outside this ledger (a spawned terminal install) records its finished outcome so a
   * retry under the same key replays it instead of executing a second copy. Refuses
   * (false) when a live entry already stands under the key: the holder's operation is
   * still the authority, and seeding over it would hand a retry an outcome for a run
   * that has not finished. The caller releases its own claim twin first.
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

  /**
   * Runs `run` once per logical operation named by `opKey`, shared by a keyed replay
   * (`clientKey`, retained for the window) and unkeyed or other-keyed duplicates: the
   * first caller claims `opKey` (hash-keyed) before `run` starts, so a concurrent
   * duplicate joins that run instead of registering under its own separate key and
   * executing a second copy of the side effect. A joiner bearing its own `clientKey`
   * replays the joined outcome under it once settled, so its later retries replay
   * rather than re-run. The claim frees when the run settles (failure included);
   * `forget` on `clientKey` still frees the retained replay entry, and the claim's
   * own `settled` value is released by the caller's `forget`-gated cleanup, not here.
   */
  /** Live claim for `key` under `hash`, without claiming: the cross-transport
   * launch guard peeks the other transport's ledger before starting a duplicate
   * machine. Only a standing (unsettled, unexpired) claim counts; a settled claim
   * is spent (its path releases or prunes it), and a settled non-claim entry is a
   * replay twin, not a running operation. Prunes first, like every read here. */
  peek(key: string, hash: string): boolean {
    const t = this.now();
    this.prune(t);
    const e = this.entries.get(key);
    return e !== undefined && e.hash === hash && e.claim === true && !e.settled && !pastMs(t, e.at, this.ttlMs);
  }

  async guarded(clientKey: string | null, opKey: string, hash: string, run: () => Promise<T>): Promise<DedupResult<T>> {
    const t = this.now();
    this.prune(t);
    const opHit = this.entries.get(opKey);
    if (opHit) {
      // An in-flight op claim (the runner has not settled): join it, whatever key the
      // duplicate bears. A settled op claim is spent: a later deliberate call runs
      // again (only the runner's own clientKey replays, checked below).
      if (opHit.claim && !opHit.settled && !pastMs(t, opHit.at, this.ttlMs)) {
        if (opHit.hash !== hash || !opHit.promise) return { kind: "mismatch" };
        const value = await defined(opHit.promise);
        // The replay seed runs with nobody awaiting it: name a failure (a throwing
        // clock/prune inside `once`) instead of swallowing it — the joiner already
        // holds `value`, so only the retained replay for its later retries is lost.
        if (clientKey && clientKey !== opKey) void this.once(clientKey, hash, async () => value).catch((e: unknown) => {
          // No clock stamp arg: the failure may be the clock itself, and evaluating
          // `this.now()` here would throw inside this handler and strand the line.
          logLine("warn", "idempotency replay seed failed", { ...ridField(), clientKey, opKey, ...errFields(e) });
        });
        return { kind: "ran", value };
      }
      if (opHit.claim && opHit.settled) this.entries.delete(opKey);
      else if (opHit.hash !== hash) return { kind: "mismatch" };
      // Expired claim, same payload: take over below.
      else if (opHit.claim) this.entries.delete(opKey);
      else return { kind: "mismatch" };
    }
    if (clientKey) {
      const hit = this.entries.get(clientKey);
      if (hit) {
        if (hit.claim && !pastMs(t, hit.at, this.ttlMs)) return { kind: "mismatch" };
        if (hit.hash !== hash) return { kind: "mismatch" };
        if (hit.claim) this.entries.delete(clientKey);
        else return { kind: "ran", value: await defined(hit.promise) };
      }
    }
    this.cap();
    const token = {};
    const { promise: entryPromise, resolve: settleEntry, reject: failEntry } = Promise.withResolvers<T>();
    void entryPromise.catch(() => {});
    const opEntry: Entry<T> = { hash, at: Math.min(t, this.now()), promise: entryPromise, claim: true, token };
    this.entries.set(opKey, opEntry);
    const key = clientKey ?? opKey;
    const clientEntry: Entry<T> = clientKey ? { hash, at: opEntry.at, promise: entryPromise } : opEntry;
    if (clientKey) this.entries.set(clientKey, clientEntry);
    let promise: Promise<T>;
    try {
      promise = run();
    } catch (e) {
      promise = Promise.reject(e);
    }
    opEntry.promise = promise;
    void promise.then(settleEntry, failEntry);
    void promise.then(
      () => {
        opEntry.settled = true;
        clientEntry.settled = true;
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

  private async every(key: string, hash: string, run: () => Promise<T>, evictOnSettle: boolean): Promise<DedupResult<T>> {
    const t = this.now();
    this.prune(t);
    const hit = this.entries.get(key);
    // An in-flight hit joins even past the retention TTL (`prune` keeps it until it settles);
    // a settled hit past the TTL was pruned above, so only in-flight hits reach here expired.
    if (hit) {
      // A claim stands for an operation running outside this ledger (a spawned process):
      // joining it would replay a placeholder, so a duplicate reports a conflict instead.
      // Exception: an expired claim (past TTL, kept only because prune() spares unsettled
      // claims) must not swallow a fresh run as a replay: reporting it would hand the
      // duplicate the operation's outcome without the operation ever running.
      if (hit.claim && !pastMs(t, hit.at, this.ttlMs)) return { kind: "mismatch" };
      // Hash before deleting: an expired claim is taken over only by its own payload
      // (the claim() takeover rule). Deleting first would let a different-payload
      // duplicate kill the holder's guard and install its own entry while the
      // holder's operation still runs, admitting a second copy of the side effect.
      if (hit.hash !== hash) return { kind: "mismatch" };
      // An expired claim (only reachable past TTL, the branch above having let it
      // through) holds no promise to join: take over the key and fall through to run.
      if (hit.claim) this.entries.delete(key);
      else return { kind: "ran", value: await defined(hit.promise) };
    }
    this.cap();
    // Claim the key before running, so a duplicate arriving while `run` is still in its
    // synchronous prefix (before its first await) joins this entry instead of re-running.
    // The entry's promise is a deferred settled once `run` does: a duplicate joining during
    // that prefix (only reachable if `run` synchronously re-enters the ledger) reads this
    // promise, never a placeholder value.
    const { promise: entryPromise, resolve: settleEntry, reject: failEntry } = Promise.withResolvers<T>();
    // A run nobody joined must not surface as an unhandled rejection on this branch.
    void entryPromise.catch(() => {});
    const entry: Entry<T> = { hash, at: Math.min(t, this.now()), promise: entryPromise };
    this.entries.set(key, entry);
    let promise: Promise<T>;
    try {
      promise = run();
    } catch (e) {
      promise = Promise.reject(e);
    }
    entry.promise = promise;
    void promise.then(settleEntry, failEntry);
    // A rejected execution frees its key at once: the retry may run again. With evictOnSettle
    // success frees it too, so only duplicates overlapping the run itself join it.
    const cleanup = () => {
      entry.settled = true;
      if (this.entries.get(key) === entry) this.entries.delete(key);
    };
    if (evictOnSettle) {
      void promise.then(cleanup, cleanup);
    } else {
      void promise.then(
        () => {
          entry.settled = true;
        },
        cleanup,
      );
    }
    return { kind: "ran", value: await promise };
  }

  /**
   * Claims `key` for a caller that runs its operation outside this ledger (a spawned process):
   * `claimed` for the first caller, `hit` while a claim stands, `mismatch` when the key was
   * claimed for a different payload. The claim stands until `release` or the TTL sweep on a
   * later call, whichever comes first, so a vanished holder cannot block the key for good.
   */
  claim(key: string, hash: string): { verdict: "claimed"; token: object } | { verdict: "hit" | "mismatch" } {
    const t = this.now();
    this.prune(t);
    const hit = this.entries.get(key);
    // A settled claim whose promise exists is a finished `guarded` run, not a holder:
    // take over so a later deliberate terminal runs again. A placeholder claim (no
    // promise) still stands, and a settled non-claim entry still reads as a hit.
    if (hit && !(hit.claim && hit.settled && hit.promise)) return { verdict: hit.hash !== hash ? "mismatch" : "hit" };
    this.cap();
    const token = {};
    this.entries.set(key, { hash, at: t, claim: true, token });
    return { verdict: "claimed", token };
  }

  /**
   * Like `claim`, but one logical operation named by `opKey` (hash-keyed) is guarded for
   * every caller, keyed or not: the first caller claims both `opKey` and its own `clientKey`
   * (when it bears one) under one token, so a concurrent duplicate — unkeyed, or bearing a
   * different key — reports `hit` instead of registering under its own key and executing a
   * second copy of a side effect that runs outside this ledger (a spawned terminal launch).
   * `release`/`refresh` on either key with the returned token govern the pair, so freeing the
   * operation never strands the client's key (or the guard) behind the other's TTL.
   */
  claimScoped(clientKey: string | null, opKey: string, hash: string): { verdict: "claimed"; token: object } | { verdict: "hit" | "mismatch" } | { verdict: "replay"; value: Promise<T> } {
    const t = this.now();
    this.prune(t);
    const opHit = this.entries.get(opKey);
    if (opHit && !(opHit.claim && opHit.settled && opHit.promise)) {
      if (opHit.hash !== hash) return { verdict: "mismatch" };
      if (!pastMs(t, opHit.at, this.ttlMs)) {
        // Held by a sibling without this caller's client key: that outcome cannot
        // replay for this caller, so the duplicate is refused like any overlap. Held
        // by the same key, the client check below replays it instead of refusing.
        const scoped = clientKey ? this.entries.get(clientKey) : undefined;
        if (scoped && !scoped.claim) return scoped.hash !== hash ? { verdict: "mismatch" } : { verdict: "replay", value: defined(scoped.promise) };
        return { verdict: "hit" };
      }
      this.entries.delete(opKey);
    }
    if (clientKey && clientKey !== opKey) {
      const hit = this.entries.get(clientKey);
      // A settled replay entry under the client's own key (a finished `guarded` run by
      // either transport) replays instead of re-running: the client's lost-response
      // retry of one logical operation must not execute a second copy. A settled
      // *claim* twin carries no outcome to replay, so it falls through to take over.
      if (hit && !hit.claim) return hit.hash !== hash ? { verdict: "mismatch" } : { verdict: "replay", value: defined(hit.promise) };
      if (hit && !(hit.claim && hit.settled && hit.promise)) return { verdict: hit.hash !== hash ? "mismatch" : "hit" };
    }
    this.cap();
    const token = {};
    this.entries.set(opKey, { hash, at: t, claim: true, token });
    if (clientKey && clientKey !== opKey) this.entries.set(clientKey, { hash, at: t, claim: true, token, scopedClient: true });
    return { verdict: "claimed", token };
  }

  /**
   * Re-stamps a live claim's retention clock, only if `token` is still that claim's: a holder
   * whose operation outlives the TTL (a terminal launch kept for retries after it exits, a
   * long components install) refreshes instead of losing the guard mid-run, which would admit
   * a duplicate under the same key. A stale holder's refresh is a no-op, never a takeover.
   */
  refresh(key: string, token?: object): void {
    const e = this.entries.get(key);
    if (!e?.claim || (token !== undefined && e.token !== token)) return;
    e.at = this.now();
    // A scoped claim shares one token across its operation and client keys: re-stamping
    // either re-stamps both, so neither half expires under the holder while the other lives.
    if (token !== undefined) for (const other of this.entries.values()) if (other !== e && other.claim && other.token === token) other.at = e.at;
  }

  /**
   * Frees a claim taken with `claim`, only if it is still that claim: a holder whose claim
   * expired (TTL) and was taken over, even by the same payload, must not free its successor's
   * claim on exit, so identity is the token `claim` returned, never the hash alone. With no
   * `token` argument the key is freed unconditionally (tests).
   */
  release(key: string, token?: object): void {
    const e = this.entries.get(key);
    if (!e) return;
    if (token !== undefined && e.token !== token) return;
    this.entries.delete(key);
    // A scoped claim's twins: releasing the client key (a spawn/upgrade failure, where
    // nothing ran) frees the operation guard with it — both entries share the token, and
    // the named entry was the client twin (`scopedClient`), so the other same-token entry
    // goes too. Releasing the operation key (the launch exit path) frees only the guard:
    // the client twin stands as the spent-key window, re-stamped by `refresh` at exit.
    if (token !== undefined && e.scopedClient) for (const [k, other] of this.entries) if (other.claim && other.token === token) this.entries.delete(k);
  }

  /**
   * Frees a settled (non-claim) entry only while it is still that entry: the identity check
   * is the caller's own result object, so a stale holder can never free a successor's entry.
   * Callers that hold a settled failure they want re-runnable drop it here; a caller still
   * awaiting the entry's promise is unaffected, since its result is already in hand.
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

/** A bounded printable token, else none. */
export function validIdempotencyKey(v: string | null): string | null {
  return v !== null && /^[A-Za-z0-9._-]{1,128}$/.test(v) ? v : null;
}

/** Valid inbound idempotency key: bounded printable token, else none. */
export function idempotencyKey(headers: Headers): string | null {
  return validIdempotencyKey(headers.get("idempotency-key"));
}

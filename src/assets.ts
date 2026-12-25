/**
 * Serving the built page and its static files: content negotiation (br, zstd,
 * gzip), a strong ETag with 304 revalidation, and immutable caching for hashed
 * chunks and fonts. Precompressed variants are built once per asset.
 * `src/server.ts` owns auth and routing; this module only turns bytes into replies.
 */
import { errFields, logLine } from "./log.ts";

/** Cached assets and the document compress at level 9 (gzip 9, zstd 19 — built once, served forever). The document's bytes are fixed per server, so its variants join the same cached path: zstd 19 on the ~19 KB document costs ~5 ms once and saves ~250 B on every first navigation. */
export const IMMUTABLE_CC = "public, max-age=31536000, immutable";
/** Fonts: their names stay when an upgrade changes their bytes. After a day the browser asks again, behind the page it already paints. */
export const FONT_CC = "public, max-age=86400, stale-while-revalidate=31536000";
/** Unhashed URLs (xterm.css, noVNC modules): revalidate on every use (`max-age=0` + `must-revalidate`), answered 304 by ETag when bytes are unchanged, so changed bytes under the same URL are never served stale after an upgrade. `immutable` is only for content-hashed chunk names and the canonical font names, whose bytes are pinned by `tests/release.test.ts` to the checked-in woff2 files and never change under a name within a checkout. */
export const REVALIDATE_CC = "public, max-age=0, must-revalidate";

/** Precompressed variants of one asset, built once and served per encoding. */
type Encoded = { etag: string; byEncoding: Map<string, Uint8Array>; building: Map<string, Promise<Uint8Array | undefined>> };
/** Per-server cache (AGENTS: per-server state lives in `startServer`); two servers in one process never share a stale variant. */
export type AssetCache = Map<string, Encoded>;
/** Above this, compression pays for its CPU; below it, the handshake costs more than the bytes saved. */
const COMPRESS_MIN_BYTES = 1024;

/**
 * Content ETags force revalidation on change. The server reuses each asset’s Uint8Array, so
 * a WeakMap hashes each buffer once instead of per request (SHA-256 over up to ~1 MB,
 * measured ~1.6 ms for the largest chunk). Dropping the asset releases its tag. Equal bytes
 * in another buffer hash independently to the same tag.
 */
const etagMemo = new WeakMap<Uint8Array, string>();
function etagOf(bytes: Uint8Array): string {
  let etag = etagMemo.get(bytes);
  if (!etag) {
    etag = `"${new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 16)}"`;
    etagMemo.set(bytes, etag);
  }
  return etag;
}

/** The encodings the client accepts, best first: br, then zstd, then gzip. Measured on the built page (2026-12-12): brotli beats zstd 19 on every asset (entry 25,350 B vs 27,080 B; all assets 367,077 B vs 389,198 B), so br outranks zstd at equal q. Width and quality defaults apply. A `*` token (RFC 9110 §12.5.3: any coding not explicitly listed) offers every unlisted coding at its q, so `Accept-Encoding: *` compresses like an explicit `br, zstd, gzip` instead of serving identity; an explicit entry (including `q=0`) still wins over the wildcard for its coding. `identity` is never offered (it is the fallback caller, not a variant to build). */
function acceptedEncodings(req: Request): string[] {
  const header = req.headers.get("accept-encoding") ?? "";
  const offered: [string, number][] = [];
  let starQ: number | null = null;
  for (const part of header.split(",")) {
    const [name, ...params] = part.trim().split(";");
    const n = (name ?? "").trim().toLowerCase();
    if (n !== "zstd" && n !== "br" && n !== "gzip" && n !== "*") continue;
    let q = 1;
    for (const param of params) {
      const [k, v] = param.split("=").map((s) => s.trim());
      if (k?.toLowerCase() === "q") q = Number(v);
    }
    // RFC 9110: qvalue is 0..1. Out-of-range spellings (`q=2`) must not outrank a legitimate
    // `q=1`, so clamp finite values into range; non-numeric (NaN) stays excluded below.
    if (!Number.isFinite(q)) continue;
    const clamped = Math.min(1, Math.max(0, q));
    // First entry per coding wins: intermediaries merge repeated Accept-Encoding headers
    // with commas, so `gzip;q=0, gzip` must keep the refusal instead of resurrecting the
    // coding from the later bare entry. Same for a repeated wildcard.
    if (n === "*") { if (starQ === null) starQ = clamped; }
    else if (!offered.some(([seen]) => seen === n)) offered.push([n, clamped]);
  }
  if (starQ !== null && starQ > 0) {
    const listed = new Set(offered.map(([n]) => n));
    for (const n of ["br", "zstd", "gzip"]) if (!listed.has(n)) offered.push([n, starQ]);
  }
  const rank: Record<string, number> = { br: 3, zstd: 2, gzip: 1 };
  return offered.filter(([, q]) => q > 0).sort((a, b) => b[1] - a[1] || (rank[b[0]] ?? 0) - (rank[a[0]] ?? 0)).map(([n]) => n);
}

function compress(bytes: Uint8Array, encoding: string, level: number): Uint8Array {
  if (encoding === "gzip") return Bun.gzipSync(bytes as Uint8Array<ArrayBuffer>, { level: Math.max(0, Math.min(9, level)) as 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 });
  // Level is the floor: zstd 19 for level-9 callers (cached assets and the document, above). One recorded sizing
  // (zstd 9→19, local build): entry 23,275 → 22,619 B; GPU 237,521 → 219,346 B; xterm
  // 105,096 → 97,540 B. The input bytes are not kept in the repo, so those figures are a
  // sizing note, not a rerunnable verdict. What tests pin is that every level round-trips
  // byte-identically (tests/assets.test.ts).
  if (encoding === "zstd") return Bun.zstdCompressSync(bytes, { level: level >= 9 ? 19 : Math.min(level, 19) });
  // Brotli has no Bun sync API; CompressionStream is async, so assetResponse avoids it on the hot path.
  return bytes;
}

/** Brotli via CompressionStream: web types have no brotli, Bun does. The write is fire-and-forget on purpose: awaiting it before draining the readable deadlocks under Bun.serve backpressure. On rejection the catch logs and aborts the writer (not the readable: `Response(cs.readable)` locks it, so `cancel()` fails with ERR_INVALID_STATE and the await would hang forever) so the read fails into the caller instead of hanging. `ts` stamps the failure line (the server passes its wall clock, so a seeded run replays it byte-for-byte); omitted, `logLine` falls back to the request-bound clock or the real wall clock. */
async function brotliCompress(bytes: Uint8Array, key?: string, ts?: () => number): Promise<Uint8Array> {
  const cs = new CompressionStream("brotli" as CompressionFormat);
  const w = cs.writable.getWriter();
  void w.write(bytes as BufferSource).then(() => w.close()).catch(async (e: unknown) => {
    logLine("warn", "brotli compression failed, falling back", { ...(key === undefined ? {} : { key }), ...errFields(e) }, undefined, ts);
    try { await w.abort(e instanceof Error ? e : new Error(String(e))); } catch { /* readable already errored */ }
  });
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

/** One asset's precompressed variants, built lazily per asked encoding and then cached; brotli is async. `ts` stamps a failed build's log line (see `brotliCompress`). */
async function variant(cache: AssetCache, key: string, bytes: Uint8Array, level: number, enc: string, ts?: () => number): Promise<Uint8Array | undefined> {
  // The entry is content-keyed, not URL-keyed: `key` names the URL (for example, /fonts/<file>,
  // xterm.css), whose bytes change across upgrades while the URL does not. Entry identity
  // from the first caller's bytes would serve that caller's etag (a false 304 for a client
  // holding the old tag) and its compressed variants for different bytes under the same URL.
  // One hash per call: the content key and the entry's etag are the same digest,
  // and this path runs per asset request (220 KB chunks cost ~0.14 ms per hash).
  const etag = etagOf(bytes);
  const contentKey = `${key}\x00${etag}`;
  let entry = cache.get(contentKey);
  if (!entry) {
    // One live entry per key: superseded bytes for the same URL (a rebuild or an
    // on-disk font/noVNC upgrade under a long-lived server) drop their compressed
    // variants instead of accumulating for the process's life. Entries with a
    // build still in flight are left alone — their joiners hold the promise —
    // and only settled superseded entries are evicted here; a later ask for the
    // old bytes rebuilds rather than serving a false hit.
    for (const [k, v] of cache) {
      if (k.startsWith(`${key}\x00`) && v.building.size === 0) cache.delete(k);
    }
    entry = { etag, byEncoding: new Map([["identity", bytes]]), building: new Map() };
    cache.set(contentKey, entry);
  }
  const hit = entry.byEncoding.get(enc);
  if (hit) return hit;
  // Concurrent asks for one cold variant join the first build instead of each
  // compressing the same bytes (a burst after a restart is the hot case). The
  // claim is registered before any await, so a duplicate arriving while the
  // first build runs finds it; failed builds clear it so the next ask retries.
  const building = entry.building.get(enc);
  if (building) return building;
  const build = (async (): Promise<Uint8Array | undefined> => {
    let made: Uint8Array;
    if (enc === "br") {
      try {
        made = await brotliCompress(bytes, key, ts);
      } catch (e) {
        // No brotli here: another accepted encoding or identity still covers the client,
        // but the codec fault must name itself instead of vanishing into identity.
        logLine("warn", "asset compression failed, falling back", { key, encoding: enc, ...errFields(e) }, undefined, ts);
        return undefined;
      }
    } else {
      try {
        made = compress(bytes, enc, level);
      } catch (e) {
        // Unsupported here: identity is still correct, with the cause on record.
        logLine("warn", "asset compression failed, falling back", { key, encoding: enc, ...errFields(e) }, undefined, ts);
        return undefined;
      }
    }
    entry.byEncoding.set(enc, made);
    return made;
  })();
  entry.building.set(enc, build);
  void build.then(
    () => {
      if (entry.building.get(enc) === build) entry.building.delete(enc);
    },
    () => {
      if (entry.building.get(enc) === build) entry.building.delete(enc);
    },
  );
  return build;
}

/**
 * Whether an `If-None-Match` value matches `etag`: RFC 9110 lists entity-tags
 * (or `*`, matching any current representation) and compares them weakly, so
 * a weak spelling of the tag matches too. Our tags are 16 hex digits in quotes,
 * never a comma, so splitting the list on commas cannot split one of ours; a
 * client tag holding a comma merely never equals ours.
 */
export function ifNoneMatchHits(header: string | null, etag: string): boolean {
  if (header === null) return false;
  for (const part of header.split(",")) {
    const tag = part.trim();
    if (tag === "*" || tag === etag || tag === `W/${etag}`) return true;
  }
  return false;
}

/** Serves `bytes` with content negotiation, a strong ETag, and 304 on a match. `level` 9 is for cached assets and the document. */
export async function assetResponse(cache: AssetCache, req: Request, bytes: Uint8Array, contentType: string, cacheControl: string, level: number, key: string, ts?: () => number): Promise<Response> {
  const isFont = contentType.startsWith("font/");
  const compressible = bytes.byteLength >= COMPRESS_MIN_BYTES && !isFont;
  const headers = new Headers({ "content-type": contentType, "cache-control": cacheControl });
  if (compressible) headers.set("vary", "Accept-Encoding");
  // HEAD answers carry GET's headers (including the negotiated Content-Length) and no body.
  const head = req.method === "HEAD";
  const reply = (body: Uint8Array): Response => new Response(head ? null : (body as BodyInit), { headers });
  if (compressible) {
    // The ETag comes from the cached entry when there is one; hashing is the only cold cost.
    // A 304 (or an identity-only client) never compresses, and each encoding is built only
    // when a client actually asks for it, so first-request CPU is one variant, not three.
    // Content-keyed like variant(): a cached entry for this URL's *previous* bytes has a
    // different etag and must not answer this request's revalidation.
    const etag = etagOf(bytes);
    headers.set("etag", etag);
    if (ifNoneMatchHits(req.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers });
    for (const enc of acceptedEncodings(req)) {
      const bodyBytes = await variant(cache, key, bytes, level, enc, ts);
      if (bodyBytes) {
        headers.set("content-encoding", enc);
        // Known-length bodies frame without chunked encoding and let the browser size its read.
        headers.set("content-length", String(bodyBytes.byteLength));
        return reply(bodyBytes);
      }
    }
    headers.set("content-length", String(bytes.byteLength));
    // `new Response(bytes)` copies a view exactly once internally (measured 2.5x cheaper
    // than `Buffer.from(bytes)` + Response for the 1 MB chunk) and honours byteOffset;
    // the extra Buffer.from was a second full copy on every asset serve.
    return reply(bytes);
  }
  // Fonts and tiny bodies skip encoding but still carry a strong ETag: a revalidation
  // answers 304 instead of re-sending bytes the browser has kept.
  const etag = etagOf(bytes);
  headers.set("etag", etag);
  if (ifNoneMatchHits(req.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers });
  headers.set("content-length", String(bytes.byteLength));
  return reply(bytes);
}
// Per-request bodies rebuilt on every poll/scrape, unlike the precompressed
// cached assets, negotiate the client's best accepted encoding at a cheap
// level (zstd, then gzip, then br): polled JSON and the /metrics text page.
// Brotli here rides the async `CompressionStream` (no Bun sync brotli API),
// measured ~500x slower than the sync zstd/gzip codecs on a 117 KB body
// (170 ms vs 0.2 ms) — per poll that CPU dwarfs the few bytes brotli saves
// over zstd on these bodies, so br is the last resort here; the cached-asset
// path (built once) keeps br first below/`assetResponse`.
// The browser/scraper decodes transparently, so callers keep the identity
// body object. Bodies under the floor, non-GET methods, and compressor
// failures stay identity: a failed build never fails the request. Brotli is
// async (CompressionStream), awaited only here.
/**
 * `preferBrotli` keeps the shared rank (br first) — for the fixed login page,
 * whose bytes never change and which a signed-out client fetches once. Polled
 * bodies leave it false (see above).
 */
export async function negotiateJson(req: Request, bytes: Uint8Array, ts?: () => number, preferBrotli = false): Promise<{ body: Uint8Array; encoding: string | null }> {
  if (req.method !== "GET") return { body: bytes, encoding: null };
  if (bytes.byteLength < COMPRESS_MIN_BYTES) return { body: bytes, encoding: null };
  // Polled bodies only: demote br behind the sync codecs (see above) so a
  // poll never pays the async CompressionStream cost when zstd/gzip is offered.
  // q-value order is preserved within the demotion: an explicit br;q=1 over a
  // bare zstd still loses to zstd here, which is the point — CPU, not bytes.
  const offered = acceptedEncodings(req);
  const ordered = preferBrotli ? offered : [...offered.filter((e) => e !== "br"), ...offered.filter((e) => e === "br")];
  for (const enc of ordered) {
    try {
      if (enc === "br") {
        const made = await brotliCompress(bytes, undefined, ts);
        if (made.byteLength > 0 && made.byteLength < bytes.byteLength) return { body: made, encoding: enc };
        continue;
      }
      const made = compress(bytes, enc, 3);
      if (made.byteLength > 0 && made.byteLength < bytes.byteLength) return { body: made, encoding: enc };
    } catch (e) {
      // Unsupported here: the next accepted encoding (or identity) still covers the client.
      // A wedged codec therefore degrades every reply on this route, so name it
      // once per failure instead of letting identity read as a healthy codec.
      logLine("warn", "response compression failed, falling back", { encoding: enc, ...errFields(e) }, undefined, ts);
    }
  }
  return { body: bytes, encoding: null };
}

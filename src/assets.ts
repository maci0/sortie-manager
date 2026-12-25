/**
 * Turns bytes into replies: content negotiation (br, zstd, gzip), a strong ETag with 304
 * revalidation, and a cache rule per kind of file. Compressed variants are built once per asset.
 * Auth and routing are in `src/server.ts`.
 */
import { errFields, logLine } from "./log.ts";

/** Hashed chunks only: their name changes with their bytes, so a browser may keep them a year without asking. */
export const IMMUTABLE_CC = "public, max-age=31536000, immutable";
/** Fonts: their names stay when an upgrade changes their bytes. After a day the browser asks again, behind the page it already paints. */
export const FONT_CC = "public, max-age=86400, stale-while-revalidate=31536000";
/** Unhashed URLs (xterm.css, noVNC modules): asked again on every use and answered 304 by ETag while the bytes are the same, so an upgrade is never served stale. */
export const REVALIDATE_CC = "public, max-age=0, must-revalidate";

/** The compressed variants of one asset, and the builds still running, by encoding. */
type Encoded = { etag: string; byEncoding: Map<string, Uint8Array>; building: Map<string, Promise<Uint8Array | undefined>> };
/** One per server, so two servers in one process never share a stale variant. */
export type AssetCache = Map<string, Encoded>;
/** Below this, compression costs more than the bytes it saves. */
const COMPRESS_MIN_BYTES = 1024;

/**
 * The ETag is a hash of the content. The server keeps one Uint8Array per asset, so the WeakMap
 * hashes each once, not per request (1.5 ms for the largest chunk, 840 KB). Equal bytes in
 * another buffer get the same tag.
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

/** The encodings the client accepts, best first: by q, and at equal q br, then zstd, then gzip, as brotli is smaller than zstd 19 on the built page (2026-12-25: entry 22,872 B against 24,575 B, all chunks 404,112 B against 433,169 B). `*` (RFC 9110 §12.5.3) offers every coding the header does not list, at its q; a listed one, `q=0` included, wins over it. `identity` is never returned: it is what the caller sends when nothing else fits. */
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
    // A qvalue is 0..1 (RFC 9110). Clamped, so `q=2` does not outrank `q=1`.
    if (!Number.isFinite(q)) continue;
    const clamped = Math.min(1, Math.max(0, q));
    // The first entry of a coding wins. Proxies join repeated headers with commas, so in
    // `gzip;q=0, gzip` the refusal must stand.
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
  // Level 9 means the most each codec gives, for bytes compressed once and kept: 19 for zstd (all
  // chunks 433,169 B against 453,062 B at zstd 9, 2026-12-25).
  if (encoding === "zstd") return Bun.zstdCompressSync(bytes, { level: level >= 9 ? 19 : Math.min(level, 19) });
  // Brotli has no synchronous API in Bun: see `brotliCompress`.
  return bytes;
}

/** Brotli through CompressionStream, where only Bun knows it (the web types do not). The write is not awaited: awaiting it before draining the readable deadlocks under Bun.serve backpressure. When it fails, the writer is aborted so that the read fails too; cancelling the readable would hang, because `Response(cs.readable)` locks it (ERR_INVALID_STATE). `ts` is the clock of the log line; without it `logLine` takes the request's or the real one. */
async function brotliCompress(bytes: Uint8Array, key?: string, ts?: () => number): Promise<Uint8Array> {
  const cs = new CompressionStream("brotli" as CompressionFormat);
  const w = cs.writable.getWriter();
  void w.write(bytes as BufferSource).then(() => w.close()).catch(async (e: unknown) => {
    logLine("warn", "brotli compression failed, falling back", { ...(key === undefined ? {} : { key }), ...errFields(e) }, undefined, ts);
    try { await w.abort(e instanceof Error ? e : new Error(String(e))); } catch { /* readable already errored */ }
  });
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

/** One compressed variant of an asset, built when first asked for and then kept. Undefined when the codec fails. `ts` as in `brotliCompress`. */
async function variant(cache: AssetCache, key: string, bytes: Uint8Array, level: number, enc: string, ts?: () => number): Promise<Uint8Array | undefined> {
  // Keyed by URL and content: an upgrade changes the bytes behind /fonts/<file> or xterm.css and
  // not the URL. By URL alone the entry would answer with the etag (a false 304) and the variants
  // of the old bytes.
  const etag = etagOf(bytes);
  const contentKey = `${key}\x00${etag}`;
  let entry = cache.get(contentKey);
  if (!entry) {
    // New bytes for a URL drop the variants of the old ones, which would otherwise pile up in a
    // server that outlives an upgrade. An entry with a build in flight stays: its joiners hold
    // the promise. A later ask for the old bytes builds them again.
    for (const [k, v] of cache) {
      if (k.startsWith(`${key}\x00`) && v.building.size === 0) cache.delete(k);
    }
    entry = { etag, byEncoding: new Map([["identity", bytes]]), building: new Map() };
    cache.set(contentKey, entry);
  }
  const hit = entry.byEncoding.get(enc);
  if (hit) return hit;
  // Asks that arrive while a variant is being built join that build (a burst after a restart). It
  // is registered before any await, so they find it, and removed when it ends, so a failed one is
  // tried again.
  const building = entry.building.get(enc);
  if (building) return building;
  const build = (async (): Promise<Uint8Array | undefined> => {
    let made: Uint8Array;
    if (enc === "br") {
      try {
        made = await brotliCompress(bytes, key, ts);
      } catch (e) {
        // Another accepted encoding or identity serves the client; the line names the fault.
        logLine("warn", "asset compression failed, falling back", { key, encoding: enc, ...errFields(e) }, undefined, ts);
        return undefined;
      }
    } else {
      try {
        made = compress(bytes, enc, level);
      } catch (e) {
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
 * Whether an `If-None-Match` value matches `etag`. RFC 9110 allows a list of
 * tags or `*` and compares weakly, so `W/` before the tag matches too. Our tags
 * are 16 hex digits in quotes: a comma inside a client's tag can split that
 * tag, never one of ours.
 */
export function ifNoneMatchHits(header: string | null, etag: string): boolean {
  if (header === null) return false;
  for (const part of header.split(",")) {
    const tag = part.trim();
    if (tag === "*" || tag === etag || tag === `W/${etag}`) return true;
  }
  return false;
}

/** Serves `bytes` with content negotiation, a strong ETag, and 304 on a match. `level` 9 for bytes that stay the same while the server runs. */
export async function assetResponse(cache: AssetCache, req: Request, bytes: Uint8Array, contentType: string, cacheControl: string, level: number, key: string, ts?: () => number): Promise<Response> {
  const isFont = contentType.startsWith("font/");
  const compressible = bytes.byteLength >= COMPRESS_MIN_BYTES && !isFont;
  const headers = new Headers({ "content-type": contentType, "cache-control": cacheControl });
  if (compressible) headers.set("vary", "Accept-Encoding");
  // HEAD gets GET's headers, the negotiated Content-Length included, and no body.
  const head = req.method === "HEAD";
  const reply = (body: Uint8Array): Response => new Response(head ? null : (body as BodyInit), { headers });
  if (compressible) {
    // A 304 or an identity-only client compresses nothing, and an encoding is built only when a
    // client asks for it, so a first request pays for one variant, not three.
    const etag = etagOf(bytes);
    headers.set("etag", etag);
    if (ifNoneMatchHits(req.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers });
    for (const enc of acceptedEncodings(req)) {
      const bodyBytes = await variant(cache, key, bytes, level, enc, ts);
      if (bodyBytes) {
        headers.set("content-encoding", enc);
        // With a length the reply needs no chunked encoding.
        headers.set("content-length", String(bodyBytes.byteLength));
        return reply(bodyBytes);
      }
    }
    headers.set("content-length", String(bytes.byteLength));
    // The view goes in as it is: `new Response` copies it once and respects its byteOffset.
    return reply(bytes);
  }
  // Fonts and tiny bodies are not compressed, but a revalidation still answers 304.
  const etag = etagOf(bytes);
  headers.set("etag", etag);
  if (ifNoneMatchHits(req.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers });
  headers.set("content-length", String(bytes.byteLength));
  return reply(bytes);
}
/**
 * Compresses a body made for one request (polled JSON, the /metrics text) at a cheap level, or
 * returns it as it is: under the floor, for a method other than GET, or when a codec fails, which
 * never fails the request. Brotli comes last here whatever its q: it has only the async
 * `CompressionStream`, which takes 3 to 17 ms for bodies of about 100 KB where zstd takes under 1
 * ms (Bun 1.5.0, 2026-12-25), on every poll, to send 10 to 45 % fewer bytes. `preferBrotli` keeps
 * the usual order, for the login page, which a signed-out client fetches once.
 */
export async function negotiateJson(req: Request, bytes: Uint8Array, ts?: () => number, preferBrotli = false): Promise<{ body: Uint8Array; encoding: string | null }> {
  if (req.method !== "GET") return { body: bytes, encoding: null };
  if (bytes.byteLength < COMPRESS_MIN_BYTES) return { body: bytes, encoding: null };
  // Within the two groups the client's q order stands.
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
      // The next accepted encoding, or identity, still serves the client. A codec that always
      // fails makes every reply on this route larger: the line is the only sign.
      logLine("warn", "response compression failed, falling back", { encoding: enc, ...errFields(e) }, undefined, ts);
    }
  }
  return { body: bytes, encoding: null };
}

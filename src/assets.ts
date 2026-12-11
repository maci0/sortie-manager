/**
 * Serving the built page and its static files: content negotiation (zstd, br,
 * gzip), a strong ETag with 304 revalidation, and immutable caching for hashed
 * chunks and fonts. Precompressed variants are built once per asset.
 * `src/server.ts` owns auth and routing; this module only turns bytes into replies.
 */
import { createHash } from "node:crypto";

/** Cached assets compress at level 9; the document at 6. */
export const IMMUTABLE_CC = "public, max-age=31536000, immutable";
export const NOVNC_CC = "public, max-age=31536000, immutable";

/** Precompressed variants of one asset, built once and served per encoding. */
export type Encoded = { etag: string; byEncoding: Map<string, Uint8Array> };
/** Per-server cache (AGENTS: per-server state lives in `startServer`); two servers in one process never share a stale variant. */
export type AssetCache = Map<string, Encoded>;
/** Above this, compression pays for its CPU; below it, the handshake costs more than the bytes saved. */
const COMPRESS_MIN_BYTES = 1024;

/** Content hash for the ETag, so a changed file revalidates instead of serving stale bytes. */
function etagOf(bytes: Uint8Array): string {
  return `"${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}"`;
}

/** The encodings the client accepts, best first: zstd, then br, then gzip. Width and quality defaults apply. */
function acceptedEncodings(req: Request): string[] {
  const header = req.headers.get("accept-encoding") ?? "";
  const offered: [string, number][] = [];
  for (const part of header.split(",")) {
    const [name, ...params] = part.trim().split(";");
    const n = (name ?? "").trim().toLowerCase();
    if (n !== "zstd" && n !== "br" && n !== "gzip") continue;
    let q = 1;
    for (const param of params) {
      const [k, v] = param.split("=").map((s) => s.trim());
      if (k?.toLowerCase() === "q") q = Number(v);
    }
    if (Number.isFinite(q) && q > 0) offered.push([n, q]);
  }
  const rank: Record<string, number> = { zstd: 3, br: 2, gzip: 1 };
  return offered.sort((a, b) => b[1] - a[1] || (rank[b[0]] ?? 0) - (rank[a[0]] ?? 0)).map(([n]) => n);
}

function compress(bytes: Uint8Array, encoding: string, level: number): Uint8Array {
  if (encoding === "gzip") return Bun.gzipSync(Buffer.from(bytes), { level: Math.max(0, Math.min(9, level)) as 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 });
  if (encoding === "zstd") return Bun.zstdCompressSync(Buffer.from(bytes), { level: Math.min(level, 19) });
  // Brotli has no Bun sync API; CompressionStream is async, so assetResponse avoids it on the hot path.
  return bytes;
}

/** One asset's precompressed variants; brotli is compressed once on first ask (its API is async) and then cached. */
async function encoded(cache: AssetCache, key: string, bytes: Uint8Array, level: number): Promise<Encoded> {
  const hit = cache.get(key);
  if (hit) return hit;
  const byEncoding = new Map<string, Uint8Array>([["identity", bytes]]);
  for (const enc of ["gzip", "zstd"]) {
    try {
      byEncoding.set(enc, compress(bytes, enc, level));
    } catch {
      // Unsupported here: identity is still correct.
    }
  }
  try {
    const cs = new CompressionStream("brotli" as CompressionFormat); // @types/web has no brotli, Bun does
    const w = cs.writable.getWriter();
    void w.write(bytes as BufferSource);
    void w.close();
    byEncoding.set("br", new Uint8Array(await new Response(cs.readable).arrayBuffer()));
  } catch {
    // No brotli here: gzip and zstd still cover the clients that accept them.
  }
  const entry: Encoded = { etag: etagOf(bytes), byEncoding };
  cache.set(key, entry);
  return entry;
}

/** Serves `bytes` with content negotiation, a strong ETag, and 304 on a match. `level` 9 is for cached assets, 6 for the document. */
export async function assetResponse(cache: AssetCache, req: Request, bytes: Uint8Array, contentType: string, cacheControl: string, level: number, key: string): Promise<Response> {
  const isFont = contentType.startsWith("font/");
  const compressible = bytes.byteLength >= COMPRESS_MIN_BYTES && !isFont;
  // Fonts and tiny bodies skip encoding but still carry a strong ETag: a revalidation
  // answers 304 instead of re-sending immutable bytes the browser has not kept.
  const entry = compressible ? await encoded(cache, key, bytes, level) : { etag: etagOf(bytes), byEncoding: new Map([["identity", bytes]]) };
  const headers = new Headers({ "content-type": contentType, "cache-control": cacheControl });
  if (compressible) headers.set("vary", "Accept-Encoding");
  headers.set("etag", entry.etag);
  if (req.headers.get("if-none-match") === entry.etag) return new Response(null, { status: 304, headers });
  if (compressible) {
    for (const enc of acceptedEncodings(req)) {
      const bodyBytes = entry.byEncoding.get(enc);
      if (bodyBytes) {
        headers.set("content-encoding", enc);
        return new Response(Buffer.from(bodyBytes), { headers });
      }
    }
    return new Response(Buffer.from(entry.byEncoding.get("identity")!), { headers });
  }
  return new Response(Buffer.from(bytes), { headers });
}

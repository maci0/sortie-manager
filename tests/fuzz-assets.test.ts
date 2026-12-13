/**
 * Seeded structure-aware fuzzing for the HTTP negotiation boundary
 * (`src/assets.ts`): `Accept-Encoding` (q-values, ranks, junk) decides both
 * asset variants and per-request JSON bodies, and `If-None-Match` decides
 * 304-vs-200. A wrong winner serves bytes a client cannot decode (or a
 * stale-forever 304); a non-terminating or throwing parse stalls the request
 * path. Inventories before this file: `tests/assets.test.ts` pinned fixed
 * cases (q=0, ties, clamping, one weak/list revalidation) but no generated
 * header soup. The invariants under fuzz, against an independent model of
 * the documented rules (parse offered encodings, `*` offers unlisted codings,
 * clamp finite q into 0..1, drop q<=0/NaN, rank br>zstd>gzip, then serve the best whose compressed
 * form actually round-trips to the input bytes):
 *  - served encoding is the model's winner whenever a compressed variant
 *    exists, else identity with no `content-encoding`;
 *  - decompressing the served body under the served encoding yields the
 *    exact input bytes (pair assertion across the codec boundary);
 *  - 304 only when the `If-None-Match` list weakly names the response ETag
 *    (or `*`); a false 304 here serves stale bytes forever.
 * Set FUZZ_SEED / FUZZ_ITERS to replay or extend. Failures print the header.
 */
import { expect, test } from "bun:test";
import { assetResponse, ifNoneMatchHits, negotiateJson, type AssetCache } from "../src/assets.ts";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(200);

const ENC = new TextEncoder();
const BODY = ENC.encode("sortie-manager negotiation payload ".repeat(120)); // > COMPRESS_MIN_BYTES
const SMALL = ENC.encode("tiny");

const NAMES = ["br", "zstd", "gzip", "identity", "compress", "GZIP", "Br", "BR", "zstd ", " gzip", "", "deflate", "br;q=9"] as const;
const QVALS = ["0", "0.0", "0.1", "0.5", "0.9", "1", "1.0", "2", "-1", "", "abc", "NaN", "Infinity", "-Infinity", "1e2", "0x1", " 0.5", ".5", "5.", "0.99999999999999999", "9999999999999999999999"] as const;
const JUNK = ["", " ", ",", ",,", ";", "=", "q", "q=", "q= ", ";;;", " , ", "*", "gzip,,br", "br;;;q=0.2", "\t", "gzip;q=0.5;q=0", "gzip;foo=bar", "gzip;Q=0.3"] as const;

function fuzzAcceptEncoding(rand: () => number): string {
  const n = Math.floor(rand() * 4);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) {
    const roll = rand();
    if (roll < 0.15) {
      parts.push(pick(rand, JUNK));
    } else if (roll < 0.45) {
      parts.push(`${pick(rand, NAMES)};q=${pick(rand, QVALS)}`);
    } else if (roll < 0.6) {
      parts.push(`${pick(rand, NAMES)}; q = ${pick(rand, QVALS)}`);
    } else {
      parts.push(pick(rand, NAMES));
    }
  }
  const sep = pick(rand, [", ", ",", " ,", " , "] as const);
  let header = parts.join(sep);
  if (rand() < 0.2) header += pick(rand, JUNK);
  if (rand() < 0.1) header = "";
  return header;
}

function fuzzIfNoneMatch(rand: () => number, etag: string): string {
  const roll = rand();
  if (roll < 0.2) return etag;
  if (roll < 0.3) return `W/${etag}`;
  if (roll < 0.4) return "*";
  if (roll < 0.55) return pick(rand, [`"0000000000000000", ${etag}`, `${etag}, "1111111111111111"`, `"0000000000000000", W/${etag}`] as const);
  if (roll < 0.7) return `"${"0".repeat(Math.floor(rand() * 20))}"`;
  if (roll < 0.8) return pick(rand, ["", " ", ",", ",,", "W/", `w/${etag}`, etag.slice(1, -1), `${etag} `, ` ${etag}`, `${etag},`, `W/${etag} , *`] as const);
  return pick(rand, NAMES) + (rand() < 0.5 ? `, ${etag}` : "");
}

/** Independent model of `acceptedEncodings`: best-first offered list under the documented clamp/drop rules, with `*` offering every unlisted coding at its q (explicit entries, incl. `q=0`, win over the wildcard). */
function modelOffered(header: string): string[] {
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
    if (!Number.isFinite(q)) continue;
    const clamped = Math.min(1, Math.max(0, q));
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

function modelHit(header: string | null, etag: string): boolean {
  if (header === null) return false;
  return header.split(",").some((part) => {
    const tag = part.trim();
    return tag === "*" || tag === etag || tag === `W/${etag}`;
  });
}

async function decompressesTo(body: Uint8Array, encoding: string | null, want: Uint8Array): Promise<boolean> {
  if (encoding === null) return body.length === want.length && body.every((b, i) => b === want[i]);
  if (encoding === "gzip") {
    try { return new TextDecoder().decode(Bun.gunzipSync(Buffer.from(body))).length === new TextDecoder().decode(want).length && Bun.gunzipSync(Buffer.from(body)).length === want.length; } catch { return false; }
  }
  if (encoding === "zstd") {
    try { const out = Bun.zstdDecompressSync(Buffer.from(body)) as Uint8Array; return out.length === want.length && out.every((b, i) => b === want[i]); } catch { return false; }
  }
  if (encoding === "br") {
    try {
      const buf = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
      const out = new Uint8Array(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("brotli" as CompressionFormat))).arrayBuffer());
      return out.length === want.length && out.every((b, i) => b === want[i]);
    } catch { return false; }
  }
  return false;
}

test("fuzz: assetResponse serves the model-ranked encoding, round-trips bytes, and 304s only on a weak list hit", async () => {
  const rand = rng(SEED ^ 0xacce);
  const cache: AssetCache = new Map();
  let served = 0;
  let hits = 0;
  for (let i = 0; i < ITERS; i++) {
    const header = fuzzAcceptEncoding(rand);
    const small = rand() < 0.15;
    const body = small ? SMALL : BODY;
    const ct = rand() < 0.2 ? "font/woff2" : "text/javascript; charset=utf-8";
    const compressible = body.byteLength >= 1024 && !ct.startsWith("font/");
    const where = `iter ${i} seed ${SEED} ae=${JSON.stringify(header)} ct=${ct} small=${small}`;
    const t0 = Date.now();
    const res = await assetResponse(cache, new Request("http://x/", { headers: { "accept-encoding": header } }), body, ct, "public, max-age=0, must-revalidate", 9, `fuzz-assets-${i % 7}`);
    expect(Date.now() - t0, `${where} elapsed`).toBeLessThan(5_000);
    expect(res.status, `${where} status`).toBe(200);
    const etag = res.headers.get("etag") ?? "";
    expect(etag, `${where} etag shape`).toMatch(/^"[0-9a-f]{16}"$/);
    const encoding = res.headers.get("content-encoding");
    const offered = compressible ? modelOffered(header) : [];
    // The served encoding must be the model's winner whenever the model offers
    // one (every offered codec exists in Bun here); identity otherwise.
    if (offered.length > 0) {
      expect(encoding, `${where} winner offered=${JSON.stringify(offered)}`).toBe(offered[0] ?? null);
      served++;
    } else {
      expect(encoding, `${where} identity`).toBeNull();
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(res.headers.get("content-length"), `${where} length`).toBe(String(bytes.byteLength));
    expect(await decompressesTo(bytes, encoding, body), `${where} round-trip under ${encoding}`).toBe(true);

    // Revalidation pair: the same bytes under a generated If-None-Match list.
    const inm = fuzzIfNoneMatch(rand, etag);
    const hitModel = modelHit(inm, etag);
    expect(ifNoneMatchHits(inm, etag), `${where} ifNoneMatchHits inm=${JSON.stringify(inm)}`).toBe(hitModel);
    const reval = await assetResponse(cache, new Request("http://x/", { headers: { "accept-encoding": header, "if-none-match": inm } }), body, ct, "public, max-age=0, must-revalidate", 9, `fuzz-assets-${i % 7}`);
    if (hitModel) {
      hits++;
      expect(reval.status, `${where} 304 on hit`).toBe(304);
      expect((await reval.arrayBuffer()).byteLength, `${where} 304 empty`).toBe(0);
    } else {
      expect(reval.status, `${where} 200 on miss`).toBe(200);
      expect(reval.headers.get("etag"), `${where} same-bytes etag`).toBe(etag);
      const rebytes = new Uint8Array(await reval.arrayBuffer());
      expect(await decompressesTo(rebytes, reval.headers.get("content-encoding"), body), `${where} reval round-trip`).toBe(true);
    }
  }
  // Guard against a generator collapse that only ever serves identity / never hits.
  expect(served, "compressed serves exercised").toBeGreaterThan(ITERS / 4);
  expect(hits, "304 hits exercised").toBeGreaterThan(0);
});

/** Per-request JSON winner model: the asset ranking with br demoted behind the sync codecs (`negotiateJson` in `src/assets.ts`). */
function modelJsonOffered(header: string): string[] {
  const offered = modelOffered(header);
  return [...offered.filter((e) => e !== "br"), ...offered.filter((e) => e === "br")];
}

test("fuzz: negotiateJson agrees with the asset winner and never inflates identity", async () => {
  const rand = rng(SEED ^ 0xb10c);
  for (let i = 0; i < ITERS; i++) {
    const header = fuzzAcceptEncoding(rand);
    const method = rand() < 0.2 ? "POST" : "GET";
    const body = rand() < 0.2 ? SMALL : BODY;
    const where = `iter ${i} seed ${SEED} ae=${JSON.stringify(header)} method=${method}`;
    const out = await negotiateJson(new Request("http://x/api/sessions", { method, headers: { "accept-encoding": header } }), body);
    if (method !== "GET" || body.byteLength < 1024) {
      expect(out.encoding, `${where} gated identity`).toBeNull();
      expect(out.body, `${where} gated bytes`).toBe(body);
      continue;
    }
    const offered = modelJsonOffered(header);
    if (out.encoding === null) {
      // Identity is honest only when nothing was offered, or every offered
      // encoding failed to shrink this body below the input (the documented rule).
      expect(out.body, `${where} identity bytes`).toBe(body);
      expect(offered.length === 0 || out.body.byteLength === body.byteLength, `${where} identity justification offered=${JSON.stringify(offered)}`).toBe(true);
    } else {
      expect(offered[0], `${where} winner`).toBe(out.encoding);
      expect(out.body.byteLength, `${where} shrunk`).toBeLessThan(body.byteLength);
      expect(await decompressesTo(out.body, out.encoding, body), `${where} round-trip`).toBe(true);
    }
  }
});

test("fuzz: ifNoneMatchHits never throws and matches only the documented weak list", () => {
  const rand = rng(SEED ^ 0x304);
  const etag = `"${"a".repeat(16)}"`;
  for (let i = 0; i < ITERS; i++) {
    const inm: string | null = rand() < 0.2 ? null : fuzzIfNoneMatch(rand, etag);
    const where = `iter ${i} seed ${SEED} inm=${JSON.stringify(inm)}`;
    expect(ifNoneMatchHits(inm, etag), where).toBe(modelHit(inm, etag));
  }
});

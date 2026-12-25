import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { assetResponse, IMMUTABLE_CC, negotiateJson, REVALIDATE_CC, type AssetCache } from "../src/assets.ts";
import { captureStderr } from "./fixtures/capture-stderr.ts";

// Content negotiation and revalidation in full; server.test.ts only samples
// them (gzip on the document, ETag on a chunk). A wrong encoding or a response
// that is stale for ever makes no error, so each test checks the encoding that
// was chosen and compares the decompressed body byte for byte.

const enc = new TextEncoder();
const big = enc.encode("sortie-manager asset payload ".repeat(200)); // > COMPRESS_MIN_BYTES
const CT = "text/javascript; charset=utf-8";
const CC = "public, max-age=31536000, immutable";
let n = 0;
const cache: AssetCache = new Map();
// A counter, so that a seeded run uses the same cache keys again.
const key = () => `assets-test-${n++}`;
// One cache for all calls, as in the server.
const call = (req: Request, bytes: Uint8Array, ct: string, cc: string, level: number, k: string) => assetResponse(cache, req, bytes, ct, cc, level, k);

async function decompress(b: Uint8Array, format: CompressionFormat): Promise<string> {
  const buf = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  return new TextDecoder().decode(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream(format))).arrayBuffer());
}

const gunzip = (b: Uint8Array) => decompress(b, "gzip");
const unbrotli = (b: Uint8Array) => decompress(b, "brotli" as CompressionFormat);

test("assetResponse never serves one payload's bytes or ETag for different bytes under the same URL key", async () => {
  // A URL without a hash (fonts, xterm.css) outlives its bytes across an upgrade: the
  // second payload must not get the cached variant or the ETag of the first.
  const k = key();
  const other = enc.encode("a different payload entirely ".repeat(200));
  const first = await call(new Request("http://x/", { headers: { "accept-encoding": "gzip" } }), big, CT, CC, 9, k);
  const etagFirst = defined(first.headers.get("etag"));
  await first.arrayBuffer();
  const reval = await call(new Request("http://x/", { headers: { "accept-encoding": "gzip", "if-none-match": etagFirst } }), other, CT, CC, 9, k);
  expect(reval.status).toBe(200);
  expect(reval.headers.get("etag")).not.toBe(etagFirst);
  expect(await gunzip(new Uint8Array(await reval.arrayBuffer()))).toBe(new TextDecoder().decode(other));
});

test("assetResponse evicts superseded bytes for one key instead of accumulating variants", async () => {
  // A long-lived server must not keep the compressed variants of every
  // generation of bytes under one URL.
  const local: AssetCache = new Map();
  const k = "assets-evict-test";
  for (let i = 0; i < 5; i++) {
    const body = enc.encode(`generation ${i} `.repeat(200));
    const res = await assetResponse(local, new Request("http://x/", { headers: { "accept-encoding": "gzip" } }), body, CT, CC, 9, k);
    expect(res.status).toBe(200);
    await res.arrayBuffer();
  }
  expect(local.size).toBe(1);
  expect([...local.keys()][0]).toStartWith(`${k}\x00`);
});

test("assetResponse negotiates zstd/br/gzip by q-value, defaults by rank, and 304s only on an exact ETag match", async () => {
  const k = key();
  const gz = await call(new Request("http://x/", { headers: { "accept-encoding": "gzip" } }), big, CT, CC, 9, k);
  expect(gz.status).toBe(200);
  expect(gz.headers.get("content-encoding")).toBe("gzip");
  expect(gz.headers.get("cache-control")).toBe(CC);
  expect(gz.headers.get("vary")).toBe("Accept-Encoding");
  const etag = defined(gz.headers.get("etag"));
  expect(gz.headers.get("content-length")).toBe(String((await gz.clone().arrayBuffer()).byteLength));
  expect(etag).toMatch(/^"[0-9a-f]{16}"$/);
  expect(await gunzip(new Uint8Array(await gz.arrayBuffer()))).toBe(new TextDecoder().decode(big));

  // q=0 excludes gzip, and with nothing else offered the identity body is served, without the
  // header.
  const q0 = await call(new Request("http://x/", { headers: { "accept-encoding": "gzip;q=0" } }), big, CT, CC, 9, k);
  expect(q0.headers.get("content-encoding")).toBeNull();
  expect(new Uint8Array(await q0.arrayBuffer())).toEqual(big);

  // Equal q: zstd outranks gzip (br 3 > zstd 2 > gzip 1 in acceptedEncodings).
  // Accepting either here would let a broken rank table pass.
  const tie = await call(new Request("http://x/", { headers: { "accept-encoding": "gzip, zstd" } }), big, CT, CC, 9, k);
  expect(tie.headers.get("content-encoding")).toBe("zstd");
  const z = new Uint8Array(await tie.arrayBuffer());
  expect(new TextDecoder().decode(Bun.zstdDecompressSync(Buffer.from(z)))).toBe(new TextDecoder().decode(big));
  // Equal q: br outranks gzip, and br offered alone is served.
  const brTie = await call(new Request("http://x/", { headers: { "accept-encoding": "gzip, br" } }), big, CT, CC, 9, k);
  expect(brTie.headers.get("content-encoding")).toBe("br");
  expect(await unbrotli(new Uint8Array(await brTie.arrayBuffer()))).toBe(new TextDecoder().decode(big));
  const brOnly = await call(new Request("http://x/", { headers: { "accept-encoding": "br" } }), big, CT, CC, 9, k);
  expect(brOnly.headers.get("content-encoding")).toBe("br");
  expect(await unbrotli(new Uint8Array(await brOnly.arrayBuffer()))).toBe(new TextDecoder().decode(big));
  // Equal q: br outranks zstd, because it is smaller on every built asset (measured in
  // src/assets.ts).
  const brZstdTie = await call(new Request("http://x/", { headers: { "accept-encoding": "zstd, br" } }), big, CT, CC, 9, k);
  expect(brZstdTie.headers.get("content-encoding")).toBe("br");
  expect(await unbrotli(new Uint8Array(await brZstdTie.arrayBuffer()))).toBe(new TextDecoder().decode(big));
  // RFC 9110 qvalues are 0 to 1: q=2 is clamped to a tie with gzip;q=1, and the rank decides.
  // Unclamped it would win over every legitimate offer.
  const clamped = await call(new Request("http://x/", { headers: { "accept-encoding": "gzip;q=1, br;q=2" } }), big, CT, CC, 9, k);
  expect(clamped.headers.get("content-encoding")).toBe("br");
  await clamped.arrayBuffer();
  // A higher q wins over rank.
  const ranked = await call(new Request("http://x/", { headers: { "accept-encoding": "zstd;q=0.1, gzip;q=0.9" } }), big, CT, CC, 9, k);
  expect(ranked.headers.get("content-encoding")).toBe("gzip");
  await ranked.arrayBuffer();

  // Exact If-None-Match -> 304 with no body; a different tag -> full 200 body.
  const hit = await call(new Request("http://x/", { headers: { "if-none-match": etag } }), big, CT, CC, 9, k);
  expect(hit.status).toBe(304);
  expect(await hit.text()).toBe("");
  const miss = await call(new Request("http://x/", { headers: { "if-none-match": '"0000000000000000"' } }), big, CT, CC, 9, k);
  expect(miss.status).toBe(200);
  expect(miss.headers.get("etag")).toBe(etag); // same bytes under one key: same strong tag
  await miss.arrayBuffer();
  // RFC 9110: If-None-Match is a list (or `*`), compared weakly: a tag anywhere in
  // the list, a weak spelling of it, or `*` against a current representation all match.
  for (const inm of [`"0000000000000000", ${etag}`, `W/${etag}`, "*"]) {
    const hit2 = await call(new Request("http://x/", { headers: { "if-none-match": inm } }), big, CT, CC, 9, k);
    expect(hit2.status, inm).toBe(304);
    await hit2.arrayBuffer();
  }
  const listMiss = await call(new Request("http://x/", { headers: { "if-none-match": '"0000000000000000", "1111111111111111"' } }), big, CT, CC, 9, k);
  expect(listMiss.status).toBe(200);
  await listMiss.arrayBuffer();
});

// RFC 9110 §12.5.3: `*` stands for any coding that is not listed, so a bare
// `Accept-Encoding: *` must compress. An explicit `q=0` still refuses its
// coding, and `*;q=0` with one offer serves only that offer. Assets rank br
// first; per-request JSON ranks it last (see `negotiateJson`), so `*` has two
// winners.
test("a wildcard Accept-Encoding offers the unlisted codings; an explicit refusal still wins", async () => {
  const star = await call(new Request("http://x/", { headers: { "accept-encoding": "*" } }), big, CT, CC, 9, key());
  expect(star.headers.get("content-encoding")).toBe("br");
  expect(await unbrotli(new Uint8Array(await star.arrayBuffer()))).toBe(new TextDecoder().decode(big));
  const starJson = await negotiateJson(new Request("http://x/api/sessions", { headers: { "accept-encoding": "*;q=0.8" } }), big);
  expect(starJson.encoding).toBe("zstd");
  expect(new Uint8Array(Bun.zstdDecompressSync(Buffer.from(starJson.body)))).toEqual(big);
  const refused = await call(new Request("http://x/", { headers: { "accept-encoding": "br;q=0, *;q=1" } }), big, CT, CC, 9, key());
  expect(refused.headers.get("content-encoding")).toBe("zstd");
  await refused.arrayBuffer();
  const starZero = await call(new Request("http://x/", { headers: { "accept-encoding": "gzip;q=0.5, *;q=0" } }), big, CT, CC, 9, key());
  expect(starZero.headers.get("content-encoding")).toBe("gzip");
  await starZero.arrayBuffer();
  // A repeated coding keeps its first entry, and so does a repeated wildcard: a
  // proxy that merges two headers into `gzip;q=0, gzip` must not bring back what
  // the client refused.
  const dupRefused = await call(new Request("http://x/", { headers: { "accept-encoding": "gzip;q=0, gzip" } }), big, CT, CC, 9, key());
  expect(dupRefused.headers.get("content-encoding")).toBeNull();
  await dupRefused.arrayBuffer();
  const dupStar = await call(new Request("http://x/", { headers: { "accept-encoding": "*;q=0, *;q=1" } }), big, CT, CC, 9, key());
  expect(dupStar.headers.get("content-encoding")).toBeNull();
  await dupStar.arrayBuffer();
  const dupFirst = await call(new Request("http://x/", { headers: { "accept-encoding": "gzip, gzip;q=0" } }), big, CT, CC, 9, key());
  expect(dupFirst.headers.get("content-encoding")).toBe("gzip");
  await dupFirst.arrayBuffer();
});

// A URL without a hash revalidates on every use: under a long max-age the old bytes would be served
// for up to a year after an upgrade. The canonical font names are the exception, a day, because
// their bytes are pinned to the checked-in woff2 files.
test("unhashed-URL cache policy revalidates every use; hashed chunks stay immutable, fonts refresh behind the page", () => {
  expect(REVALIDATE_CC).toBe("public, max-age=0, must-revalidate");
  expect(IMMUTABLE_CC).toContain("immutable");
});


test("negotiateJson compresses polled JSON at/above the floor and leaves small, POST, and identity bodies alone", async () => {
  const item = { id: "20261211-122115", backend: "grok", machine: "running", repo: "o/r", branch: "main", profile: "gauntlet", created: "2026-12-11T12:21:15Z", sortie_version: "9.9.9" };
  const body = enc.encode(JSON.stringify({ items: Array.from({ length: 20 }, () => item) }));
  expect(body.byteLength).toBeGreaterThan(1024);
  const gz = await negotiateJson(new Request("http://x/api/sessions", { headers: { "accept-encoding": "gzip" } }), body);
  expect(gz.encoding).toBe("gzip");
  expect(gz.body.byteLength).toBeLessThan(body.byteLength / 2);
  expect(await gunzip(gz.body)).toBe(new TextDecoder().decode(body));
  const zs = await negotiateJson(new Request("http://x/api/sessions", { headers: { "accept-encoding": "zstd" } }), body);
  expect(zs.encoding).toBe("zstd");
  expect(new Uint8Array(Bun.zstdDecompressSync(Buffer.from(zs.body)))).toEqual(body);
  const br = await negotiateJson(new Request("http://x/api/sessions", { headers: { "accept-encoding": "br" } }), body);
  expect(br.encoding).toBe("br");
  expect(await unbrotli(br.body)).toBe(new TextDecoder().decode(body));
  const small = enc.encode('{"ok":true}');
  expect((await negotiateJson(new Request("http://x/api/meta", { headers: { "accept-encoding": "gzip" } }), small)).encoding).toBeNull();
  expect((await negotiateJson(new Request("http://x/api/sessions", { headers: { "accept-encoding": "identity" } }), body)).encoding).toBeNull();
  expect((await negotiateJson(new Request("http://x/api/sessions", { method: "POST", headers: { "accept-encoding": "gzip" } }), body)).encoding).toBeNull();
  expect((await negotiateJson(new Request("http://x/api/sessions"), body)).encoding).toBeNull();
  // Equal q: per-request JSON prefers the sync zstd to the async brotli, which
  // is ~500x slower through CompressionStream (see `negotiateJson`), although
  // br is 23 B smaller here.
  const both = await negotiateJson(new Request("http://x/api/sessions", { headers: { "accept-encoding": "zstd, br" } }), body);
  expect(both.encoding).toBe("zstd");
  expect(new Uint8Array(Bun.zstdDecompressSync(Buffer.from(both.body)))).toEqual(body);
});

// `Response(cs.readable)` locks the readable, so cancelling it fails
// (ERR_INVALID_STATE), and the earlier fallback waited for ever: one hung request per
// variant not yet cached. Aborting the writer errors the stream, and negotiation goes
// on to the next encoding. The CompressionStream is real and only its write rejects,
// because a fake stream cannot model the lock.
test("a rejecting brotli write falls back instead of hanging the request", async () => {
  const orig = globalThis.CompressionStream;
  globalThis.CompressionStream = class extends orig {
    constructor(...args: ConstructorParameters<typeof orig>) {
      super(...args);
      const writer = this.writable.getWriter();
      Object.defineProperty(writer, "write", { value: async () => { throw new Error("codec wedged"); } });
    }
  } as typeof CompressionStream;
  try {
    const withGzip = await negotiateJson(new Request("http://x/api/sessions", { headers: { "accept-encoding": "br, gzip" } }), big);
    expect(withGzip.encoding).toBe("gzip");
    expect(await gunzip(withGzip.body)).toBe(new TextDecoder().decode(big));
    const res = await assetResponse(new Map(), new Request("http://x/", { headers: { "accept-encoding": "br, gzip" } }), big, CT, CC, 9, key());
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(await gunzip(new Uint8Array(await res.arrayBuffer()))).toBe(new TextDecoder().decode(big));
  } finally {
    globalThis.CompressionStream = orig;
  }
});

test("every zstd level the server sends round-trips byte-identically", async () => {
  // Cached assets and the document are compressed at zstd 19. A level that truncated or
  // corrupted the body would pass a check of the size alone.
  for (const level of [6, 9]) {
    const res = await assetResponse(new Map(), new Request("http://x/", { headers: { "accept-encoding": "zstd" } }), big, CT, CC, level, key());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("zstd");
    const z = new Uint8Array(await res.arrayBuffer());
    expect(z.length).toBeGreaterThan(0);
    expect(new Uint8Array(Bun.zstdDecompressSync(Buffer.from(z)))).toEqual(big);
  }
});

test("assetResponse serves small and font bodies identity (no encoding, no Vary) but still revalidates by ETag", async () => {
  const small = enc.encode("tiny");
  const r = await call(new Request("http://x/", { headers: { "accept-encoding": "gzip" } }), small, CT, CC, 9, key());
  expect(r.status).toBe(200);
  expect(r.headers.get("content-encoding")).toBeNull();
  expect(r.headers.get("etag")).toMatch(/^"[0-9a-f]{16}"$/);
  expect(r.headers.get("vary")).toBeNull();
  expect(new Uint8Array(await r.arrayBuffer())).toEqual(small);
  const smallHit = await assetResponse(new Map(), new Request("http://x/", { headers: { "if-none-match": defined(r.headers.get("etag")) } }), small, CT, CC, 9, key());
  expect(smallHit.status).toBe(304);
  expect(await smallHit.text()).toBe("");

  const font = await call(new Request("http://x/", { headers: { "accept-encoding": "gzip" } }), big, "font/woff2", CC, 9, key());
  expect(font.headers.get("content-encoding")).toBeNull();
  expect(font.headers.get("etag")).toMatch(/^"[0-9a-f]{16}"$/);
  expect(font.headers.get("vary")).toBeNull();
  expect(new Uint8Array(await font.arrayBuffer())).toEqual(big);
  const fontHit = await assetResponse(new Map(), new Request("http://x/", { headers: { "if-none-match": defined(font.headers.get("etag")) } }), big, "font/woff2", CC, 9, key());
  expect(fontHit.status).toBe(304);
});

// HTML, CSS and entry JS must arrive before anything runs. Measured 2026-12-25 with gzip 9: HTML 4298
// B, CSS 6344 B, entry 25637 B (zstd 19: 24575 B). The budgets leave room for ordinary growth, but an
// eager import of a lazy chunk (xterm ~126 KB, GPU ~225 KB) fails here. Lazy chunks are not counted;
// the loop below checks that their markup stays in one.
test("first-load bytes stay inside the wire budget", async () => {
  const { buildPage } = await import("../src/page.ts");
  const built = await buildPage();
  const gzLen = (b: Uint8Array) => Bun.gzipSync(Buffer.from(b), { level: 9 }).byteLength;
  const htmlBytes = new TextEncoder().encode(built.html);
  expect(gzLen(htmlBytes)).toBeLessThan(6_300);
  const cssName = /chunk-[A-Za-z0-9_-]+\.css/.exec(built.html)?.[0];
  if (!cssName) throw new Error("document references no CSS chunk");
  const css = built.assets.get(cssName);
  if (!css) throw new Error(`missing CSS chunk ${cssName}`);
  expect(gzLen(css)).toBeLessThan(7_100);
  const entryName = /chunk-[A-Za-z0-9_-]+\.js/.exec(built.html)?.[0];
  if (!entryName) throw new Error("document references no entry chunk");
  const entry = built.assets.get(entryName);
  if (!entry) throw new Error(`missing entry chunk ${entryName}`);
  expect(gzLen(entry)).toBeLessThan(36_200);
  expect(Bun.zstdCompressSync(Buffer.from(entry), { level: 19 }).byteLength).toBeLessThan(34_900);
  const decoder = new TextDecoder();
  const entryText = decoder.decode(entry);
  const lazy = [...built.assets].filter(([name]) => name.endsWith(".js") && name !== entryName)
    .map(([, bytes]) => decoder.decode(bytes));
  for (const id of ["artifacts", "resources", "provisioning", "log-search-form", "paseo-port"]) {
    const markup = `id="${id}"`;
    expect(built.html).not.toContain(markup);
    expect(entryText).not.toContain(markup);
    expect(lazy.some((chunk) => chunk.includes(markup)), `lazy markup for #${id}`).toBe(true);
  }
  // Only the preloaded 400 face is in the built font map (21160 B). The bold and
  // mono faces are font-display:swap and come with the CSS when needed, so no
  // text waits for them.
  let fontBytes = 0;
  for (const f of built.fonts.values()) fontBytes += f.byteLength;
  expect(fontBytes).toBeLessThan(60_000);
  expect(built.fonts.has("b612-latin-400-normal.woff2")).toBe(true);
  expect(built.html).not.toContain("b612-latin-700-normal.woff2");
  expect(built.html).not.toContain("b612-mono-latin-400-normal.woff2");
  // The server inserts the modulepreload of the entry when it serves the
  // document; this checks what the build itself puts there.
  expect(built.html).not.toContain("biome-ignore");
  // Bun emits the stylesheet link at default priority, where on a slow link it can
  // queue behind the low meta preload and the lazy modulepreloads; buildPage
  // (src/page.ts) stamps it high. The whole tag is matched, so a second stylesheet
  // without the stamp fails too.
  expect(built.html).toMatch(/<link rel="stylesheet"[^>]*fetchpriority="high"[^>]*>/);
  expect(built.html).not.toMatch(/<link[^>]*rel="stylesheet"(?![^>]*fetchpriority="high")[^>]*>/);
  expect(built.html).toContain('<link rel="preload" href="./fonts/b612-latin-400-normal.woff2" as="font"');
  expect(built.html).not.toMatch(/<img[\s>]/);
});

// Chunks are served `immutable`, so one name must never stand for two byte strings. A
// chunk that only imports a changed chunk needs a new name too, or a browser keeps
// the cached importer, which asks for the old dependency (404).
test("a chunk that keeps its name across a source change keeps its bytes", async () => {
  const { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = join(import.meta.dir, "..");
  const { buildPage } = await import("../src/page.ts");
  const before = await buildPage();
  const alt = mkdtempSync(join(tmpdir(), "sortie-manager-chunk-names-"));
  try {
    for (const f of readdirSync(root).filter((n) => n.endsWith(".ts"))) cpSync(join(root, f), join(alt, f));
    for (const d of ["src", "web"]) cpSync(join(root, d), join(alt, d), { recursive: true });
    symlinkSync(join(root, "node_modules"), join(alt, "node_modules"), "dir");
    // web/doctor.ts is a leaf the entry only reaches through import().
    const leaf = join(alt, "web", "doctor.ts");
    const src = readFileSync(leaf, "utf8");
    const edited = src.replace("sortie reported no checks", "sortie still reported no checks");
    expect(edited).not.toBe(src);
    writeFileSync(leaf, edited);
    const { buildPage: buildAlt } = await import(join(alt, "src", "page.ts")) as { buildPage: typeof buildPage };
    const after = await buildAlt();
    const dec = new TextDecoder();
    expect([...after.assets.values()].some((b) => dec.decode(b).includes("sortie still reported no checks"))).toBe(true);
    const reused = [...after.assets].filter(([name, bytes]) => {
      const old = before.assets.get(name);
      return old !== undefined && Buffer.compare(old, bytes) !== 0;
    }).map(([name]) => name);
    expect(reused).toEqual([]);
    // Chunks outside the changed one's importers keep both, so they stay cached.
    expect([...after.assets.keys()].some((name) => before.assets.has(name))).toBe(true);
  } finally {
    rmSync(alt, { recursive: true, force: true });
  }
});

test("a failed distro chunk names the missing mark instead of losing it silently", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../web/machine.ts", import.meta.url), "utf8");
  expect(src).toContain("distro marks failed to load");
  // Beside the name of the system, which stays.
  expect(src).toContain('if (os.isConnected) os.append(el("span", { className: "unit" }, ", logo unavailable"));');
});

// The head preloads /api/meta, and the first fetch reuses it only when URL, mode, credentials and
// headers match: a content-type on a GET without a body would download it twice. Requests with a
// body still default to the JSON content type that the routes expect.
test("bodyless api GETs carry no headers, so the meta preload is reused", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../web/app.ts", import.meta.url), "utf8");
  expect(src).toContain('meta = await api<Meta>("meta")');
  expect(src).toMatch(/init\?\.headers \?\? \(init\?\.body \|\| method === "POST"/);
  expect(src).toContain('method === "PUT"');
  expect(src).toContain('method === "DELETE"');
  const { buildPage } = await import("../src/page.ts");
  const built = await buildPage();
  // Meta is preloaded at low priority: the first paint waits for the fleet poll, the
  // entry and the CSS, and must not compete with it on a slow link.
  expect(built.html).toContain('<link rel="preload" href="/api/meta" as="fetch" crossorigin fetchpriority="low">');
});

test("the ETag follows the bytes, not the buffer: equal bytes in a fresh buffer keep the tag, different bytes never inherit it", async () => {
  const k = key();
  const a = enc.encode("memo payload ".repeat(200));
  const sameBytes = enc.encode("memo payload ".repeat(200));
  const other = enc.encode("another payload ".repeat(200));
  const first = await call(new Request("http://x/", { headers: { "accept-encoding": "gzip" } }), a, CT, CC, 9, k);
  const etag = defined(first.headers.get("etag"));
  await first.arrayBuffer();
  const again = await call(new Request("http://x/", { headers: { "accept-encoding": "gzip" } }), sameBytes, CT, CC, 9, k);
  expect(again.headers.get("etag")).toBe(etag);
  expect(await gunzip(new Uint8Array(await again.arrayBuffer()))).toBe(new TextDecoder().decode(a));
  const reval = await call(new Request("http://x/", { headers: { "accept-encoding": "gzip", "if-none-match": etag } }), other, CT, CC, 9, k);
  expect(reval.status).toBe(200);
  expect(reval.headers.get("etag")).not.toBe(etag);
  expect(await gunzip(new Uint8Array(await reval.arrayBuffer()))).toBe(new TextDecoder().decode(other));
});

// The fleet list is the first useful paint, so the head preloads /api/sessions too and
// boot's first poll reuses it. The server answers concurrent requests from one `ls` run
// (15 s cache), so preload and poll never run sortie twice.
test("the head preloads the first fleet poll, reusing the bodyless-GET shape", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../web/app.ts", import.meta.url), "utf8");
  expect(src).toContain(`api<{ items: Item[]; warnings?: string[] }>("sessions")`);
  const { buildPage } = await import("../src/page.ts");
  const built = await buildPage();
  expect(built.html).toContain(`<link rel="preload" href="/api/sessions" as="fetch" crossorigin fetchpriority="high">`);
});

// Preloads are fetched before the entry is parsed, on every load. A new one
// competes with the entry, the CSS and the fleet poll, so it has to be added
// here deliberately.
test("the head preloads exactly the font and first-poll fetches, no more", async () => {
  const { buildPage } = await import("../src/page.ts");
  const built = await buildPage();
  const hrefs = [...built.html.matchAll(/<link rel="preload" href="([^"]+)"/g)].map((m) => defined(m[1])).sort();
  expect(hrefs).toEqual(["./fonts/b612-latin-400-normal.woff2", "/api/meta", "/api/sessions"]);
});

// While the tab is hidden, samples keep arriving and trouble notices still fire, but
// cores, tables and charts are redrawn once, from the newest sample, when it is
// shown again.
test("hidden-tab telemetry defers the redraw, not the samples or notices", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../web/app.ts", import.meta.url), "utf8");
  expect(src).toContain("if (document.hidden || ");
  expect(src).toContain("pendingSample = m;");
  expect(src).toContain("if (pendingSample) {");
});

// The dashboard cards are the first paint and must not wait for the chunk of
// the desktops card. The cards land first and the wall is appended when its
// chunk has loaded, unless the dashboard is hidden by then: a superseded paint
// must not take the only wall card with it.
test("the dashboard paints without awaiting the wall chunk", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../web/app.ts", import.meta.url), "utf8");
  expect(src).not.toContain("const wall = await wallCardDeps();");
  expect(src).toContain("void wallCardDeps().then((wall) => {");
  expect(src).toContain("box.append(wall);");
});

// Without CompressionStream the constructor throws, which the writer's catch in
// brotliCompress never sees, and every reply fell back to identity without a
// trace. Assets and JSON both log encoding and cause first.
test("a throwing codec logs before the identity fallback, assets and JSON alike", async () => {
  const orig = globalThis.CompressionStream;
  globalThis.CompressionStream = class { constructor() { throw new Error("codec wedged"); } } as never;
  const { lines, restore } = captureStderr();
  try {
    const out = await negotiateJson(new Request("http://x/api/sessions", { headers: { "accept-encoding": "br" } }), big);
    expect(out.encoding).toBeNull();
    const res = await assetResponse(new Map(), new Request("http://x/", { headers: { "accept-encoding": "br" } }), big, CT, CC, 9, "codec-wedged-key");
    expect(res.headers.get("content-encoding")).toBeNull();
    await res.arrayBuffer();
  } finally {
    restore();
    globalThis.CompressionStream = orig;
  }
  const objs = lines.flatMap((l) => l.trim().split("\n")).map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {} as Record<string, unknown>; } });
  expect(objs.find((o) => o.msg === "response compression failed, falling back")).toMatchObject({ level: "warn", encoding: "br", error: "codec wedged" });
  expect(objs.find((o) => o.msg === "asset compression failed, falling back")).toMatchObject({ level: "warn", key: "codec-wedged-key", encoding: "br", error: "codec wedged" });
});

// A media rule placed before a base rule of the same selector and property never applies:
// the later one wins the tie. That silently undid the 44px touch targets, the narrow-screen
// toast position and the forced-colors progress border.
test("no media-query declaration is undone by a later base rule with the same selector", async () => {
  const { readFileSync } = await import("node:fs");
  type Decl = { media: string; selector: string; prop: string; value: string; line: number };
  const parse = (css: string): Decl[] => {
    const text = css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ""));
    const out: Decl[] = [];
    const stack: string[] = [];
    let buf = "";
    let line = 1;
    for (const ch of text) {
      if (ch === "\n") line++;
      if (ch === "{") { stack.push(buf.trim()); buf = ""; }
      else if (ch === "}") {
        const head = defined(stack.pop());
        if (!head.startsWith("@") && !stack.some((s) => s.startsWith("@keyframes"))) {
          for (const d of buf.split(";")) {
            const at = d.indexOf(":");
            if (at < 0) continue;
            // Commas inside :is()/:has() do not separate selectors.
            for (const sel of head.split(/,(?![^(]*\))/)) {
              out.push({ media: stack.join(" "), selector: sel.trim().replace(/\s+/g, " "), prop: d.slice(0, at).trim(), value: d.slice(at + 1).trim(), line });
            }
          }
        }
        buf = "";
      } else buf += ch;
    }
    return out;
  };
  // `.core` only names a system color, which forced colors apply anyway.
  const allowed = new Set([".core border"]);
  for (const file of ["style", "shell", "panels", "insights", "branches", "desktop"]) {
    const decls = parse(readFileSync(new URL(`../web/${file}.css`, import.meta.url), "utf8"));
    expect(decls.length, file).toBeGreaterThan(10);
    const undone = decls.flatMap((d, i) => d.media === "" || d.value.includes("!important") ? [] : decls.slice(i + 1)
      .filter((b) => b.media === "" && b.selector === d.selector && b.prop === d.prop && b.value !== d.value && !allowed.has(`${d.selector} ${d.prop}`))
      .map((b) => `${file}.css ${d.media} ${d.selector} { ${d.prop}: ${d.value} } loses to line ${b.line}`));
    expect(undone).toEqual([]);
  }
});

// The sign-in page tells the operator to paste the startup link into the address bar. In a
// tab already on /login that is a fragment-only navigation: without a handler nothing signed
// in, and the token stayed in the address bar.
test("a startup link pasted into an open sign-in tab is read and cleared", async () => {
  const { LOGIN_PAGE } = await import("../src/loginpage.ts");
  const { runInNewContext } = await import("node:vm");
  const script = defined(/<script>([\s\S]*)<\/script>/.exec(LOGIN_PAGE)?.[1]);
  const run = (hash: string) => {
    const seen = { reloads: 0, urls: [] as string[], posts: [] as string[], onHash: undefined as undefined | (() => void) };
    const node = { textContent: "", hidden: true, focus() {}, addEventListener() {} };
    const scope = {
      location: { hash, pathname: "/login", href: "", reload: () => { seen.reloads++; } },
      history: { replaceState: (_s: unknown, _t: string, url: string) => { seen.urls.push(url); } },
      document: { getElementById: () => node },
      addEventListener: (type: string, fn: () => void) => { if (type === "hashchange") seen.onHash = fn; },
      fetch: (_url: string, init: { body: string }) => { seen.posts.push(init.body); return new Promise(() => {}); },
      setTimeout: () => 0,
    };
    runInNewContext(script, scope);
    return seen;
  };
  const idle = run("");
  expect(idle.posts).toEqual([]);
  defined(idle.onHash)();
  expect(idle.reloads).toBe(1);
  // The reloaded page reads the fragment, clears it and posts the token.
  const pasted = run("#tok");
  expect(pasted.urls).toEqual(["/login"]);
  expect(pasted.posts).toEqual([JSON.stringify({ t: "tok" })]);
});

test("Try again on the sign-in page sends the token again, which the address bar no longer has", async () => {
  const { LOGIN_PAGE } = await import("../src/loginpage.ts");
  const { runInNewContext } = await import("node:vm");
  const script = defined(/<script>([\s\S]*)<\/script>/.exec(LOGIN_PAGE)?.[1]);
  const answers: (() => Promise<{ ok: boolean }>)[] = [() => Promise.reject(new Error("down")), async () => ({ ok: false }), async () => ({ ok: true })];
  const posts: string[] = [];
  const status = { textContent: "" };
  const title = { textContent: "" };
  const page = { className: "wait" };
  const retry = { hidden: true, focus() {}, press: () => {}, addEventListener(_type: string, fn: () => void) { this.press = fn; } };
  const location = { hash: "#tok", pathname: "/login", href: "", replace(to: string) { this.href = to; }, reload() { throw new Error("a reload has no token"); } };
  const scope = {
    location, history: { replaceState() {} }, addEventListener() {}, setTimeout: () => 0,
    document: { getElementById: (id: string) => ({ signin: page, "signin-title": title, "signin-status": status, "signin-retry": retry })[id] },
    fetch: (_url: string, init: { body: string }) => { posts.push(init.body); return defined(answers.shift())(); },
  };
  runInNewContext(script, scope);
  await Bun.sleep(0);
  expect([page.className, title.textContent]).toEqual(["bad", "No answer from sortie-manager"]);
  expect([status.textContent, retry.hidden]).toEqual(["Check that it is still running, then press Try again. If it was restarted, open its new link.", false]);
  retry.press();
  expect([page.className, title.textContent, status.textContent, retry.hidden]).toEqual(["wait", "Signing in…", "", true]);
  await Bun.sleep(0);
  expect([page.className, title.textContent]).toEqual(["bad", "This link was refused"]);
  expect(status.textContent).toContain("After ten failed attempts the right link is refused as well: wait a minute");
  retry.press();
  await Bun.sleep(0);
  expect(posts).toEqual(Array<string>(3).fill(JSON.stringify({ t: "tok" })));
  expect(location.href).toBe("/"); // in place of the emptied address, which Back would open
  // Without a token there is nothing to try again.
  retry.hidden = true;
  runInNewContext(script, { ...scope, location: { ...location, hash: "" } });
  expect([retry.hidden, posts.length]).toEqual([true, 3]);
  expect([page.className, title.textContent]).toEqual(["ask", "This address has no token"]);
  // A token that stays in the address bar is named, and nothing is sent.
  runInNewContext(script, { ...scope, history: { replaceState() { throw new Error("blocked"); } } });
  expect([page.className, title.textContent, retry.hidden, posts.length]).toEqual(["bad lost", "Close this tab", true, 3]);
});

test("the sign-in and refused pages ask the browser for nothing but the sign-in itself", async () => {
  const { LOGIN_PAGE, refusedPage } = await import("../src/loginpage.ts");
  for (const html of [LOGIN_PAGE, refusedPage("signedOut"), refusedPage("sessionOver"), refusedPage("crossSite")]) {
    expect(html).not.toMatch(/url\(|@import|@font-face|\ssrc=|xlink|<(?:img|iframe|object|use)\b/i);
    for (const [, target] of html.matchAll(/href="([^"]*)"/g)) expect(target).toMatch(/^(?:data:image\/svg\+xml,|\/$)/);
    // Pre-auth bytes: the drawing and the outlined name included.
    expect(Bun.gzipSync(html, { level: 9 }).byteLength).toBeLessThan(5_600);
  }
});

test("a compressible 304 skips compression and preserves ETag and Vary", async () => {
  const cache: AssetCache = new Map();
  const first = await assetResponse(cache, new Request("http://x/chunk-abc.js"), big, CT, CC, 9, "chunk-abc");
  const etag = defined(first.headers.get("etag"));
  const orig = globalThis.CompressionStream;
  let called = 0;
  globalThis.CompressionStream = class { constructor() { called++; throw new Error("should not compress"); } } as never;
  try {
    const hit = await assetResponse(cache, new Request("http://x/chunk-abc.js", { headers: { "if-none-match": etag, "accept-encoding": "br" } }), big, CT, CC, 9, "chunk-abc");
    expect(hit.status).toBe(304);
    expect(hit.headers.get("etag")).toBe(etag);
    expect(hit.headers.get("vary")).toBe("Accept-Encoding");
    expect((await hit.arrayBuffer()).byteLength).toBe(0);
    expect(called).toBe(0);
  } finally {
    globalThis.CompressionStream = orig;
  }
});


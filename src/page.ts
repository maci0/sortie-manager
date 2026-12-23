import { codepoint } from "../codepoint.ts";
import { defined } from "../defined.ts";
/**
 * Building the browser page (`buildPage`): Bun bundling of `web/`, content-hash chunk renaming,
 * font pinning. Extracted from `src/server.ts` beside `src/assets.ts` (serving those bytes):
 * the entry file owns auth, routing and wiring, not the bundler. No imports from `server.ts`.
 */
import { basename, join } from "node:path";
import { IS_EMBEDDED, loadEmbeddedAssets } from "./embedded.ts";

/**
 * The built document and its chunks by file name. Built once at startup so the first request pays nothing.
 *
 * Bun's chunk hash is not a content hash: the same source built from a different
 * directory gets different chunk names (verified by building from two paths and
 * diffing: contents equal modulo the embedded names). Rename every chunk to
 * `chunk-<hash[:8]>.<ext>`, hashed over the canonical content (every chunk reference,
 * file name or bare hash in the preload table, replaced by one placeholder) and the
 * hashes of the chunks it references, transitively. Names depend only on source content,
 * and a name never outlives its bytes: chunks are served `immutable`, so an importer of
 * a renamed chunk must be renamed too. Two chunks that would share a name fail the build.
 *
 * Font outputs are the exception: their canonical name is the pinned file under
 * `/fonts/`, and the HTML preloads (renamed to `chunk-<hash>.woff2` like every
 * chunk) are rewritten to it. Serving `chunk-…woff2` would 404 — fontFile serves
 * only canonical names — so the preloads would waste a round trip each and fonts
 * would still waterfall behind the CSS.
 */
export type BuiltPage = { html: string; assets: Map<string, Uint8Array>; fonts: Map<string, Uint8Array> };

/** Builds `web/index.html` and its chunks for serving (minified, code-split, vendored fonts stripped from the CSS). Returns the page HTML plus the asset and font maps `assetResponse` serves. */
export async function buildPage(): Promise<BuiltPage> {
  if (IS_EMBEDDED) {
    const embedded = await loadEmbeddedAssets();
    if (!embedded) throw new Error("page build failed: embedded assets missing");
    return { html: embedded.html, assets: embedded.assets, fonts: embedded.fonts };
  }
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "..", "web", "index.html")],
    target: "browser",
    minify: true,
    splitting: true,
    // Pin sourcemaps off: Bun defaults differ by entry kind/version, and an
    // emitted map would embed absolute source paths and ship them as chunks.
    sourcemap: "none",
  });
  if (!result.success) throw new Error(`page build failed: ${result.logs.map((l) => l.message).join("; ")}`);
  // Keyed by decoded byte length of the pinned @fontsource woff2 files (web/fonts/*.woff2,
  // byte-identical to node_modules copies). A size miss after a fontsource bump must fail
  // the build, not silently ship inline base64: the handler below throws on a miss.
  const fontFiles: Record<number, string> = { 21160: "b612-latin-400-normal.woff2", 13244: "b612-latin-700-normal.woff2", 19048: "b612-mono-latin-400-normal.woff2" };
  const fontBase = (name: string): string | null => {
    // Hoisted out of the loop below: Object.values/regex per output instead of once per build.
    for (const file of fontFileList) {
      if (name === file || name.startsWith(`${file.slice(0, -6)}-`)) return file;
    }
    return null;
  };
  const fontFileList = Object.values(fontFiles);
  const raw = new Map<string, string>();
  const fonts = new Map<string, Uint8Array>();
  for (const out of result.outputs) {
    const name = basename(out.path);
    if (name.endsWith(".woff2")) {
      // Font preloads are emitted as hashed assets; serve them byte-exact under the canonical
      // /fonts/<file> name instead of renaming them to chunk-* (no route serves those) or
      // decoding binary as text (lossy: invalid sequences become U+FFFD).
      const file = fontBase(name);
      if (!file) throw new Error(`page build: unexpected font asset ${name}; update fontFiles in buildPage`);
      fonts.set(file, new Uint8Array(await out.arrayBuffer()));
      continue;
    }
    // Fatal UTF-8, explicit like every other own-file boundary (`src/nomad.ts`,
    // `src/sbom.ts`): `out.text()` silently rewrites invalid bytes as U+FFFD, so a
    // binary build output that is not a woff2 (a future image asset import) would
    // ship corrupt under a 200 instead of failing this build loud, the way an
    // unpinned font size already does below.
    let text = new TextDecoder("utf-8", { fatal: true }).decode(await out.arrayBuffer());
    if (name.endsWith(".css")) {
      // Bun inlines small font url()s as base64; serve the woff2 files instead so the CSS stays cacheable text and fonts cache separately.
      // @fontsource also ships a woff fallback per face (142 KB inlined base64 no woff2-capable
      // browser ever reads): drop it, leaving one woff2-only @font-face per family/weight.
      text = text.replace(/url\(data:font\/woff2;base64,([A-Za-z0-9+/=]+)\)/g, (_m, b64: string) => {
        const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
        const size = Math.ceil((b64.length * 3) / 4) - padding;
        const file = fontFiles[size];
        if (!file) throw new Error(`page build: inlined woff2 of ${size} bytes has no web/fonts file; update fontFiles in buildPage`);
        return `url(/fonts/${file})`;
      });
      text = text.replace(/,url\(data:font\/woff;base64,[A-Za-z0-9+/=]+\)format\("?woff"?\)/g, "");
      const seenFaces = new Set<string>();
      text = text.replace(/@font-face\{[^}]+\}/g, (face) => {
        const key = face.replace(/src:[^;]+;/, "");
        if (seenFaces.has(key)) return "";
        seenFaces.add(key);
        return face;
      });
    }
    raw.set(name, text);
  }
  if (!raw.has("index.html")) throw new Error("page build produced no index.html");
  const REF = "__REF__";
  const hash8 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex").slice(0, 8);
  const bareHash = (name: string) => name.match(/-([a-z0-9]+)\./)?.[1];
  // Longest names first, as in `rewrite` below: a shorter chunk name that is
  // a substring of a longer one must not be replaced inside it first, or the
  // canonical form (hence the content-hash name) depends on Bun output order.
  // Length ties break by codepoint: JS sort is stable, so a length-only key
  // leaves the order to Bun's output sequence, which no spec pins.
  const byLength = [...raw.keys()].sort((a, b) => b.length - a.length || codepoint(a, b));
  const refTarget = new Map<string, string>(byLength.map((name) => [name, name]));
  for (const name of [...raw.keys()].sort(codepoint)) {
    const h = bareHash(name);
    if (h && !refTarget.has(`"${h}"`)) refTarget.set(`"${h}"`, name);
  }
  const refRe = new RegExp([...refTarget.keys()].map((ref) => RegExp.escape(ref)).join("|"), "g");
  const chunks = [...raw.keys()].filter((name) => name !== "index.html");
  const refs = new Map<string, string[]>();
  let hashes = new Map<string, string>();
  for (const name of chunks) {
    const targets: string[] = [];
    const canonical = defined(raw.get(name)).replace(refRe, (ref) => {
      targets.push(defined(refTarget.get(ref)));
      return ref.startsWith('"') ? `"${REF}"` : REF;
    });
    refs.set(name, targets);
    hashes.set(name, hash8(canonical));
  }
  // Chunks import each other in cycles (every lazy chunk imports the entry), so no
  // leaf-first order exists. Each round folds the references' hashes in, one hop further
  // per round; one round per chunk covers the longest path.
  for (let round = 0; round < chunks.length; round++) {
    const prev = hashes;
    hashes = new Map(chunks.map((name) => [name, hash8([prev.get(name), ...defined(refs.get(name)).map((to) => prev.get(to) ?? to)].join(" "))]));
  }
  const fontFilesByBase = new Map(Object.values(fontFiles).map((f) => [f, f] as const));
  const names = new Map<string, string>([["index.html", "index.html"]]);
  for (const name of chunks) names.set(name, `chunk-${defined(hashes.get(name))}.${name.split(".").pop()}`);
  if (new Set(names.values()).size !== names.size) throw new Error("page build produced colliding chunk names");
  // Font outputs rename to `chunk-<hash>.woff2` like every chunk, but the handler serves
  // fonts only by canonical pinned name (fontFile) and the CSS requests `/fonts/<file>`.
  // Map each renamed font chunk to its canonical file (base = name minus Bun's hash
  // segment, the part fontBaseOf's capture keeps) so the HTML rewrite points preloads
  // at the CSS URLs:
  // one fetch reused, instead of a 404 per preload plus the CSS waterfall it existed to
  // short-circuit. A pinned font with no output fails the build, like a size miss above.
  const fontCanonical = new Map<string, string>();
  for (const [name, renamed] of names) {
    const base = name.replace(/-[A-Za-z0-9_]+\.woff2$/, ".woff2");
    const file = fontFilesByBase.get(base) ?? fontFilesByBase.get(name);
    if (file) fontCanonical.set(renamed, file);
  }
  // Font outputs never enter `raw`/`names` (served byte-exact from `fonts` above),
  // so seed their original hashed names here: the html rewrite below then matches
  // the Bun-emitted preload hrefs, and the pinned-font check below sees every font.
  const canonicalFonts = new Set(fontCanonical.values());
  for (const out of result.outputs) {
    const name = basename(out.path);
    if (!name.endsWith(".woff2")) continue;
    const file = fontBase(name);
    if (file && !canonicalFonts.has(file)) {
      fontCanonical.set(name, file);
      canonicalFonts.add(file);
    }
  }
  // Fonts without a preload emit no chunk output (the CSS requests them by
  // canonical /fonts/ URL at paint): only preloaded faces are pinned here.
  const rewrite = (text: string): string => {
    let t = text;
    // Longest names first, so a shorter name can never be a prefix the split eats first.
    // Length ties break by codepoint, as in `canonical` above: never Bun output order.
    for (const name of byLength) t = t.split(name).join(defined(names.get(name)));
    for (const name of [...raw.keys()].sort(codepoint)) {
      const from = bareHash(name);
      const to = names.get(name) === name ? undefined : bareHash(defined(names.get(name)));
      if (from && to && from !== to) t = t.split(`"${from}"`).join(`"${to}"`);
    }
    return t;
  };
  const assets = new Map<string, Uint8Array>();
  for (const name of raw.keys()) {
    if (name === "index.html") continue;
    // Fonts are served from the pinned files by fontFile, never as chunk bytes (their
    // raw text() is a lossy UTF-8 decode of binary, not the font bytes).
    if (fontCanonical.has(defined(names.get(name)))) continue;
    assets.set(defined(names.get(name)), new TextEncoder().encode(rewrite(defined(raw.get(name)))));
  }
  // Point each hashed font preload at its canonical /fonts/<file> URL: replace the
  // renamed chunk-<hash>.woff2 with fonts/<file>, so pageHtml makes it absolute.
  let html = rewrite(defined(raw.get("index.html"))).replace(/<!-- biome-ignore [^>]*-->/g, "");
  // The entry stylesheet is render-blocking on every paint, but Bun emits its link
  // without fetchpriority (default priority), so on a contended connection it can
  // queue behind the low-priority meta fetch preload and the lazy modulepreloads the
  // server inserts beside the entry script. `fetchpriority="high"` names it critical
  // like the entry script's modulepreload and the 400-face font preload already are;
  // the attribute only reorders the browser's own queue, so an unsupported browser
  // ignores it and keeps discovery order. One link, one name: the hashed CSS chunk
  // is the single stylesheet the built document carries.
  html = html.replace(/<link rel="stylesheet"([^>]*)>/, '<link rel="stylesheet"$1 fetchpriority="high">');
  for (const [renamed, file] of fontCanonical) html = html.split(renamed).join(`fonts/${file}`);
  // Fonts are also emitted as byte-exact assets (not in `raw`/`names`); a size miss
  // after a fontsource bump must fail the build, like the CSS inline check above.
  if (fonts.size > Object.keys(fontFiles).length) throw new Error(`page build: emitted ${fonts.size} font assets, expected at most ${Object.keys(fontFiles).length}`);
  return { html, assets, fonts };
}

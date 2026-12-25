import { codepoint } from "../codepoint.ts";
import { defined } from "../defined.ts";
/**
 * Builds the browser page: bundles `web/`, renames chunks by content hash, pins the fonts.
 * `src/assets.ts` serves the result. Imports nothing from `server.ts`.
 */
import { basename, join } from "node:path";
import { IS_EMBEDDED, loadEmbeddedAssets } from "./embedded.ts";

/**
 * The built document, and its chunks and fonts by file name. Built on the first request for
 * the page and kept.
 *
 * Bun's chunk hash is not a content hash: the same source built in another directory gets
 * other chunk names, with contents that differ only in those names. So every chunk is renamed
 * to `chunk-<hash[:8]>.<ext>`, hashed over its content (every reference to a chunk, by file
 * name or by bare hash in the preload table, replaced by one placeholder) and over the hashes
 * of the chunks it references, transitively. A name then depends on source content only, and
 * it never outlives its bytes: chunks are served `immutable`, so a chunk that imports a
 * renamed one must be renamed too. Two chunks with the same name fail the build.
 *
 * Fonts keep their pinned file name under `/fonts/`; the preloads in the HTML are rewritten to
 * it, so they share the CSS request.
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
    // Off by name, as Bun's default differs by entry kind and version: a map would hold
    // absolute source paths and be served as a chunk.
    sourcemap: "none",
  });
  if (!result.success) throw new Error(`page build failed: ${result.logs.map((l) => l.message).join("; ")}`);
  // By decoded size of the pinned @fontsource files (web/fonts/*.woff2, the same bytes as in
  // node_modules). A size that is not here (after a fontsource update) fails the build below,
  // or the font would ship as inline base64.
  const fontFiles: Record<number, string> = { 21160: "b612-latin-400-normal.woff2", 13244: "b612-latin-700-normal.woff2", 19048: "b612-mono-latin-400-normal.woff2" };
  const raw = new Map<string, string>();
  const fonts = new Map<string, Uint8Array>();
  /** Bun's hashed font output name to the pinned file it is served as. */
  const fontNames = new Map<string, string>();
  for (const out of result.outputs) {
    const name = basename(out.path);
    if (name.endsWith(".woff2")) {
      // A font preload comes out as a hashed asset: serve its bytes under /fonts/<file>. No
      // route serves a font as chunk-*, and decoding it as text would destroy it.
      const file = Object.values(fontFiles).find((f) => name === f || name.startsWith(`${f.slice(0, -6)}-`));
      if (!file) throw new Error(`page build: unexpected font asset ${name}; update fontFiles in buildPage`);
      fonts.set(file, new Uint8Array(await out.arrayBuffer()));
      fontNames.set(name, file);
      continue;
    }
    // Fatal UTF-8: `out.text()` would turn invalid bytes into U+FFFD, so a binary output that
    // is no woff2 would ship corrupt with a 200. This fails the build.
    let text = new TextDecoder("utf-8", { fatal: true }).decode(await out.arrayBuffer());
    if (name.endsWith(".css")) {
      // Bun inlines small fonts as base64: point at the woff2 files, so the CSS stays small
      // and the fonts cache on their own. @fontsource adds a woff fallback per face (142 KB as
      // base64) that no browser with woff2 reads: drop it, which leaves one @font-face per
      // family and weight.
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
  // Longest names first, as in `rewrite`: a shorter name inside a longer one must not be
  // replaced first, or the hash would depend on Bun's output order. Names of one length go by
  // codepoint for the same reason.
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
  const names = new Map<string, string>([["index.html", "index.html"]]);
  for (const name of chunks) names.set(name, `chunk-${defined(hashes.get(name))}.${name.split(".").pop()}`);
  if (new Set(names.values()).size !== names.size) throw new Error("page build produced colliding chunk names");
  const rewrite = (text: string): string => {
    let t = text;
    // In `byLength` order, so a name inside a longer one is not replaced first.
    for (const name of byLength) t = t.split(name).join(defined(names.get(name)));
    for (const name of [...raw.keys()].sort(codepoint)) {
      const from = bareHash(name);
      const to = names.get(name) === name ? undefined : bareHash(defined(names.get(name)));
      if (from && to && from !== to) t = t.split(`"${from}"`).join(`"${to}"`);
    }
    return t;
  };
  const assets = new Map<string, Uint8Array>();
  for (const name of chunks) assets.set(defined(names.get(name)), new TextEncoder().encode(rewrite(defined(raw.get(name)))));
  let html = rewrite(defined(raw.get("index.html")));
  // The entry stylesheet blocks the first paint, but Bun writes its link without a priority,
  // so on a slow connection it can wait behind the meta fetch preload and the module preloads
  // the server adds. The attribute only changes the order of the browser's queue; a browser
  // without support ignores it. The document has one stylesheet.
  html = html.replace(/<link rel="stylesheet"([^>]*)>/, '<link rel="stylesheet"$1 fetchpriority="high">');
  // Preload the URL the CSS requests, so one fetch serves both.
  for (const [name, file] of fontNames) html = html.split(name).join(`fonts/${file}`);
  return { html, assets, fonts };
}

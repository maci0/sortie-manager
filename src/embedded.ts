/**
 * The page and static files inside the compiled executable (`scripts/compile.ts`).
 *
 * Run from source (`bun src/server.ts`, tests), `IS_EMBEDDED` is `false` and `EMBEDDED_VERSION`
 * is `null`: the server builds `web/` when asked and reads static files from disk. For the
 * executable, `scripts/compile.ts` replaces the stub block below with `IS_EMBEDDED = true`, the
 * package version and a lazy loader over one zstd-19 pack file (`with { type: "file" }`).
 * `IS_EMBEDDED` must stay a compile-time constant: Bun then drops the code behind `Bun.build()`
 * and `Bun.resolveSync()`, and `compile.trim` leaves the bundler and transpiler out of the
 * binary.
 */
import { codepoint } from "../codepoint.ts";
import { defined } from "../defined.ts";

export type EmbeddedAssets = {
  html: string;
  assets: Map<string, Uint8Array>;
  fonts: Map<string, Uint8Array>;
  xtermCss: Uint8Array;
  novncVersion: string;
  novnc: Map<string, Uint8Array>;
  flight: Map<string, Uint8Array>;
};

type Span = readonly [number, number];
type NamedSpan = readonly [string, number, number];
type PackManifest = {
  html: string;
  novncVersion: string;
  assets: NamedSpan[];
  fonts: NamedSpan[];
  xtermCss: Span;
  novnc: NamedSpan[];
  flight: NamedSpan[];
};

/** Pack built page assets, fonts, xterm.css and noVNC modules into one deterministic zstd-19 blob. */
export function packEmbeddedAssets(input: EmbeddedAssets): Uint8Array {
  const blobs: Uint8Array[] = [];
  let offset = 0;
  const append = (bytes: Uint8Array): Span => {
    const start = offset;
    blobs.push(bytes);
    offset += bytes.byteLength;
    return [start, bytes.byteLength];
  };
  const appendMap = (map: Map<string, Uint8Array>): NamedSpan[] => {
    const out: NamedSpan[] = [];
    for (const key of [...map.keys()].sort(codepoint)) {
      const [start, len] = append(defined(map.get(key)));
      out.push([key, start, len]);
    }
    return out;
  };
  const manifest: PackManifest = {
    html: input.html,
    novncVersion: input.novncVersion,
    assets: appendMap(input.assets),
    fonts: appendMap(input.fonts),
    xtermCss: append(input.xtermCss),
    novnc: appendMap(input.novnc),
    flight: appendMap(input.flight),
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const header = new Uint8Array(4);
  new DataView(header.buffer).setUint32(0, manifestBytes.byteLength, true);
  const raw = new Uint8Array(Bun.concatArrayBuffers([header, manifestBytes, ...blobs]));
  return Bun.zstdCompressSync(raw, { level: 19 });
}

/** Unpack a zstd-compressed blob produced by `packEmbeddedAssets`. */
export function unpackEmbeddedPack(packed: Uint8Array): EmbeddedAssets {
  const raw = Bun.zstdDecompressSync(packed);
  if (raw.byteLength < 4) throw new Error("embedded asset pack is truncated");
  const manifestLen = new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0, true);
  const base = 4 + manifestLen;
  if (base > raw.byteLength) throw new Error("embedded asset pack manifest exceeds payload");
  const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(4, base))) as PackManifest;
  const slice = (start: number, len: number): Uint8Array => {
    if (start < 0 || len < 0 || base + start + len > raw.byteLength) throw new Error("embedded asset span out of range");
    return raw.slice(base + start, base + start + len);
  };
  const toMap = (entries: NamedSpan[]): Map<string, Uint8Array> => {
    const map = new Map<string, Uint8Array>();
    for (const [key, start, len] of entries) map.set(key, slice(start, len));
    return map;
  };
  return {
    html: manifest.html,
    novncVersion: manifest.novncVersion,
    assets: toMap(manifest.assets),
    fonts: toMap(manifest.fonts),
    xtermCss: slice(manifest.xtermCss[0], manifest.xtermCss[1]),
    novnc: toMap(manifest.novnc),
    flight: toMap(manifest.flight),
  };
}

/* __EMBEDDED_STUB_START__ */
export const IS_EMBEDDED: boolean = false;
export const EMBEDDED_VERSION: string | null = null;
export function loadEmbeddedAssets(): Promise<EmbeddedAssets | null> {
  return Promise.resolve(null);
}
/* __EMBEDDED_STUB_END__ */

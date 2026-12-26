import { expect, test } from "bun:test";
import { EMBEDDED_VERSION, IS_EMBEDDED, loadEmbeddedAssets, packEmbeddedAssets, unpackEmbeddedPack } from "../src/embedded.ts";

test("embedded hook defaults to source mode outside an AOT build", async () => {
  expect(IS_EMBEDDED).toBe(false);
  expect(EMBEDDED_VERSION).toBeNull();
  expect(await loadEmbeddedAssets()).toBeNull();
});

test("a pack is the same bytes whatever the order of its files, and unpacks to what went in", () => {
  const html = "<!doctype html><title>sortie-manager</title>";
  const jsA = new Uint8Array([1, 2, 3, 4]);
  const jsB = new Uint8Array([5, 6, 7]);
  const font = new Uint8Array([0, 1, 0, 2, 255]);
  const xtermCss = new TextEncoder().encode(".xterm{color:#fff}");
  const rfb = new TextEncoder().encode("export default class RFB {}");
  const flightHtml = new TextEncoder().encode("<!doctype html><canvas id=flight></canvas>");

  const first = packEmbeddedAssets({
    html,
    novncVersion: "1.7.0",
    assets: new Map([["chunk-b.js", jsB], ["chunk-a.js", jsA]]),
    fonts: new Map([["b612.woff2", font]]),
    xtermCss,
    novnc: new Map([["core/rfb.js", rfb]]),
    flight: new Map([["index.html", flightHtml]]),
  });
  const second = packEmbeddedAssets({
    html,
    novncVersion: "1.7.0",
    assets: new Map([["chunk-a.js", jsA], ["chunk-b.js", jsB]]),
    fonts: new Map([["b612.woff2", font]]),
    xtermCss,
    novnc: new Map([["core/rfb.js", rfb]]),
    flight: new Map([["index.html", flightHtml]]),
  });

  expect(Buffer.compare(first, second)).toBe(0);
  const unpacked = unpackEmbeddedPack(first);
  expect(unpacked.html).toBe(html);
  expect(unpacked.novncVersion).toBe("1.7.0");
  expect([...unpacked.assets.keys()]).toEqual(["chunk-a.js", "chunk-b.js"]);
  expect(unpacked.assets.get("chunk-a.js")).toEqual(jsA);
  expect(unpacked.assets.get("chunk-b.js")).toEqual(jsB);
  expect(unpacked.fonts.get("b612.woff2")).toEqual(font);
  expect(unpacked.xtermCss).toEqual(xtermCss);
  expect(unpacked.novnc.get("core/rfb.js")).toEqual(rfb);
  expect(unpacked.flight.get("index.html")).toEqual(flightHtml);
});

test("unpackEmbeddedPack rejects truncated and out-of-range packs", () => {
  expect(() => unpackEmbeddedPack(Bun.zstdCompressSync(new Uint8Array([1, 2])))).toThrow("truncated");
  const badLen = new Uint8Array(4);
  new DataView(badLen.buffer).setUint32(0, 999, true);
  expect(() => unpackEmbeddedPack(Bun.zstdCompressSync(badLen))).toThrow("exceeds payload");
  const badManifest = new TextEncoder().encode(JSON.stringify({
    html: "",
    novncVersion: "1.7.0",
    assets: [["a.js", 0, 50]],
    fonts: [],
    xtermCss: [0, 0],
    novnc: [],
    flight: [],
  }));
  const hdr = new Uint8Array(4);
  new DataView(hdr.buffer).setUint32(0, badManifest.byteLength, true);
  expect(() => unpackEmbeddedPack(Bun.zstdCompressSync(new Uint8Array(Bun.concatArrayBuffers([hdr, badManifest]))))).toThrow("out of range");
});

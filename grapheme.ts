/** The page's one grapheme segmenter, for the `web/` modules that cut or count by character (`presets.ts`, `nomad.ts`, `lanes.ts`), so none is built per call. `null` on a browser without `Intl.Segmenter`, where callers count code points. The server has its own (`src/text.ts`). */
export const graphemeSegmenter: Intl.Segmenter | null = (() => {
  try {
    return new Intl.Segmenter(undefined, { granularity: "grapheme" });
  } catch {
    return null;
  }
})();

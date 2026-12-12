/** The page's one grapheme segmenter, shared by `web/` modules that cut or count by character (`presets.ts`, `nomad.ts`, `viz/model.ts`): one instance for the page's life, not one per call. `null` on a runtime without `Intl.Segmenter` (older browser), where callers fall back to code points. Root leaf like `codepoint.ts`/`defined.ts`, so `web/` never imports `src/`. */
export const graphemeSegmenter: Intl.Segmenter | null = (() => {
  try {
    return new Intl.Segmenter(undefined, { granularity: "grapheme" });
  } catch {
    return null;
  }
})();

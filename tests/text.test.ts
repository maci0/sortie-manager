import { expect, test } from "bun:test";
import { hasLoneSurrogate, headChars, lastLines, replaceLoneSurrogates, tailChars, truncateUtf8 } from "../src/text.ts";

const SMILE = "\u{1f600}"; // one code point, two UTF-16 units, four UTF-8 bytes

test("tails and heads never split a surrogate pair", () => {
  expect(tailChars(`ab${SMILE}cd`, 3)).toBe("cd"); // the cut lands between the pair's halves
  expect(tailChars(`ab${SMILE}cd`, 4)).toBe(`${SMILE}cd`);
  expect(tailChars(`ab${SMILE}cd`, 6)).toBe(`ab${SMILE}cd`);
  expect(headChars(`ab${SMILE}cd`, 3)).toBe("ab");
  expect(headChars(`ab${SMILE}cd`, 4)).toBe(`ab${SMILE}`);
  expect(headChars(`ab${SMILE}cd`, 6)).toBe(`ab${SMILE}cd`);
});

test("cuts never split a grapheme cluster, only drop the partial cluster whole", () => {
  const flag = "\u{1F1FA}\u{1F1F8}"; // regional pair: 2 code points, 4 UTF-16 units, one grapheme
  expect(headChars(flag + "x", 2)).toBe("");
  expect(headChars(flag + "x", 4)).toBe(flag);
  expect(tailChars("x" + flag, 2)).toBe("");
  expect(tailChars("e\u0301x", 1)).toBe("x");
  expect(tailChars("ae\u0301", 1)).toBe(""); // the combining cluster is dropped whole, never left bare
  expect(headChars("e\u0301x", 1)).toBe("");
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
  expect(headChars(family + "x", 2)).toBe("");
  expect(tailChars("x" + family, 2)).toBe("");
  expect(headChars("ab", 0)).toBe("");
  expect(tailChars("ab", 0)).toBe("");
  expect(truncateUtf8("ab", 0)).toBe("");
  expect(truncateUtf8("ab", -1)).toBe("");
});

test("lone surrogates are detected and replaced, never passed through a cut unchanged", () => {
  expect(hasLoneSurrogate("\ud800")).toBe(true);
  expect(hasLoneSurrogate("\udc00")).toBe(true);
  expect(hasLoneSurrogate("\u{1f600}")).toBe(false);
  expect(replaceLoneSurrogates("a\ud800b\u{1f600}c")).toBe("a\uFFFDb\u{1f600}c");
  expect(truncateUtf8("\ud800x", 10)).toBe("\uFFFDx");
});

test("utf8 truncation drops an incomplete sequence instead of emitting replacement characters", () => {
  const long = `${"x".repeat(122)}${SMILE}tail`;
  const cut = truncateUtf8(long, 123); // 122 ASCII bytes + 1 byte of the emoji's 4
  expect(cut).toBe("x".repeat(122));
  expect(cut).not.toContain("\uFFFD");
  expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(123);
  expect(truncateUtf8("\u00e9\u00e9\u00e9", 3)).toBe("\u00e9"); // 2 bytes each
  expect(truncateUtf8("short", 123)).toBe("short");
});

test("negative and NaN limits cut to nothing, not a slice from the end", () => {
  expect(truncateUtf8("hello", -1)).toBe("");
  expect(headChars("hello", -1)).toBe("");
  expect(tailChars("hello", -1)).toBe("");
  expect(truncateUtf8("hello", NaN)).toBe("");
});

test("lastLines trims and keeps only the trailing lines", () => {
  expect(lastLines("a\nb\nc\n", 2)).toBe("b\nc");
  expect(lastLines("a\nb", 1)).toBe("b");
  expect(lastLines("", 3)).toBe("");
  expect(lastLines("  \n ", 1)).toBe("");
  expect(lastLines("a\nb", 20)).toBe("a\nb");
  const big = `${"x".repeat(100_000)}\nlast line here`;
  expect(lastLines(big, 1)).toBe("last line here");
  expect(tailChars(big, 5)).toBe(" here");
});

test("lastLines with zero/negative/non-finite count is empty (slice(-0) bug)", () => {
  expect(lastLines("a\nb", 0)).toBe("");
  expect(lastLines("a\nb", -1)).toBe("");
  expect(lastLines("a\nb", NaN)).toBe("");
  expect(lastLines("a\nb", Infinity)).toBe("");
  expect(lastLines("a\nb\nc", 1.9)).toBe("c");
});

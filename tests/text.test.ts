import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { codepoint } from "../codepoint.ts";
import { hasLoneSurrogate, headChars, headGraphemes, lastLines, replaceLoneSurrogates, tailChars, truncateUtf8, utf8ByteLengthCapped } from "../src/text.ts";

const SMILE = "\u{1f600}"; // one code point, two UTF-16 units, four UTF-8 bytes

test("codepoint orders by code point, not by UTF-16 unit", () => {
  // `<` compares units: the lead surrogates (U+D800 to U+DBFF) sort before U+E000 to
  // U+FFFF, so U+10000 comes before U+E000, and by code point after it.
  expect(codepoint("\uE000", "\u{10000}")).toBe(-1);
  expect(codepoint("\u{10000}", "\uE000")).toBe(1);
  expect(codepoint("\uFFFF", "\u{10000}")).toBe(-1);
  expect(codepoint("", "\u{10000}")).toBe(-1);
  expect(codepoint("a\u{10000}", "a\u{10000}")).toBe(0);
  expect(codepoint("ab", "a")).toBe(1);
  expect(["\u{10000}", "\uE000", "z", "\uFFFF"].sort(codepoint)).toEqual(["z", "\uE000", "\uFFFF", "\u{10000}"]);
});

test("headGraphemes counts graphemes", () => {
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"; // 1 grapheme, 5 code points, 8 units
  expect(headGraphemes(`${family.repeat(200)}x`, 128)).toBe(family.repeat(128));
  expect(headGraphemes(`${"e\u0301".repeat(200)}x`, 128)).toBe("e\u0301".repeat(128)); // not 64 (units)
  expect(headGraphemes(`${"\u{1F1FA}\u{1F1F8}".repeat(3)}x`, 2)).toBe("\u{1F1FA}\u{1F1F8}".repeat(2)); // flags whole
  expect(headGraphemes(`${SMILE.repeat(10)}x`, 3)).toBe(SMILE.repeat(3));
  expect(headGraphemes("hello", 10)).toBe("hello");
  expect(headGraphemes("hello", 0)).toBe("");
  expect(headGraphemes("hello", -1)).toBe("");
  expect(headGraphemes("hello", NaN)).toBe("");
  // A grapheme longer than the window is kept whole.
  const huge = `e${"\u0301".repeat(10000)}x`;
  expect(headGraphemes(huge, 1)).toBe(`e${"\u0301".repeat(10000)}`);
  expect(headGraphemes(huge, 2)).toBe(huge);
});

test("tails and heads never split a surrogate pair", () => {
  expect(tailChars(`ab${SMILE}cd`, 3)).toBe("cd"); // the cut falls between the halves
  expect(tailChars(`ab${SMILE}cd`, 4)).toBe(`${SMILE}cd`);
  expect(tailChars(`ab${SMILE}cd`, 6)).toBe(`ab${SMILE}cd`);
  expect(headChars(`ab${SMILE}cd`, 3)).toBe("ab");
  expect(headChars(`ab${SMILE}cd`, 4)).toBe(`ab${SMILE}`);
  expect(headChars(`ab${SMILE}cd`, 6)).toBe(`ab${SMILE}cd`);
});

test("cuts never split a grapheme cluster and drop a partial one", () => {
  const flag = "\u{1F1FA}\u{1F1F8}"; // regional pair: 2 code points, 4 UTF-16 units, one grapheme
  expect(headChars(`${flag}x`, 2)).toBe("");
  expect(headChars(`${flag}x`, 4)).toBe(flag);
  expect(tailChars(`x${flag}`, 2)).toBe("");
  expect(tailChars("e\u0301x", 1)).toBe("x");
  expect(tailChars("ae\u0301", 1)).toBe(""); // dropped whole
  expect(headChars("e\u0301x", 1)).toBe("");
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
  expect(headChars(`${family}x`, 2)).toBe("");
  expect(tailChars(`x${family}`, 2)).toBe("");
  expect(headChars("ab", 0)).toBe("");
  expect(tailChars("ab", 0)).toBe("");
  expect(truncateUtf8("ab", 0)).toBe("");
  expect(truncateUtf8("ab", -1)).toBe("");
});

test("cuts never split a cluster longer than the scan window", () => {
  // One grapheme of 6001 units. A window of 4096 that starts inside it must not
  // take the rest of the window for a whole cluster.
  const huge = `a${"\u0301".repeat(6000)}`;
  expect(headChars(`${huge}hello`, 6000)).toBe(""); // the cut is inside the cluster
  expect(headChars(`${huge}hello`, 6001)).toBe(huge);
  expect(headChars(`${huge}hello`, 6002)).toBe(`${huge}h`);
  expect(tailChars(`hello${huge}`, 6000)).toBe(""); // the cut is inside the cluster
  expect(tailChars(`hello${huge}`, 6001)).toBe(huge);
  expect(tailChars(`hello${huge}`, 6002)).toBe(`o${huge}`);
  // A ZWJ chain longer than the window with an emoji before it: the window can
  // start on a ZWJ in the chain, which is still one cluster.
  const chain = `${"\u{1F468}\u200D".repeat(3000)}\u{1F469}`;
  expect(headChars(`${chain}tail`, 5000)).toBe("");
  expect(headChars(`${chain}tail`, chain.length)).toBe(chain);
  expect(tailChars(`tail${chain}`, 5000)).toBe("");
  expect(tailChars(`tail${chain}`, chain.length)).toBe(chain);
  // Emoji before a huge cluster: the cut falls among the emoji.
  const astral = `${"\u{1F600}".repeat(3000) + huge}hello`;
  expect(headChars(astral, 4134).length).toBe(4134); // between two pairs
  expect(headChars(astral, 4133).length).toBe(4132); // inside a pair, which is dropped
});

test("lone surrogates are detected and replaced", () => {
  expect(hasLoneSurrogate("\ud800")).toBe(true);
  expect(hasLoneSurrogate("\udc00")).toBe(true);
  expect(hasLoneSurrogate("\u{1f600}")).toBe(false);
  expect(replaceLoneSurrogates("a\ud800b\u{1f600}c")).toBe("a\uFFFDb\u{1f600}c");
  expect(truncateUtf8("\ud800x", 10)).toBe("\uFFFDx");
});

test("utf8 truncation drops an incomplete sequence", () => {
  const long = `${"x".repeat(122)}${SMILE}tail`;
  const cut = truncateUtf8(long, 123); // 122 ASCII bytes + 1 byte of the emoji's 4
  expect(cut).toBe("x".repeat(122));
  expect(cut).not.toContain("\uFFFD");
  expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(123);
  expect(truncateUtf8("\u00e9\u00e9\u00e9", 3)).toBe("\u00e9"); // 2 bytes each
  expect(truncateUtf8("short", 123)).toBe("short");
});

test("negative and NaN limits cut to nothing", () => {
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

test("lastLines with a zero, negative, NaN or infinite count is empty", () => {
  expect(lastLines("a\nb", 0)).toBe("");
  expect(lastLines("a\nb", -1)).toBe("");
  expect(lastLines("a\nb", NaN)).toBe("");
  expect(lastLines("a\nb", Infinity)).toBe("");
  expect(lastLines("a\nb\nc", 1.9)).toBe("c");
});

test("a grapheme cluster longer than the head window is dropped whole", () => {
  const mega = `e${"\u0301".repeat(10000)}x`; // one cluster of 10001 UTF-16 units
  expect(headChars(mega, 6000)).toBe("");
  expect(headChars(mega, 10001)).toBe(`e${"\u0301".repeat(10000)}`);
  expect(headChars(mega, 10002)).toBe(mega);
  // A cut in one of many small clusters keeps those before it.
  const many = `${"a".repeat(5000)}e\u0301${"z".repeat(100)}`;
  expect(headChars(many, 5001)).toBe("a".repeat(5000));
  expect(headChars(many, 5002)).toBe(`${"a".repeat(5000)}e\u0301`);
});

test("utf8ByteLengthCapped matches the encoded length at the cap boundary, lone surrogates included", () => {
  // The count stops after the cap, so above it only "too long" is compared, and below it
  // the number. A lone surrogate counts 3 bytes, as the U+FFFD that an encoder writes, and
  // a pair 4.
  const cases = ["", "a", "hello", "\u00e9\u00e9", `${SMILE}x`, "\ud800x", "x\udc00", "\ud800\udc00", "e\u0301", "\u00df".repeat(200), "a".repeat(5000)];
  const enc = new TextEncoder();
  for (const s of cases) {
    const want = enc.encode(s).length;
    for (const cap of [0, 1, 2, 3, 4, 5, 7, 10, 256, 2048]) {
      expect(utf8ByteLengthCapped(s, cap) > cap).toBe(want > cap);
      if (want <= cap) expect(utf8ByteLengthCapped(s, cap)).toBe(want);
    }
    expect(utf8ByteLengthCapped(s, want)).toBe(want);
  }
  expect(utf8ByteLengthCapped(SMILE, 3)).toBeGreaterThan(3);
  expect(utf8ByteLengthCapped("\ud800", 2)).toBe(3);
});

test("utf8 truncation stays within the byte cap at every cap, over multi-byte and lone-surrogate text", () => {
  const enc = new TextEncoder();
  const cases = ["", "ab", "\u00e9\u00e9\u00e9", `${SMILE}tail`, "\ud800x", "x\udc00y", "e\u0301x", `${"x".repeat(122)}${SMILE}tail`];
  for (const s of cases) for (const cap of [0, 1, 2, 3, 4, 5, 7, 10, 123]) {
    const out = truncateUtf8(s, cap);
    expect(enc.encode(out).length).toBeLessThanOrEqual(cap);
    expect(hasLoneSurrogate(out)).toBe(false);
  }
  expect(truncateUtf8("y".repeat(100_000), 2048)).toBe("y".repeat(2048));
});

test("utf8 truncation never leaves a partial grapheme at the byte cut", () => {
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"; // ZWJ sequence, 18 UTF-8 bytes
  expect(truncateUtf8(`${family}x`, 5)).toBe(""); // the man alone (4 bytes) would be another person
  expect(truncateUtf8(`${family}x`, 18)).toBe(family);
  expect(truncateUtf8("e\u0301x", 2)).toBe(""); // "e" alone would be another character
  expect(truncateUtf8("e\u0301x", 3)).toBe("e\u0301");
  const flag = "\u{1F1FA}\u{1F1F8}";
  expect(truncateUtf8(`${flag}x`, 4)).toBe(""); // one regional indicator alone is not a flag
});

test("cuts in a run of flags longer than the window match the segmentation of the whole text", () => {
  // Flags are pairs counted from the start of the run. A window that starts at an
  // odd place pairs them wrongly, and a cut would leave half a flag or drop a
  // whole one.
  const flag = "\u{1F1FA}\u{1F1F8}";
  const run = flag.repeat(3000);
  expect(tailChars(run, 2)).toBe("");
  expect(tailChars(run, 3)).toBe("");
  expect(tailChars(run, 4)).toBe(flag);
  expect(tailChars(run, 6)).toBe(flag);
  expect(tailChars(run, 11)).toBe(flag + flag);
  expect(headChars(run, 11997)).toBe(flag.repeat(2999));
  expect(headChars(run, 11998)).toBe(flag.repeat(2999));
  expect(headChars(run, 11999)).toBe(flag.repeat(2999));
  expect(headChars(run, 12000)).toBe(run);
  // One character before the run moves every pair by one.
  const odd = `x${run}`;
  expect(tailChars(odd, 2)).toBe("");
  expect(tailChars(odd, 6)).toBe(flag);
});

test("tail cuts never start with a lone low surrogate or a bare combining mark", () => {
  const splitPair = `x\u{1f600}${"y".repeat(499)}`; // slice(-500) would start at the low half
  expect(tailChars(splitPair, 500)).toBe("y".repeat(499));
  const bareMark = `xe\u0301${"z".repeat(499)}`; // slice(-500) would start with U+0301
  expect(tailChars(bareMark, 500)).toBe("z".repeat(499));
});

test("defined returns every value that is not null or undefined, and throws for those", () => {
  // 0, "" and false are values.
  expect(defined(0)).toBe(0);
  expect(defined("")).toBe("");
  expect(defined(false)).toBe(false);
  const obj = { a: 1 };
  expect(defined(obj)).toBe(obj);
  expect(() => defined(null)).toThrow("Expected a value");
  expect(() => defined(undefined)).toThrow("Expected a value");
});

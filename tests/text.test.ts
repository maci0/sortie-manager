import { expect, test } from "bun:test";
import { headChars, tailChars, truncateUtf8 } from "../src/text.ts";

const SMILE = "\u{1f600}"; // one code point, two UTF-16 units, four UTF-8 bytes

test("tails and heads never split a surrogate pair", () => {
  expect(tailChars(`ab${SMILE}cd`, 3)).toBe("cd"); // the cut lands between the pair's halves
  expect(tailChars(`ab${SMILE}cd`, 4)).toBe(`${SMILE}cd`);
  expect(tailChars(`ab${SMILE}cd`, 6)).toBe(`ab${SMILE}cd`);
  expect(headChars(`ab${SMILE}cd`, 3)).toBe("ab");
  expect(headChars(`ab${SMILE}cd`, 4)).toBe(`ab${SMILE}`);
  expect(headChars(`ab${SMILE}cd`, 6)).toBe(`ab${SMILE}cd`);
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

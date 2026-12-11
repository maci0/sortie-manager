/**
 * Seeded structure-aware fuzzing for the preset store (`web/presets.ts`).
 *
 * Presets are full launch forms persisted as localStorage JSON and read back
 * on every load. The file's own contract treats other tabs, older builds and
 * hand edits as untrusted: invalid JSON or shape yields no presets. The
 * invariants are stronger than "does not throw": anything `parsePresets`
 * accepts must be a list of at most 200 presets whose names are valid stored
 * identities (NFC, no invisible format characters, no lone surrogates, no
 * two spellings of one name), whose forms carry exactly the known fields
 * with the right types, and which survives a storage round-trip unchanged —
 * so a hostile or corrupt store can never smuggle extra keys, duplicate
 * identities, or a half-valid list into the launch form. Set FUZZ_SEED /
 * FUZZ_ITERS to replay or extend; a failing iteration prints its input.
 */
import { expect, test } from "bun:test";
import { fuzzEnv, pick, rng } from "./fixtures/fuzz-harness.ts";
import { deletePreset, parsePresets, presetName, savePreset, validName, PRESET_TEXT_FIELDS, type Preset, type PresetForm } from "../web/presets.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzEnv("FUZZ_ITERS", 600);

const FORM_KEYS = [...PRESET_TEXT_FIELDS, "keep"].sort().join(",");
const EMPTY_FORM: PresetForm = { dir: "", backend: "", host: "", provider: "", profile: "", envFile: "", image: "", message: "", args: "", keep: false };

function assertStoredList(list: Preset[], where: string): void {
  expect(list.length, `${where} at most 200`).toBeLessThanOrEqual(200);
  const names = list.map((p) => p.name);
  expect(new Set(names).size, `${where} no duplicate identities`).toBe(names.length);
  for (const p of list) {
    expect(validName(p.name), `${where} stored name valid ${JSON.stringify(p.name)}`).toBe(true);
    expect(presetName(p.name), `${where} stored name NFC`).toBe(p.name);
    expect(Object.keys(p.form).sort().join(","), `${where} form carries only known fields`).toBe(FORM_KEYS);
    for (const k of PRESET_TEXT_FIELDS) expect(typeof p.form[k], `${where} form.${k} string`).toBe("string");
    expect(typeof p.form.keep, `${where} form.keep boolean`).toBe("boolean");
  }
  // Pair across the storage boundary: re-serializing and re-parsing is the identity.
  expect(parsePresets(JSON.stringify(list)), `${where} storage round-trip`).toEqual(list);
}

const NAME_UNITS = ["a", "Z", "0", "-", "_", " ", "\u0301", "\u00E9", "e", "\u200B", "\u200D", "\u202E", "\u2066", "\uFEFF", "\u0000", "\u00AD", "\uD800", "\uDC00", "\u{1F600}", "\uFFF9", "__proto__"] as const;

function fuzzName(rand: () => number): string {
  if (rand() < 0.35) return pick(rand, ["demo", "a", "my preset", "__proto__", "x".repeat(64), "x".repeat(65), " lead", "trail ", ""] as const);
  let name = "";
  for (let i = 0, n = Math.floor(rand() * 10); i < n; i++) name += pick(rand, NAME_UNITS);
  return name;
}

function fuzzForm(rand: () => number): Record<string, unknown> {
  const form: Record<string, unknown> = { ...EMPTY_FORM };
  for (const k of PRESET_TEXT_FIELDS) {
    if (rand() < 0.5) form[k] = pick(rand, ["/workspace", "ssh", "", "x".repeat(500), 42, null, true, ["a"], { nested: 1 }] as const);
  }
  if (rand() < 0.7) form.keep = pick(rand, [true, false, 1, 0, "yes", null] as const);
  if (rand() < 0.2) form.extra = "smuggled";
  if (rand() < 0.1) delete form.dir;
  return form;
}

function fuzzStored(rand: () => number): string {
  const kind = rand();
  if (kind < 0.08) return pick(rand, [null, "", "not json", "null", "42", '"str"', "{}", "[", "{".repeat(500), "[".repeat(2000)] as const) as string;
  const n = pick(rand, [0, 1, 2, 3, 199, 200, 201] as const);
  const entries = Array.from({ length: n }, () => {
    const entry: Record<string, unknown> = { name: fuzzName(rand), form: fuzzForm(rand) };
    if (rand() < 0.1) entry.extra = 1;
    if (rand() < 0.08) return pick(rand, [null, 42, "x", []] as const);
    return entry;
  });
  // Sometimes force an NFC/NFD collision pair: two spellings, one identity.
  if (n >= 2 && rand() < 0.25) {
    entries[0] = { name: "e\u0301", form: { ...EMPTY_FORM } };
    entries[1] = { name: "\u00E9", form: { ...EMPTY_FORM } };
  }
  return JSON.stringify(entries);
}

test("fuzz: parsePresets accepts only valid stored lists, byte-stable across the storage round-trip", () => {
  const rand = rng(SEED ^ 0x9e57);
  for (let i = 0; i < ITERS; i++) {
    const raw = fuzzStored(rand);
    let list: Preset[];
    try {
      list = parsePresets(raw);
    } catch (e) {
      throw new Error(`iter ${i} seed ${SEED} threw: ${e}\ninput:\n${raw.slice(0, 500)}`);
    }
    assertStoredList(list, `iter ${i}`);
    // No prototype pollution through a hostile name or extra form key.
    const proto = Object.prototype as Record<string, unknown>;
    for (const k of ["polluted", "extra"]) expect(proto[k], `iter ${i} polluted ${k}`).toBeUndefined();
  }
});

test("fuzz: validName agrees with save/delete on every generated name", () => {
  const rand = rng(SEED ^ 0x4a1e);
  for (let i = 0; i < ITERS; i++) {
    const name = fuzzName(rand);
    const where = `iter ${i} seed ${SEED} name ${JSON.stringify(name)}`;
    const valid = validName(name);
    if (valid) {
      expect(name.trim(), `${where} no surrounding space`).toBe(name);
      expect([...name.normalize("NFC")].length, `${where} code-point length in range`).toBeLessThanOrEqual(64);
      // Pair: what validName accepts, the store keeps and delete removes — by
      // the typed name and by any spelling of it (lookup folds to NFC).
      const saved = savePreset([], name, EMPTY_FORM);
      assertStoredList(saved, where);
      expect(saved[0]?.name, `${where} stored NFC`).toBe(presetName(name));
      expect(deletePreset(saved, name), `${where} delete by typed name`).toEqual([]);
      expect(deletePreset(saved, presetName(name)), `${where} delete by NFC name`).toEqual([]);
    } else {
      expect(() => savePreset([], name, EMPTY_FORM), `${where} save refuses`).toThrow();
    }
  }
});

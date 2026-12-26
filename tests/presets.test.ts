import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { deletePreset, decodePresetBytes, importRefusal, mergePresets, parsePresets, parseTrash, presetName, setupLaunchBudget, trashCorrupt, PRESET_TRASH_KEEP, savePreset, serializePresets, trashLost, trashPreset, validName, type PresetForm } from "../web/presets.ts";
import { MAX_TTL_SECONDS } from "../launchlimits.ts";

const form: PresetForm = { dir: "/src/app", backend: "ssh", host: "me@box", provider: "", profile: "k0s", envFile: "/src/k0s.env", image: "", message: "", args: "--labels\na=b", keep: true };

/** Newest trash copy of `name`, as the app's reverse-find restore picks it. */
const newestTrash = (trash: ReturnType<typeof parseTrash>, name: string) => [...trash].reverse().find((p) => presetName(p.name) === presetName(name));

test("presets round-trip through their stored JSON, sorted by name", () => {
  const all = savePreset(savePreset([], "zeta", form), "alpha", { ...form, keep: false });
  expect(parsePresets(JSON.stringify(all))).toEqual([
    { name: "alpha", form: { ...form, keep: false } },
    { name: "zeta", form },
  ]);
});

test("preset order is codepoint, not the browser locale", () => {
  // `localeCompare` would interleave the non-ASCII name after "apple" in en/de
  // but last in sv; a stored export must read back in one order on every browser.
  let all = savePreset([], "beta", form);
  all = savePreset(all, "\u00c4ra", form);
  all = savePreset(all, "apple", form);
  all = savePreset(all, "Alpha", form);
  expect(all.map((p) => p.name)).toEqual(["Alpha", "apple", "beta", "\u00c4ra"]);
  const merged = mergePresets([], JSON.stringify(all));
  expect(merged?.map((p) => p.name)).toEqual(["Alpha", "apple", "beta", "\u00c4ra"]);
});

test("missing or corrupt JSON reads as no presets", () => {
  expect(parsePresets(null)).toEqual([]);
  expect(parsePresets("{not json")).toEqual([]);
  expect(parsePresets("")).toEqual([]);
});

test("a wrong shape anywhere reads as no presets", () => {
  const ok = { name: "a", form };
  for (const bad of [
    {},
    "presets",
    null,
    [ok, { name: "b" }],
    [ok, { name: "b", form: { ...form, keep: "yes" } }],
    [ok, { name: "b", form: { ...form, dir: 7 } }],
    [{ name: "", form }],
    [{ name: " padded", form }],
    [{ name: "x".repeat(65), form }],
    [ok, ok],
  ]) {
    expect(parsePresets(JSON.stringify(bad))).toEqual([]);
  }
});

test("extra stored keys are dropped", () => {
  const [p] = parsePresets(JSON.stringify([{ name: "a", form: { ...form, unknown: 9 }, extra: 1 }]));
  expect(p).toEqual({ name: "a", form });
});

test("saving an existing name overwrites it; delete removes only that name", () => {
  let all = savePreset(savePreset([], "a", form), "b", form);
  all = savePreset(all, "a", { ...form, dir: "/other" });
  expect(all.map((p) => [p.name, p.form.dir])).toEqual([
    ["a", "/other"],
    ["b", "/src/app"],
  ]);
  expect(deletePreset(all, "a").map((p) => p.name)).toEqual(["b"]);
  expect(deletePreset(all, "missing")).toEqual(all);
});

test("NFC and NFD spellings of one name are one preset", () => {
  const nfc = "caf\u00e9";
  const nfd = "cafe\u0301";
  expect(presetName(nfd)).toBe(nfc);
  const all = savePreset(savePreset([], nfc, form), nfd, { ...form, dir: "/other" });
  expect(all).toEqual([{ name: nfc, form: { ...form, dir: "/other" } }]);
  expect(deletePreset(all, nfd)).toEqual([]);
  // A stored list holding both spellings is corrupt, not two presets.
  expect(parsePresets(JSON.stringify([{ name: nfc, form }, { name: nfd, form }]))).toEqual([]);
});

test("preset name length counts graphemes, not UTF-16 units or code points", () => {
  expect(validName("\u{1f600}".repeat(64))).toBe(true);
  expect(validName("\u{1f600}".repeat(65))).toBe(false);
  // A flag (2 code points), a family emoji (7) and a letter with a combining accent are each one character to the eye.
  const flag = "\u{1F1FA}\u{1F1F8}";
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
  expect(validName(flag.repeat(64))).toBe(true);
  expect(validName(flag.repeat(65))).toBe(false);
  expect(validName(family.repeat(13))).toBe(true);
  expect(validName(family.repeat(64))).toBe(true);
  expect(validName(family.repeat(65))).toBe(false);
  expect(validName("e\u0301".repeat(64))).toBe(true);
  expect(validName("e\u0301".repeat(65))).toBe(false);
});

test("the input for the name of a preset has no maxlength", () => {
  // maxlength counts UTF-16 units and `validName` graphemes: a maxlength of 64 ends a name of emoji at 32.
  const html = readFileSync(join(import.meta.dir, "..", "web", "launch.ts"), "utf8");
  const input = html.split("\n").find((l) => l.includes('id="preset-name"')) ?? "";
  expect(input).toContain("<input");
  expect(input).not.toContain("maxlength");
});

test("the 201st preset is refused, but overwriting an existing name at the cap is allowed", () => {
  let all = parsePresets(JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ name: `p${i}`, form }))));
  expect(all).toHaveLength(200);
  expect(() => savePreset(all, "overflow", form)).toThrow("at most 200 presets");
  all = savePreset(all, "p0", { ...form, dir: "/other" });
  expect(all).toHaveLength(200);
  expect(all.find((p) => p.name === "p0")?.form.dir).toBe("/other");
  expect(parsePresets(JSON.stringify([...all, { name: "overflow", form }]))).toEqual([]); // 201 stored: wrong shape reads as none
});

test("a preset name with an invisible character or a lone surrogate is refused, for it looks like another name", () => {
  for (const bad of ["\u200b", "\u202eabc", "\u2066abc\u2069", "\ud800", "a\u0000b", "a\ufeffb", "a\uFE0Fb", "a\u{E0041}b", "a\uFFF9b", "a\u00ADb", "a\u061Cb", "a\u180Eb", "a\u034Fb", "a\u180Bb", "a\u180Db", "a\u180Fb", "a\u115Fb", "a\u1160b", "a\u17B4b", "a\u17B5b", "a\u3164b", "a\uFFA0b"]) expect(validName(bad)).toBe(false);
  expect(() => savePreset([], "a\u200bb", form)).toThrow("the name holds an invisible character");
  expect(() => savePreset([], " a", form)).toThrow("no leading or trailing spaces");
  expect(parsePresets(JSON.stringify([{ name: "a\u200bb", form }]))).toEqual([]);
  expect(validName("a\u200db")).toBe(true); // ZWJ inside a word stays allowed
  expect(validName("a\u200cb")).toBe(true); // ZWNJ inside a word stays allowed
});

test("a preset name with a ZWJ or ZWNJ at either end is refused", () => {
  // Scripts need them inside a word. At an end they join nothing: "\u200Dabc" would look like "abc" and be another name.
  for (const bad of ["\u200dabc", "abc\u200d", "\u200cabc", "abc\u200c", "\u200d"]) expect(validName(bad)).toBe(false);
  expect(() => savePreset([], "\u200dabc", form)).toThrow("preset name");
  expect(parsePresets(JSON.stringify([{ name: "\u200dabc", form }]))).toEqual([]);
  expect(parsePresets(JSON.stringify([{ name: "abc\u200c", form }]))).toEqual([]);
});

test("a blank or padded name is refused", () => {
  expect(() => savePreset([], "", form)).toThrow("preset name");
  expect(() => savePreset([], " a", form)).toThrow("preset name");
});

test("exported presets come back by import, and a corrupt backup is refused whole", () => {
  const all = savePreset(savePreset([], "a", form), "b", { ...form, keep: false });
  const exported = serializePresets(all);
  expect(mergePresets([], exported)).toEqual(all);
  const clash = savePreset([], "a", { ...form, dir: "/other" });
  expect(mergePresets(clash, exported)).toEqual(all);
  expect(mergePresets(all, "{not json")).toBeNull();
  expect(mergePresets(all, JSON.stringify([all[0], { name: "b" }]))).toBeNull();
  expect(mergePresets(all, null)).toBeNull();
  expect(mergePresets(all, "[]")).toEqual(all);
  const many = parsePresets(JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ name: `p${i}`, form }))));
  expect(mergePresets(many, serializePresets(savePreset([], "extra", form)))).toBeNull();
});

test("a deleted preset can be restored from the browser trash", () => {
  let all = savePreset(savePreset([], "a", form), "b", { ...form, dir: "/keep" });
  const victim = all.find((p) => p.name === "a");
  if (!victim) throw new Error("preset a missing");
  let trash = trashPreset([], victim);
  all = deletePreset(all, "a");
  expect(all.map((p) => p.name)).toEqual(["b"]);
  const restored = newestTrash(parseTrash(JSON.stringify(trash)), "a");
  expect(restored?.form).toEqual(form);
  expect(mergePresets(all, JSON.stringify([restored]))?.map((p) => p.name)).toEqual(["a", "b"]);
  trash = trashPreset(trash, { name: "a", form: { ...form, dir: "/newer" } });
  expect(newestTrash(trash, "a")?.form.dir).toBe("/newer");
  for (let i = 0; i < PRESET_TRASH_KEEP + 2; i++) trash = trashPreset(trash, { name: "a", form: { ...form, dir: `/v${i}` } });
  expect(trash.filter((p) => p.name === "a")).toHaveLength(PRESET_TRASH_KEEP);
  expect(newestTrash(trash, "a")?.form.dir).toBe(`/v${PRESET_TRASH_KEEP + 1}`);
  expect(parseTrash("{not json")).toEqual([]);
  expect(parseTrash(JSON.stringify([{ name: "x" }]))).toEqual([]);
});

test("a preset saved over another leaves the old form in the trash", () => {
  // `savePresetAs` in web/launch-presets.ts writes the trash before the list, and saves nothing when that fails:
  // tests/ux.test.ts holds the order. Profiles keep their old text by the same rule (`src/profiles.ts`).
  const prior = savePreset([], "a", form)[0];
  if (!prior) throw new Error("preset a missing");
  const all = savePreset([], "a", { ...form, dir: "/bad-edit" });
  expect(all[0]?.form.dir).toBe("/bad-edit");
  const trash = trashLost([], [prior], all);
  const restored = newestTrash(parseTrash(JSON.stringify(trash)), "a");
  expect(restored?.form).toEqual(form);
  expect(mergePresets(all, JSON.stringify([restored]))).toEqual([{ name: "a", form }]);
  // Saving the same form again loses nothing: the same trash comes back, and the app writes none.
  expect(trashLost(trash, [prior], savePreset([prior], "a", form))).toBe(trash);
  // A delete loses the preset, and a name compares in either Unicode spelling.
  const pair = savePreset(savePreset([], "a", form), "Zoe\u0301", form);
  expect(trashLost([], pair, deletePreset(pair, "a")).map((p) => p.name)).toEqual(["a"]);
  expect(trashLost([], [{ name: "Zoe\u0301", form }], savePreset([], "Zo\u00e9", form))).toEqual([]);
});

test("an import over a preset leaves the old form in the trash", () => {
  // The imported form wins by name. `importPresets` in web/launch-presets.ts writes the trash first and imports
  // nothing when that fails: tests/ux.test.ts holds the order.
  const live = savePreset([], "a", form);
  const prior = live[0];
  if (!prior) throw new Error("preset a missing");
  const incoming = savePreset([], "a", { ...form, dir: "/stale-backup" });
  const merged = mergePresets(live, JSON.stringify(incoming));
  expect(merged?.[0]?.form.dir).toBe("/stale-backup");
  const trash = trashLost([], live, merged ?? []);
  const restored = newestTrash(parseTrash(JSON.stringify(trash)), "a");
  expect(restored?.form).toEqual(form);
  expect(mergePresets(merged ?? [], JSON.stringify([restored]))).toEqual([{ name: "a", form }]);
  // An identical import loses nothing.
  const same = mergePresets(live, JSON.stringify(live));
  expect(same).toEqual(live);
  expect(trashLost(trash, live, same ?? [])).toBe(trash);
});

test("a corrupt trash is told from an empty one", () => {
  expect(trashCorrupt(null)).toBe(false);
  expect(trashCorrupt("[]")).toBe(false);
  expect(trashCorrupt("[ ]")).toBe(false);
  expect(trashCorrupt("{not json")).toBe(true);
  expect(trashCorrupt(JSON.stringify([{ name: "x" }]))).toBe(true);
  expect(trashCorrupt(JSON.stringify([savePreset([], "a", form)[0]]))).toBe(false);
});

test("a trash holding several copies of one preset stays readable, so later writes are not refused", () => {
  // Each step goes through stored JSON, as the app's save, delete and import do.
  let raw = "[]";
  const store = (name: string, dir: string) => {
    raw = JSON.stringify(trashPreset(parseTrash(raw), { name, form: { ...form, dir } }));
    expect(trashCorrupt(raw), `${name} ${dir}`).toBe(false);
  };
  for (let i = 0; i < PRESET_TRASH_KEEP + 2; i++) store("a", `/v${i}`);
  expect(parseTrash(raw).map((p) => p.form.dir)).toEqual(Array.from({ length: PRESET_TRASH_KEEP }, (_, i) => `/v${i + 2}`));
  // The live list still refuses two presets with one name.
  expect(parsePresets(raw)).toEqual([]);
});

test("a trash of many distinct names drops its oldest copies instead of growing unreadable", () => {
  const full = 200 * PRESET_TRASH_KEEP;
  const trash = Array.from({ length: full }, (_, i) => ({ name: `p${i}`, form }));
  expect(trashCorrupt(JSON.stringify(trash))).toBe(false);
  const raw = JSON.stringify(trashPreset(trash, { name: "newest", form }));
  expect(trashCorrupt(raw)).toBe(false);
  const kept = parseTrash(raw);
  expect(kept).toHaveLength(full);
  expect([kept[0]?.name, kept.at(-1)?.name]).toEqual(["p1", "newest"]);
});

test("the launch form takes its limits of machines and lifetime from the server, and at most 20 machines", () => {
  const mk = (withTtl: boolean) => {
    const count = { max: "" };
    const session = { insertAdjacentHTML: () => { ttlEl.present = true; } };
    const hint = { textContent: "" };
    const ttlEl: { present: boolean; max: string; placeholder: string; listeners: Record<string, () => void>; addEventListener(n: string, f: () => void): void } = { present: withTtl, max: "", placeholder: "", listeners: {}, addEventListener(n, f) { this.listeners[n] = f; } };
    const form = {
      querySelector: (s: string) => (s === "#launch-count" ? count : s === "#launch-count-hint" ? hint : s === "#launch-session" ? session : ttlEl.present ? ttlEl : null),
      elements: { namedItem: (n: string) => (n === "ttlSeconds" && ttlEl.present ? ttlEl : null) },
    } as unknown as HTMLFormElement;
    return { form, count, hint, ttlEl };
  };
  let syncs = 0;
  const sync = () => { syncs++; };
  let f = mk(false);
  setupLaunchBudget(f.form, {}, sync);
  expect(f.count.max).toBe("20");
  expect(f.hint.textContent).toBe("Machines: 1 to 20 per submission.");
  expect(f.ttlEl.present).toBe(false);
  f = mk(false);
  setupLaunchBudget(f.form, { launchLimits: { maxMachines: 7 } }, sync);
  expect(f.count.max).toBe("7");
  expect(f.hint.textContent).toBe("Machines: 1 to 7 per submission.");
  f = mk(false);
  setupLaunchBudget(f.form, { workloadTTL: true }, sync);
  expect(f.ttlEl.present).toBe(true);
  expect(f.ttlEl.max).toBe(String(MAX_TTL_SECONDS));
  expect(f.ttlEl.placeholder).toBe("");
  expect(syncs).toBe(0);
  f.ttlEl.listeners.input?.();
  expect(syncs).toBe(1);
  f = mk(true);
  setupLaunchBudget(f.form, { workloadTTL: true, launchLimits: { maxTtlSeconds: 3600 } }, sync);
  expect(f.ttlEl.present).toBe(true);
  expect(f.ttlEl.max).toBe("3600");
  expect(f.ttlEl.placeholder).toBe("3600");
});

test("an imported file that is not UTF-8 is refused", () => {
  const bytes = new Uint8Array([...new TextEncoder().encode("[{\"name\":\"caf"), 0xe9, ...new TextEncoder().encode("\",\"form\":{}}")]);
  expect(decodePresetBytes(bytes)).toBeNull();
  expect(decodePresetBytes(null)).toBeNull();
  expect(decodePresetBytes(new TextEncoder().encode(JSON.stringify(savePreset([], "café", form))))).toContain("café");
});

test("a refused import names the cap apart from a bad file, and only a restore that works", () => {
  const preset = (name: string) => ({ name, form });
  const live = Array.from({ length: 200 }, (_, n) => preset(`p${n}`));
  const backup = serializePresets([preset("extra")]);
  expect(mergePresets(live, backup)).toBeNull();
  expect(importRefusal(backup, live, [preset("gone")])).toBe("Could not import presets: together with the saved ones they exceed 200. Nothing was changed. Delete some presets, then Import it again.");
  const bad = "Could not import presets: that file is not a valid presets backup. Export the current presets file again, then Import it.";
  for (const raw of [null, "", "{not json", "null", JSON.stringify([{ name: "b" }])]) expect(importRefusal(raw, live, []), String(raw)).toBe(bad);
  // A trashed copy of a preset that is still listed needs no restore.
  expect(importRefusal("{", live, [preset("p1")])).toBe(bad);
  const trash = [preset("old"), preset("gone"), preset("p1")];
  const text = importRefusal("{", live, trash);
  expect(text).toStartWith(bad);
  expect(text).toContain("Deleted preset gone is still in the browser trash.");
  expect(text).toContain("copy its entry from sortie-manager.presets.trash");
  expect(text).toContain("as a one-item JSON list, then Import that file.");
  // Saving under the old name stores the current form, so the text must not offer it.
  expect(text).not.toMatch(/\bsave\b/i);
  expect(mergePresets([], JSON.stringify([trash[1]]))).toEqual([preset("gone")]);
});

test("presets keep valid holdMode values and reject unknown ones", () => {
  const saved = savePreset([], "grok-no-hold", { ...form, holdMode: "no-hold" });
  expect(parsePresets(serializePresets(saved))[0]?.form.holdMode).toBe("no-hold");
  const bad = JSON.stringify([{ name: "bad", form: { ...form, holdMode: "invalid" } }]);
  expect(parsePresets(bad)).toEqual([]);
});

import { expect, test } from "bun:test";
import { deletePreset, parsePresets, savePreset, type PresetForm } from "../web/presets.ts";

const form: PresetForm = { dir: "/src/app", backend: "ssh", host: "me@box", provider: "", profile: "k0s", envFile: "/src/k0s.env", image: "", message: "", args: "--labels\na=b", keep: true };

test("presets round-trip through their stored JSON, sorted by name", () => {
  const all = savePreset(savePreset([], "zeta", form), "alpha", { ...form, keep: false });
  expect(parsePresets(JSON.stringify(all))).toEqual([
    { name: "alpha", form: { ...form, keep: false } },
    { name: "zeta", form },
  ]);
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
  const [p] = parsePresets(JSON.stringify([{ name: "a", form: { ...form, count: 9 }, extra: 1 }]));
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

test("a blank or padded name is refused", () => {
  expect(() => savePreset([], "", form)).toThrow("preset name");
  expect(() => savePreset([], " a", form)).toThrow("preset name");
});

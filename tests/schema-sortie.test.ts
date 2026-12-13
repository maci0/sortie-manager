import { expect, test } from "bun:test";
import { parseSchema, sortieJSON } from "../src/sortie.ts";

test("parseSchema rejects a malformed document with a schema error, not a TypeError", () => {
  expect(() => parseSchema(null)).toThrow("sortie schema: no version");
  expect(() => parseSchema({ version: "1", commands: {} })).toThrow("sortie schema: no run or up command");
  // Every non-object / non-string-version shape is the same schema error, never a TypeError
  // from dereferencing: a sortie upgrade changing its JSON must fail at startup with a name.
  for (const bad of [undefined, "1", 42, [], { commands: [] }, { version: 1, commands: [] }, { version: null }]) {
    expect(() => parseSchema(bad)).toThrow("sortie schema: no version");
  }
  expect(() => parseSchema({ version: "1", commands: "run" })).toThrow("sortie schema: no run or up command");
  expect(() => parseSchema({ version: "1", commands: [{ name: "doctor" }] })).toThrow("sortie schema: no run or up command");
  // Non-array `args` on the matched command is the same named schema error, never a
  // TypeError from calling `.find` on a string/object.
  const doctorOk = { name: "doctor", args: [{ name: "--profile", enum: ["shell"] }] };
  for (const badArgs of ["--backend", 42, {}, true]) {
    expect(() => parseSchema({ version: "1", commands: [{ name: "run", args: badArgs }, doctorOk] })).toThrow("sortie schema: run has no --backend enum");
    expect(() =>
      parseSchema({
        version: "1",
        commands: [{ name: "run", args: [{ name: "--backend", enum: ["ssh"] }] }, { name: "doctor", args: badArgs }],
      }),
    ).toThrow("sortie schema: doctor has no --profile enum");
  }
});

test("parseSchema reads run (0.17) and up (pre-0.17) forms, run winning when both exist", () => {
  const runDoc = {
    version: "1",
    commands: [
      { name: "run", args: [{ name: "--backend", enum: ["ssh", "grok"] }] },
      { name: "doctor", args: [{ name: "--profile", enum: ["shell", "gauntlet"] }] },
    ],
  };
  expect(parseSchema(runDoc)).toEqual({ version: "1", launch: "run", profiles: ["shell", "gauntlet"], backends: ["ssh", "grok"] });
  const upDoc = { version: "2", commands: [{ name: "up", args: [{ name: "--profile", enum: ["shell"] }, { name: "--backend", enum: ["grok"] }] }] };
  expect(parseSchema(upDoc)).toEqual({ version: "2", launch: "up", profiles: ["shell"], backends: ["grok"] });
  // Both present: the run form wins (has("run") is checked first), and a null command entry is skipped.
  const both = { version: "3", commands: [null, ...runDoc.commands, { name: "up", args: [{ name: "--profile", enum: ["x"] }, { name: "--backend", enum: ["y"] }] }] };
  expect(parseSchema(both)).toEqual({ version: "3", launch: "run", profiles: ["shell", "gauntlet"], backends: ["ssh", "grok"] });
  // A missing or non-string enum in either form is a named schema error, not a crash or a silent [].
  expect(() => parseSchema({ version: "1", commands: [{ name: "run", args: [{ name: "--backend", enum: ["ssh"] }] }] })).toThrow("sortie schema: doctor has no --profile enum");
  expect(() =>
    parseSchema({
      version: "1",
      commands: [
        { name: "run", args: [{ name: "--backend", enum: [1] }] },
        { name: "doctor", args: [{ name: "--profile", enum: ["shell"] }] },
      ],
    }),
  ).toThrow("sortie schema: run has no --backend enum");
  expect(() => parseSchema({ version: "1", commands: [{ name: "up", args: [{ name: "--profile", enum: ["shell"] }] }] })).toThrow("sortie schema: up has no --backend enum");
  // An empty enum offers no launchable profile/backend: fail at startup naming the enum, not in the form.
  expect(() =>
    parseSchema({
      version: "1",
      commands: [
        { name: "run", args: [{ name: "--backend", enum: ["ssh"] }] },
        { name: "doctor", args: [{ name: "--profile", enum: [] }] },
      ],
    }),
  ).toThrow("sortie schema: doctor has no --profile enum");
  expect(() => parseSchema({ version: "1", commands: [{ name: "up", args: [{ name: "--profile", enum: ["shell"] }, { name: "--backend", enum: [] }] }] })).toThrow(
    "sortie schema: up has no --backend enum",
  );
  // A blank member is read as absent by launch validation, so it would silently default the launch.
  expect(() =>
    parseSchema({
      version: "1",
      commands: [
        { name: "run", args: [{ name: "--backend", enum: ["ssh", ""] }] },
        { name: "doctor", args: [{ name: "--profile", enum: ["shell"] }] },
      ],
    }),
  ).toThrow("sortie schema: run has no --backend enum");
  // Launchability is the same rule at the schema boundary: a member launch `text()`
  // refuses outright (invisible character, past its 4096-grapheme ceiling) would be
  // offered as an option no launch can ever submit, and a space-padded member would
  // launch as its own backend beside the trimmed twin (`--backend= bench`).
  expect(() =>
    parseSchema({
      version: "1",
      commands: [
        { name: "run", args: [{ name: "--backend", enum: ["ssh"] }] },
        { name: "doctor", args: [{ name: "--profile", enum: ["sh\u200b"] }] },
      ],
    }),
  ).toThrow("sortie schema: doctor has no --profile enum");
  expect(() =>
    parseSchema({
      version: "1",
      commands: [
        { name: "run", args: [{ name: "--backend", enum: [" bench"] }] },
        { name: "doctor", args: [{ name: "--profile", enum: ["shell"] }] },
      ],
    }),
  ).toThrow("sortie schema: run has no --backend enum");
  expect(() =>
    parseSchema({
      version: "1",
      commands: [
        { name: "run", args: [{ name: "--backend", enum: ["ssh"] }] },
        { name: "doctor", args: [{ name: "--profile", enum: ["a".repeat(4097)] }] },
      ],
    }),
  ).toThrow("sortie schema: doctor has no --profile enum");
  // Two members that NFC-fold to one identity are one profile/backend twice: launch
  // resolves every spelling to the first, so the second could never name another kind.
  expect(() =>
    parseSchema({
      version: "1",
      commands: [
        { name: "run", args: [{ name: "--backend", enum: ["ssh"] }] },
        { name: "doctor", args: [{ name: "--profile", enum: ["caf\u00e9", "cafe\u0301"] }] },
      ],
    }),
  ).toThrow("sortie schema: doctor has no --profile enum");
  expect(() =>
    parseSchema({
      version: "1",
      commands: [
        { name: "run", args: [{ name: "--backend", enum: ["ssh", "ssh"] }] },
        { name: "doctor", args: [{ name: "--profile", enum: ["shell"] }] },
      ],
    }),
  ).toThrow("sortie schema: run has no --backend enum");
});

test("sortieJSON returns an error result when the binary cannot be spawned", async () => {
  const r = await sortieJSON({ sortie: "/nonexistent/sortie-xyz-123" } as never, ["ls"]);
  // Unconditional: a conditional `if (!r.ok)` would silently pass if a future
  // change made a missing binary report success instead of spawn.
  expect(r).toEqual({ ok: false, kind: "spawn", message: expect.stringContaining("/nonexistent/sortie-xyz-123"), exitCode: -1 });
});

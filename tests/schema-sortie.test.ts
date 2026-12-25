import { expect, test } from "bun:test";
import { parseSchema, sortieJSON } from "../src/sortie.ts";

test("parseSchema rejects a malformed document with a schema error", () => {
  expect(() => parseSchema(null)).toThrow("sortie schema: no version");
  expect(() => parseSchema({ version: "1", commands: {} })).toThrow("sortie schema: no run command");
  // A sortie whose JSON changed must fail at startup with a named error, not with a
  // TypeError.
  for (const bad of [undefined, "1", 42, [], { commands: [] }, { version: 1, commands: [] }, { version: null }]) {
    expect(() => parseSchema(bad)).toThrow("sortie schema: no version");
  }
  expect(() => parseSchema({ version: "1", commands: "run" })).toThrow("sortie schema: no run command");
  expect(() => parseSchema({ version: "1", commands: [{ name: "doctor" }] })).toThrow("sortie schema: no run command");
  // The same when `args` is no array, where `.find` would throw.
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

test("parseSchema reads run and rejects pre-run schemas and malformed enums", () => {
  const runDoc = {
    version: "1",
    commands: [
      { name: "run", args: [{ name: "--backend", enum: ["ssh", "grok"] }] },
      { name: "doctor", args: [{ name: "--profile", enum: ["shell", "gauntlet"] }] },
    ],
  };
  expect(parseSchema(runDoc)).toEqual({ version: "1", profiles: ["shell", "gauntlet"], backends: ["ssh", "grok"] });
  const upDoc = { version: "2", commands: [{ name: "up", args: [{ name: "--profile", enum: ["shell"] }, { name: "--backend", enum: ["grok"] }] }] };
  expect(() => parseSchema(upDoc)).toThrow("sortie schema: no run command");
  // A null entry among the commands is skipped.
  const withNull = { version: "3", commands: [null, ...runDoc.commands] };
  expect(parseSchema(withNull)).toEqual({ version: "3", profiles: ["shell", "gauntlet"], backends: ["ssh", "grok"] });
  // A missing enum, or one that is no list of strings, is named.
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
  // An empty enum offers nothing to launch: fail at startup, not in the form.
  expect(() =>
    parseSchema({
      version: "1",
      commands: [
        { name: "run", args: [{ name: "--backend", enum: ["ssh"] }] },
        { name: "doctor", args: [{ name: "--profile", enum: [] }] },
      ],
    }),
  ).toThrow("sortie schema: doctor has no --profile enum");
  // Launch validation reads a blank value as absent, so it would launch the default instead.
  expect(() =>
    parseSchema({
      version: "1",
      commands: [
        { name: "run", args: [{ name: "--backend", enum: ["ssh", ""] }] },
        { name: "doctor", args: [{ name: "--profile", enum: ["shell"] }] },
      ],
    }),
  ).toThrow("sortie schema: run has no --backend enum");
  // What `text()` in the launch refuses (an invisible character, more than 4096
  // graphemes) would be an option that nobody can launch, and a member with a space
  // would be launched as a backend of its own (`--backend= bench`).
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
  // Two members with one NFC form are one profile twice: a launch takes the first for
  // both.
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
  // Checked without `if (!r.ok)`, which would pass when a missing binary
  // reports success.
  expect(r).toEqual({ ok: false, kind: "spawn", message: expect.stringContaining("/nonexistent/sortie-xyz-123"), exitCode: -1 });
});

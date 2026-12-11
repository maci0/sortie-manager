import { expect, test } from "bun:test";
import { launchArgv } from "../src/launch.ts";

const schema = { version: "0.15.1", profiles: ["gauntlet", "k0s", "shell"], backends: ["agy", "grok", "provider", "ssh"] };
const dir = import.meta.dir;

test("a full spec becomes one argv element per value", () => {
  const { argv, cwd } = launchArgv(
    { dir, backend: "ssh", host: "me@box:22", profile: "k0s", envFile: import.meta.path, keep: true, message: "x; rm -rf /", args: ["--labels", "a=b c"] },
    schema,
  );
  expect(cwd).toBe(dir);
  expect(argv).toEqual(["up", "--backend=ssh", "--host=me@box:22", "--profile=k0s", `--env-file=${import.meta.path}`, "--message=x; rm -rf /", "--keep", "--", "--labels", "a=b c"]);
});

test("unknown enum values, relative paths and cross-backend fields are refused", () => {
  expect(() => launchArgv({ dir, profile: "nope" }, schema)).toThrow("profile must be one of");
  expect(() => launchArgv({ dir, backend: "aws" }, schema)).toThrow("backend must be one of");
  expect(() => launchArgv({ dir: "relative" }, schema)).toThrow("absolute");
  expect(() => launchArgv({ dir: "/nonexistent-sortie-manager" }, schema)).toThrow("does not exist");
  expect(() => launchArgv({ dir, backend: "grok", host: "box" }, schema)).toThrow("ssh backend only");
  expect(() => launchArgv({ dir, backend: "ssh" }, schema)).toThrow("needs a host");
  expect(() => launchArgv({ dir, backend: "provider", provider: "Bad Name" }, schema)).toThrow("lowercase");
  expect(() => launchArgv({ dir, profile: "shell", profileFile: import.meta.path }, schema)).toThrow("not both");
  expect(() => launchArgv({ dir, message: "a\u001bb" }, schema)).toThrow("control characters");
  expect(() => launchArgv({ dir, args: "not a list" }, schema)).toThrow("list");
  expect(() => launchArgv(null, schema)).toThrow("JSON object");
});

test("a minimal spec is just up", () => {
  expect(launchArgv({ dir }, schema).argv).toEqual(["up"]);
});

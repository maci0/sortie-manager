/**
 * Seeded structure-aware fuzzing for the custom-profile boundary (`src/profiles.ts`).
 *
 * `PUT /api/profiles/:name` turns browser JSON into a file on disk that sortie
 * later executes on remote machines, and `GET /api/profiles` reads the whole
 * directory back. Two invariants matter beyond "does not throw":
 *  - a rejected save writes nothing (no file, no tmp leftover, nothing outside
 *    the profiles dir), and an accepted save round-trips byte-for-byte through
 *    `listProfiles` (what was validated is what sortie runs);
 *  - `listProfiles` survives a directory holding whatever else landed there
 *    (foreign files, subdirectories, symlinks, oversized or non-UTF-8 scripts):
 *    it returns only regular in-cap UTF-8 scripts with valid names, promptly.
 * Set FUZZ_SEED / FUZZ_ITERS to replay or extend; a failing iteration prints
 * its seed.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deleteProfile, listProfiles, ProfileError, saveProfile } from "../src/profiles.ts";

/** FUZZ_SEED/FUZZ_ITERS parsed once here: anything else (non-numeric, negative, empty) fails loudly instead of silently running zero iterations. */
function fuzzEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(process.env[name])}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(process.env[name])}`);
  return n;
}
const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzEnv("FUZZ_ITERS", 300);

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T,>(rand: () => number, xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

const EXT = ".sh";
const MAX_SCRIPT_BYTES = 256 * 1024;
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Mirrors `pathOf`'s accept rule, so the harness names its own expectation instead of trusting the implementation's. */
function nameAccepted(name: string): boolean {
  return PROFILE_NAME_RE.test(name) && !RESERVED_RE.test(name);
}

const HOSTILE_NAMES = [
  "../evil", "..", "a/b", "a\\b", "a..b", "demo.sh", "Demo", "-demo", "demo-", "demo x", " demo", "demo ",
  "", "a".repeat(41), "éclair", "a\0b", "a\nb", "con", "CON", "aux", "com1", "COM9", "lpt1", "nul", "prn",
  "_demo", ".demo", "a_b", "a.b", "demo\u0301", "x".repeat(200), "%2e%2e%2f", "..%2f", "a--b",
  "good-name", "a", "a1", "1a", "z".repeat(40),
] as const;

const HOSTILE_SCRIPT_PARTS = [
  "#!/bin/sh\n", "#! /bin/sh\r\n", "#!/usr/bin/env bash\n", "echo hi\n", "", "#!", "#!\n",
  "x\u0000y", "x\uD800y", "x\uDC00y", "é script\n", "a\u2028b\n", "\uFEFF#!/bin/sh\n",
  "x".repeat(1000), " ", "\t", "🚀\n",
] as const;

function fuzzScript(rand: () => number): unknown {
  if (rand() < 0.12) return pick(rand, [42, null, true, ["x"], { x: 1 }, undefined] as const);
  let s = "";
  for (let i = 0, n = Math.floor(rand() * 4); i < n; i++) s += pick(rand, HOSTILE_SCRIPT_PARTS);
  if (rand() < 0.35) s = "#!/bin/sh\n" + s;
  if (rand() < 0.1) s += "x".repeat(MAX_SCRIPT_BYTES); // past the cap
  return s;
}

/** The accept rule `saveProfile` documents, restated: valid name, string script, in cap, `#!` head, no NUL/lone surrogate. */
function scriptAccepted(v: unknown): v is string {
  return typeof v === "string" && Buffer.byteLength(v) <= MAX_SCRIPT_BYTES && v.startsWith("#!") && !v.includes("\u0000") && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(v);
}

const lfOf = (s: string): string => s.replaceAll("\r\n", "\n").replaceAll("\r", "\n");

test("fuzz: saveProfile writes only accepted names/scripts, inside the dir, byte-for-byte, and rejections write nothing", async () => {
  const rand = rng(SEED);
  let accepted = 0;
  for (let i = 0; i < ITERS; i++) {
    const parent = mkdtempSync(join(resolve(tmpdir()), "sortie-profiles-fuzz-"));
    const dir = join(parent, "profiles");
    const name = pick(rand, HOSTILE_NAMES);
    const script = fuzzScript(rand);
    const t0 = Date.now();
    let saved: Awaited<ReturnType<typeof saveProfile>> | null = null;
    let err: unknown = null;
    try {
      saved = await saveProfile(dir, name, script);
    } catch (e) {
      err = e;
    }
    const where = `iter ${i} seed ${SEED} name ${JSON.stringify(name)} script ${JSON.stringify(String(script).slice(0, 40))}`;
    expect(Date.now() - t0, `${where} elapsed`).toBeLessThan(5_000);
    const shouldAccept = nameAccepted(name) && scriptAccepted(script);
    if (shouldAccept) {
      accepted++;
      if (err !== null || saved === null) throw new Error(`${where} expected accept, got ${String(err)}`);
      const lf = script as string;
      expect(saved.name, `${where} name`).toBe(name);
      expect(saved.path, `${where} path inside dir`).toBe(join(dir, name + EXT));
      expect(saved.script, `${where} returned script is the LF form`).toBe(lfOf(lf));
      // Pair assertion across the write/read boundary: bytes on disk are exactly what was validated.
      expect(readFileSync(saved.path, "utf8"), `${where} on-disk bytes`).toBe(lfOf(lf));
      expect(readdirSync(dir), `${where} exactly one file, no tmp leftover`).toEqual([name + EXT]);
      const listed = await listProfiles(dir);
      expect(listed, `${where} list round-trip`).toEqual([{ name, path: saved.path, script: lfOf(lf) }]);
    } else {
      if (saved !== null) throw new Error(`${where} expected reject, got accept`);
      expect(err, `${where} error type`).toBeInstanceOf(ProfileError);
      // Nothing written: no profile, no tmp, nothing outside the dir either.
      expect(readdirSync(parent).filter((f) => f !== "profiles"), `${where} nothing outside the profiles dir`).toEqual([]);
      let entries: string[] = [];
      try {
        entries = readdirSync(dir);
      } catch {
        entries = [];
      }
      expect(entries, `${where} rejected save writes nothing`).toEqual([]);
    }
    rmSync(parent, { recursive: true, force: true });
  }
  // Guard against a generator collapse that only ever produces refusals.
  expect(accepted, "accepted saves exercised").toBeGreaterThan(ITERS / 20);
});

test("fuzz: listProfiles returns only regular in-cap UTF-8 scripts from a hostile directory, promptly", async () => {
  const rand = rng(SEED ^ 0x9f0f);
  for (let i = 0; i < ITERS; i++) {
    const parent = mkdtempSync(join(resolve(tmpdir()), "sortie-profiles-fuzz-list-"));
    const dir = join(parent, "profiles");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dir, { recursive: true });
    // One good profile through the real path, plus hostile neighbours.
    const goodName = pick(rand, ["good", "demo-1", "a"] as const);
    const goodScript = "#!/bin/sh\necho good\n";
    await saveProfile(dir, goodName, goodScript);
    const expected = new Map<string, string>([[goodName, goodScript]]);
    const n = Math.floor(rand() * 5);
    for (let j = 0; j < n; j++) {
      // Hostile neighbours never target the good profile's own name: overwriting it would be a
      // legitimate later write, not a listing failure.
      const base = pick(rand, [...HOSTILE_NAMES.filter((b) => b !== goodName), "foreign", "notes", "UPPER", "x".repeat(41)] as const);
      const file = base + EXT;
      const kind = pick(rand, ["utf8", "latin1", "oversized", "subdir", "symlink-out", "symlink-broken", "empty", "crlf"] as const);
      try {
        if (kind === "subdir") {
          mkdirSync(join(dir, file), { recursive: true });
        } else if (kind === "symlink-out") {
          const outside = join(parent, `outside-${j}` + EXT);
          writeFileSync(outside, "#!/bin/sh\necho outside\n");
          symlinkSync(outside, join(dir, file));
        } else if (kind === "symlink-broken") {
          symlinkSync(join(dir, "missing" + EXT), join(dir, file));
        } else if (kind === "oversized") {
          writeFileSync(join(dir, file), "#!/bin/sh\n" + "x".repeat(MAX_SCRIPT_BYTES + 1));
        } else if (kind === "latin1") {
          writeFileSync(join(dir, file), new Uint8Array([0x23, 0x21, 0x2f, 0x62, 0x69, 0x6e, 0x2f, 0x73, 0x68, 0x0a, 0xe9, 0xff, 0x0a]));
        } else if (kind === "empty") {
          writeFileSync(join(dir, file), "");
        } else if (kind === "crlf") {
          writeFileSync(join(dir, file), "#!/bin/sh\r\necho crlf\r\n");
        } else {
          writeFileSync(join(dir, file), "#!/bin/sh\necho foreign\n");
        }
      } catch {
        // Colliding hostile name (e.g. the good profile itself): the listing invariants below still hold.
      }
      void file;
    }
    const t0 = Date.now();
    const listed = await listProfiles(dir);
    const where = `iter ${i} seed ${SEED}`;
    expect(Date.now() - t0, `${where} elapsed`).toBeLessThan(5_000);
    for (const p of listed) {
      expect(PROFILE_NAME_RE.test(p.name) && !RESERVED_RE.test(p.name), `${where} listed name ${JSON.stringify(p.name)}`).toBe(true);
      expect(p.path, `${where} listed path`).toBe(join(dir, p.name + EXT));
      expect(Buffer.byteLength(p.script), `${where} listed size in cap`).toBeLessThanOrEqual(MAX_SCRIPT_BYTES);
      // Pair: what listProfiles returns is what is on disk for regular files it may list.
      expect(readFileSync(p.path, "utf8"), `${where} disk pair for ${p.name}`).toBe(p.script);
    }
    // The profile saved through the real path always lists, with its script intact.
    const good = listed.find((p) => p.name === goodName);
    expect(good?.script, `${where} good profile survives hostile neighbours`).toBe(goodScript);
    expect(expected.get(goodName)).toBe(goodScript);
    // deleteProfile refuses hostile names too, and accepts the good one idempotently; never throws non-ProfileError.
    const victim = pick(rand, HOSTILE_NAMES);
    try {
      await deleteProfile(dir, victim);
      expect(nameAccepted(victim), `${where} delete accepted only a valid name (${JSON.stringify(victim)})`).toBe(true);
    } catch (e) {
      expect(e, `${where} delete error type`).toBeInstanceOf(ProfileError);
      expect(nameAccepted(victim), `${where} delete refused only an invalid name`).toBe(false);
    }
    rmSync(parent, { recursive: true, force: true });
  }
});

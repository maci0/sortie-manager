import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { verifyMachO } from "../scripts/macho.ts";

const PAGE = 4096;
const CODE = PAGE * 2 + 100; // the last page is partial
const JIT = "<plist><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>";
const sha256 = (bytes: Uint8Array): Buffer => createHash("sha256").update(bytes).digest();

/** A minimal signed arm64 executable: header, one LC_CODE_SIGNATURE, padding, signature. */
function signed({ flags = 0x2, entitlements = "" } = {}): Buffer {
  const code = Buffer.alloc(CODE, 7);
  [0xfeedfacf, 0x0100000c, 0, 2, 1, 16, 0, 0].forEach((word, i) => code.writeUInt32LE(word, i * 4));
  const special = entitlements === "" ? 0 : 5;
  const ident = Buffer.from("a.out\0");
  const hashes = 44 + ident.length + special * 32;
  const pages = Math.ceil(CODE / PAGE);
  const cd = Buffer.alloc(hashes + pages * 32);
  [0xfade0c02, cd.length, 0x20400, flags, hashes, 44, special, pages, CODE].forEach((word, i) => cd.writeUInt32BE(word, i * 4));
  cd.set([32, 2, 0, Math.log2(PAGE)], 36);
  cd.set(ident, 44);
  const blob = Buffer.concat([Buffer.alloc(8), Buffer.from(entitlements)]);
  blob.writeUInt32BE(0xfade7171, 0);
  blob.writeUInt32BE(blob.length, 4);
  if (special) cd.set(sha256(blob), hashes - 5 * 32);
  const parts: [number, Buffer][] = special ? [[0, cd], [5, blob]] : [[0, cd]];
  const head = Buffer.alloc(12 + parts.length * 8);
  const size = head.length + parts.reduce((n, [, part]) => n + part.length, 0);
  [0xfade0cc0, size, parts.length].forEach((word, i) => head.writeUInt32BE(word, i * 4));
  let at = head.length;
  parts.forEach(([slot, part], i) => {
    head.writeUInt32BE(slot, 12 + i * 8);
    head.writeUInt32BE(at, 16 + i * 8);
    at += part.length;
  });
  [0x1d, 16, CODE, size].forEach((word, i) => code.writeUInt32LE(word, 32 + i * 4));
  for (let i = 0; i < pages; i++) cd.set(sha256(code.subarray(i * PAGE, (i + 1) * PAGE)), hashes + i * 32);
  return Buffer.concat([code, head, ...parts.map(([, part]) => part)]);
}

/** `signed()` with one little-endian header word replaced. */
function withWord(offset: number, value: number): Buffer {
  const file = signed();
  file.writeUInt32LE(value, offset);
  return file;
}

test("a signed arm64 executable verifies, and its signature is described", () => {
  expect(verifyMachO(signed())).toEqual({ identifier: "a.out", adhoc: true, hardenedRuntime: false, pages: 3 });
  expect(verifyMachO(signed({ flags: 0x10000, entitlements: JIT }))).toEqual({ identifier: "a.out", adhoc: false, hardenedRuntime: true, pages: 3 });
});

test("a file that an arm64 Mac would refuse is refused with the reason", () => {
  expect(() => verifyMachO(new Uint8Array(8))).toThrow("header lies outside the file");
  expect(() => verifyMachO(Buffer.from("\x7fELF".padEnd(64, "\0")))).toThrow("not a thin 64-bit file");
  expect(() => verifyMachO(withWord(4, 0x01000007))).toThrow("not arm64");
  expect(() => verifyMachO(withWord(12, 6))).toThrow("not an executable");
  expect(() => verifyMachO(withWord(32, 0x2))).toThrow("unsigned");
  expect(() => verifyMachO(withWord(36, 0))).toThrow("load command is too short");
  expect(() => verifyMachO(withWord(40, CODE * 9))).toThrow("signature lies outside the file");
  expect(() => verifyMachO(signed().subarray(0, -1))).toThrow("signature lies outside the file");
  // One changed byte in any page, the partial last one included.
  for (const [at, page] of [[200, 0], [PAGE + 1, 1], [CODE - 1, 2]] as const) {
    const file = signed();
    file[at] = 8;
    expect(() => verifyMachO(file)).toThrow(`page ${page} does not match its hash`);
  }
});

test("the hardened runtime needs the JIT entitlement, and an entitlement needs its hash", () => {
  expect(() => verifyMachO(signed({ flags: 0x10000 }))).toThrow("without the allow-jit entitlement");
  const file = signed({ entitlements: JIT });
  file[file.length - 1] = 0;
  expect(() => verifyMachO(file)).toThrow("signature part 5 does not match its hash");
});

test("compile refuses a target it cannot build", () => {
  for (const arg of ["--target", "--target=bun-windows-x64", "--targt=bun-darwin-arm64"]) {
    const r = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "..", "scripts", "compile.ts"), arg], { timeout: 60_000 });
    expect(r.exitCode, arg).toBe(2);
    expect(r.stderr.toString(), arg).toContain("--target");
  }
});

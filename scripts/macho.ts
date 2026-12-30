/**
 * Checks a macOS executable without a Mac: thin arm64 Mach-O with an embedded signature whose
 * hashes match the file. An arm64 Mac kills a program that fails any of these at exec or on the
 * first page it reads. Layouts: `<mach-o/loader.h>`, `<kern/cs_blobs.h>`.
 */
import { createHash } from "node:crypto";

const MH_MAGIC_64 = 0xfeedfacf;
const CPU_TYPE_ARM64 = 0x0100000c;
const MH_EXECUTE = 2;
const LC_CODE_SIGNATURE = 0x1d;
const CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0;
const CSMAGIC_CODEDIRECTORY = 0xfade0c02;
const CS_ADHOC = 0x2;
const CS_RUNTIME = 0x10000;
const CS_HASHTYPE_SHA256 = 2;
const SLOT_CODEDIRECTORY = 0;
const SLOT_ENTITLEMENTS = 5;
/** Index types from here on are alternate code directories and the CMS blob, which have no special slot. */
const SLOT_ALTERNATES = 0x1000;

export interface MachOSignature {
  identifier: string;
  adhoc: boolean;
  hardenedRuntime: boolean;
  pages: number;
}

/** The verified signature of `file`; throws an `Error` naming the first check that fails. */
export function verifyMachO(file: Uint8Array): MachOSignature {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const need = (ok: boolean, why: string): void => {
    if (!ok) throw new Error(`Mach-O: ${why}`);
  };
  const span = (from: number, length: number, what: string): Uint8Array => {
    need(from >= 0 && length >= 0 && from + length <= file.length, `${what} lies outside the file`);
    return file.subarray(from, from + length);
  };
  const sha256 = (bytes: Uint8Array): Buffer => createHash("sha256").update(bytes).digest();

  span(0, 32, "header");
  need(view.getUint32(0, true) === MH_MAGIC_64, "not a thin 64-bit file");
  need(view.getUint32(4, true) === CPU_TYPE_ARM64, "not arm64");
  need(view.getUint32(12, true) === MH_EXECUTE, "not an executable");
  const commands = view.getUint32(16, true);
  let signature: { offset: number; size: number } | null = null;
  for (let i = 0, at = 32; i < commands; i++) {
    span(at, 8, "load command");
    const size = view.getUint32(at + 4, true);
    need(size >= 8, "load command is too short");
    if (view.getUint32(at, true) === LC_CODE_SIGNATURE) {
      span(at, 16, "signature command");
      signature = { offset: view.getUint32(at + 8, true), size: view.getUint32(at + 12, true) };
    }
    at += size;
  }
  if (signature === null) throw new Error("Mach-O: unsigned");

  const base = signature.offset;
  span(base, signature.size, "signature");
  need(signature.size >= 12 && view.getUint32(base) === CSMAGIC_EMBEDDED_SIGNATURE, "no embedded signature");
  const blobs = new Map<number, number>();
  for (let i = 0; i < view.getUint32(base + 8); i++) {
    span(base + 12 + i * 8, 8, "signature index");
    blobs.set(view.getUint32(base + 12 + i * 8), base + view.getUint32(base + 16 + i * 8));
  }
  const cd = blobs.get(SLOT_CODEDIRECTORY);
  if (cd === undefined) throw new Error("Mach-O: no code directory");
  span(cd, 44, "code directory");
  need(view.getUint32(cd) === CSMAGIC_CODEDIRECTORY, "no code directory");
  const flags = view.getUint32(cd + 12);
  const hashes = cd + view.getUint32(cd + 16);
  const pages = view.getUint32(cd + 28);
  const codeLimit = view.getUint32(cd + 32);
  const pageSize = 2 ** view.getUint8(cd + 39);
  need(view.getUint8(cd + 37) === CS_HASHTYPE_SHA256 && view.getUint8(cd + 36) === 32, "code directory is not SHA-256");
  need(codeLimit === signature.offset, "signature does not cover the whole program");
  need(pages === Math.ceil(codeLimit / pageSize), "wrong number of page hashes");
  span(hashes, pages * 32, "page hashes");
  for (let i = 0; i < pages; i++) {
    const page = file.subarray(i * pageSize, Math.min((i + 1) * pageSize, codeLimit));
    need(sha256(page).equals(file.subarray(hashes + i * 32, hashes + (i + 1) * 32)), `page ${i} does not match its hash`);
  }

  // Special slots count down from the page hashes: slot n is n places before the first page.
  const special = view.getUint32(cd + 24);
  for (const [slot, at] of blobs) {
    if (slot === SLOT_CODEDIRECTORY || slot >= SLOT_ALTERNATES) continue;
    need(slot <= special, `signature part ${slot} has no hash`);
    span(at, 8, `signature part ${slot}`);
    const blob = span(at, view.getUint32(at + 4), `signature part ${slot}`);
    need(sha256(blob).equals(span(hashes - slot * 32, 32, "special hashes")), `signature part ${slot} does not match its hash`);
  }

  // Under the hardened runtime JavaScriptCore cannot map JIT memory without this entitlement.
  const hardenedRuntime = (flags & CS_RUNTIME) !== 0;
  const entitlements = blobs.get(SLOT_ENTITLEMENTS);
  const granted = entitlements === undefined ? "" : new TextDecoder().decode(span(entitlements, view.getUint32(entitlements + 4), "entitlements"));
  need(!hardenedRuntime || /<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\s*\/>/.test(granted), "hardened runtime without the allow-jit entitlement");

  const ident = cd + view.getUint32(cd + 20);
  const end = file.indexOf(0, ident);
  need(end > ident, "no identifier");
  return { identifier: new TextDecoder().decode(file.subarray(ident, end)), adhoc: (flags & CS_ADHOC) !== 0, hardenedRuntime, pages };
}

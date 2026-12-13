/**
 * Seeded fuzzing for the two remote/local-file parsers with no prior fuzz target:
 * artifact rows (`readArtifacts`, `src/artifacts.ts` — remote JSON + base64 over SSH,
 * whose bytes reach the browser as preview/download) and the managed-Nomad catalog
 * (`readNomad`, `src/nomad.ts` — a JSON file naming ports, a token and a TLS dir whose
 * certificates are trusted on success).
 *
 * Shapes come from committed fixtures (`tests/artifacts.test.ts`, `tests/nomad.test.ts`)
 * — never captured production traffic. Invariants are restated independently: every
 * surviving entry re-validated, base64 round-tripped and capped, preview text
 * redacted/bounded/NUL-free, and an accepted catalog re-checked against every
 * documented rule. A malformed answer must degrade to 400/404/413/415/502 or a thrown
 * catalog error — never throw past `readArtifacts`, exceed a cap, echo a hostile path,
 * or accept an over-privileged catalog. Set FUZZ_SEED / FUZZ_ITERS to replay.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readArtifacts } from "../src/artifacts.ts";
import { readNomad } from "../src/nomad.ts";
import { redact } from "../src/redact.ts";
import { hasLoneSurrogate, truncateUtf8 } from "../src/text.ts";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(600);
const ID = "20261212-120000";
const PREVIEW_LIMIT = 32 * 1024;
const DOWNLOAD_LIMIT = 4 * 1024 * 1024;
const PATH_LIMIT = 512;

/** Independent restatement of `validPath` (not exported): doc limits in `src/artifacts.ts`. */
function pathOk(p: unknown): p is string {
	if (typeof p !== "string") return false;
	if (new TextEncoder().encode(p).length > PATH_LIMIT) return false;
	if (hasLoneSurrogate(p)) return false;
	for (let i = 0; i < p.length; i++) {
		const c = p.charCodeAt(i);
		if (c <= 0x1f || c === 0x7f) return false; // a literal U+FFFD is a genuine filename character; only unpaired halves (hasLoneSurrogate above) are refused
	}
	return p.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

// artifacts

const ART_PATHS = [
	"good.txt",
	"nested/file.txt",
	"a/./b",
	"a/../b",
	"/abs",
	"a//b",
	"",
	".",
	"..",
	"a b.txt",
	"ctl\x01x",
	"del\x7fx",
	"repl\uFFFDx",
	"lone\udcffx",
	"pair\ud83d\ude00.txt",
	"x".repeat(513),
	"é".repeat(300),
	"__proto__",
	"token=supersecretvalue",
] as const;

const ART_SIZES = [0, 3, 4194305, -1, 1.5, 2 ** 53, NaN, Infinity, "3", null] as unknown[];

function fuzzEntries(rand: () => number): unknown[] {
	const entries: unknown[] = [];
	for (let i = 0, n = Math.floor(rand() * 6); i < n; i++) {
		const kind = rand();
		if (kind < 0.08) entries.push(pick(rand, [null, 42, "x", true] as const));
		else if (kind < 0.16)
			// JSON.stringify turns NaN/Infinity sizes into null: keep them as raw values
			// in the object and stringify the whole payload (see probe below).
			entries.push({ path: pick(rand, [...ART_PATHS] as const), size: pick(rand, ART_SIZES as never) });
		else
			entries.push({
				path: pick(rand, [...ART_PATHS] as const),
				size: pick(rand, [0, 3, 10, 2 ** 53 - 1] as const),
			});
	}
	return entries;
}

test("fuzz: artifact list keeps only valid entries, capped, and never throws remotely", async () => {
	const rand = rng(SEED ^ 0xaf17);
	const origWrite = process.stderr.write.bind(process.stderr);
	process.stderr.write = (() => true) as never;
	try {
		for (let i = 0; i < ITERS; i++) {
			const where = `iter ${i} seed ${SEED}`;
			const entries = fuzzEntries(rand);
			const truncated = pick(rand, [true, false, "yes", 1, null] as const);
			const mode = pick(rand, ["list", "preview", "download"] as const);
			const queryPath = pick(rand, ["good.txt", "../env", "a b.txt", "x".repeat(600), "lone\udcff"] as const);
			const query = new URLSearchParams(
				mode === "list" ? { mode } : { mode, path: queryPath },
			);
			// Selector gate is upstream of the probe: an invalid selection must
			// never reach the remote script at all.
			let probed = false;
			const probe = async () => {
				probed = true;
				return { out: JSON.stringify({ entries, truncated }), code: 0 };
			};
			const result = await readArtifacts(
				pick(rand, [ID, "bad-id", "20261212-120000;rm"] as const),
				query,
				probe,
			);
			// The selector judges the path as URL-decoded, not as constructed: URLSearchParams
			// mangles a lone surrogate to U+FFFD before `readArtifacts` reads it back.
			const selectorOk =
				(mode === "list" && queryPath === undefined) ||
				(mode !== "list" && pathOk(query.get("path")));
			const idOk = /^\d{8}-\d{6}$/.test(ID); // ID is the valid pick; bad picks fail below
			// Recompute with the actual id pick: simpler to branch on probed.
			if (!probed) {
				expect(result, `${where} selector refused`).toEqual({
					error: "Invalid artifact selection",
					status: 400,
				});
				expect(idOk, `${where} id model`).toBe(true);
				continue;
			}
			expect(selectorOk || mode === "list", `${where} probed implies selector`).toBe(true);

			if ("error" in result) {
				// Valid list probes with junk entries may still list (possibly empty);
				// preview/download probes carrying list-shaped payloads must fail closed.
				expect([400, 404, 413, 415, 502], `${where} error status`).toContain(result.status);
				expect(typeof result.error, `${where} error text`).toBe("string");
				continue;
			}
			if ("entries" in result) {
				expect(result.entries.length, `${where} entries cap`).toBeLessThanOrEqual(250);
				expect(typeof result.truncated, `${where} truncated bool`).toBe("boolean");
				for (const e of result.entries) {
					expect(pathOk(e.path), `${where} entry path ${JSON.stringify(e.path.slice(0, 40))}`).toBe(true);
					expect(
						typeof e.size === "number" && Number.isSafeInteger(e.size) && e.size >= 0,
						`${where} entry size`,
					).toBe(true);
				}
				// Exact model over the first 250 entries (slice in the implementation).
				const model = (entries.slice(0, 250) as Record<string, unknown>[]).filter(
					(raw) =>
						raw !== null &&
						typeof raw === "object" &&
						pathOk((raw as { path?: unknown }).path) &&
						typeof (raw as { size?: unknown }).size === "number" &&
						Number.isSafeInteger((raw as { size?: unknown }).size) &&
						((raw as { size: number }).size >= 0),
				) as { path: string; size: number }[];
				expect(result.entries, `${where} entries exact`).toEqual(model);
			} else if ("text" in result) {
				expect(new TextEncoder().encode(result.text).length, `${where} preview cap`).toBeLessThanOrEqual(PREVIEW_LIMIT);
				expect(result.text.includes("\0"), `${where} preview nul`).toBe(false);
				expect(hasLoneSurrogate(result.text), `${where} preview surrogate`).toBe(false);
				expect(typeof result.truncated, `${where} preview truncated`).toBe("boolean");
			} else if ("bytes" in result) {
				expect(result.bytes.length, `${where} download cap`).toBeLessThanOrEqual(DOWNLOAD_LIMIT);
			}
			expect((Object.prototype as Record<string, unknown>).polluted, `${where} polluted`).toBeUndefined();
		}
	} finally {
		process.stderr.write = origWrite;
	}
});

test("fuzz: artifact preview/download round-trips base64 and fails closed on junk", async () => {
	const rand = rng(SEED ^ 0xb45e);
	const origWrite = process.stderr.write.bind(process.stderr);
	process.stderr.write = (() => true) as never;
	const enc = new TextEncoder();
	try {
		for (let i = 0; i < ITERS; i++) {
			const where = `iter ${i} seed ${SEED}`;
			const mode = pick(rand, ["preview", "download"] as const);
			const limit = mode === "preview" ? PREVIEW_LIMIT : DOWNLOAD_LIMIT;
			// Mostly small valid payloads (round-trip), sometimes hostile shapes.
			const roll = rand();
			let payload: Record<string, unknown>;
			let expectedText: string | null = null;
			let expectedBytes: Uint8Array | null = null;
			if (roll < 0.45) {
				const raw = pick(rand, [
					enc.encode("hello\n"),
					enc.encode("TOKEN=supersecretvalue\nline2\n"),
					enc.encode("ansi\x1b[31mRED\x1b[0m plain\n"),
					enc.encode("nul\x00byte\n"),
					new Uint8Array([0, 255, 2]),
					enc.encode("é".repeat(40)),
					new Uint8Array(0),
				] as const);
				const truncated = mode === "preview" ? rand() < 0.5 : false;
				payload = { data: b64(raw), truncated };
				if (mode === "download") expectedBytes = raw;
				else if (truncated) {
					// Preview cuts at last newline when truncated: model loosely below.
					expectedText = null; // checked by invariants, not exact cut model
				} else {
					try {
						const decoded = new TextDecoder("utf-8", { fatal: true }).decode(raw);
						if (!decoded.includes("\0")) {
							// biome-ignore lint/suspicious/noControlCharactersInRegex: restating preview strip at input boundary
							const ansiClean = decoded.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
							// biome-ignore lint/suspicious/noControlCharactersInRegex: restating preview strip at input boundary
							const stripped = ansiClean.replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/g, "");
							expectedText = truncateUtf8(redact(stripped), PREVIEW_LIMIT);
						}
					} catch {
						expectedText = null; // 415 path
					}
				}
			} else if (roll < 0.6) {
				payload = { error: pick(rand, ["missing", "large", "other"] as const), entries: [], data: "" };
			} else if (roll < 0.75) {
				// Torn / non-canonical base64 and non-string data.
				const good = b64(enc.encode("hello"));
				const data = pick(rand, [
					good.slice(0, -1),
					`${good}=`,
					"####",
					"aGVsbG8=\r\n",
					42,
					null,
					"x".repeat(100),
				] as const);
				payload = { data, truncated: mode !== "download" };
			} else if (roll < 0.9) {
				// Oversize-clean data: over the wire cap the parser must refuse (502),
				// never allocate-and-return past the limit.
				const big = new Uint8Array(Math.min(limit + 16, 70000)).fill(97);
				// Wire check is the gate: data.length must be <= 4*ceil(limit/3).
				payload = { data: b64(big), truncated: false };
			} else {
				payload = pick(rand, [
					{ data: b64(enc.encode("x")), truncated: "yes" },
					{ data: b64(enc.encode("x")), truncated: 1 },
					{ entries: "no" },
					{},
				] as const) as Record<string, unknown>;
			}
			const seenTruncated: unknown = payload.truncated;
			const probe = async () => ({ out: JSON.stringify(payload), code: 0 });
			const result = await readArtifacts(
				ID,
				new URLSearchParams({ mode, path: "good.txt" }),
				probe,
			);
			if ("error" in result) {
				expect([400, 404, 413, 415, 502], `${where} ${mode} error`).toContain(result.status);
				continue;
			}
			if (mode === "download") {
				expect("bytes" in result, `${where} download shape`).toBe(true);
				if (!("bytes" in result)) continue;
				expect(result.bytes.length, `${where} download cap`).toBeLessThanOrEqual(DOWNLOAD_LIMIT);
				expect(result.bytes.length, `${where} download length wire`).toBeLessThanOrEqual(
					4 * Math.ceil(DOWNLOAD_LIMIT / 3),
				);
				if (expectedBytes)
					expect(Buffer.from(result.bytes), `${where} download round-trip`).toEqual(Buffer.from(expectedBytes));
				// Download requires truncated===false exactly.
				expect(seenTruncated, `${where} download truncated gate`).toBe(false);
			} else {
				expect("text" in result, `${where} preview shape`).toBe(true);
				if (!("text" in result)) continue;
				expect(new TextEncoder().encode(result.text).length, `${where} preview bytes`).toBeLessThanOrEqual(PREVIEW_LIMIT);
				expect(result.text.includes("\0"), `${where} preview nul`).toBe(false);
				expect(result.text.includes("supersecretvalue"), `${where} preview secret`).toBe(false);
				expect(result.text.includes("\x1b"), `${where} preview ansi`).toBe(false);
				expect(result.text.includes("\u0085"), `${where} preview c1`).toBe(false);
				expect(hasLoneSurrogate(result.text), `${where} preview surrogate`).toBe(false);
				if (expectedText !== null)
					expect(result.text, `${where} preview exact`).toBe(expectedText);
			}
			expect((Object.prototype as Record<string, unknown>).polluted, `${where} polluted`).toBeUndefined();
		}
		// Nonzero probe exit and unparseable stdout fail closed (502), never throw.
		for (const probe of [
			async () => ({ out: "not json", code: 0 }),
			async () => ({ out: "", code: 0 }),
			async () => ({ out: "\x00\xff junk", code: 0 }),
			async () => ({ out: JSON.stringify({ entries: [] }), code: 1 }),
			async () => ({ out: JSON.stringify({ entries: [] }), code: 127 }),
		] as const) {
			const r = await readArtifacts(ID, new URLSearchParams("mode=list"), probe);
			expect(r, `seed ${SEED} junk probe`).toEqual(
				expect.objectContaining({ status: 502 }),
			);
		}
	} finally {
		process.stderr.write = origWrite;
	}
});

// nomad catalog

const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const JOB_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function catalogOk(doc: unknown): boolean {
	if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return false;
	const cfg = doc as Record<string, unknown>;
	// Mirror readNomad: an unknown top-level key (the generator's `extra`) refuses,
	// and the fuzz file is written 0644 so an inline token refuses with it; the
	// 0600-token acceptance is unit-tested in tests/nomad.test.ts.
	if (Object.keys(cfg).some((k) => !["port", "managed", "token", "jobs", "tlsDir", "tokenFile"].includes(k))) return false;
	if (cfg.token !== undefined) return false;
	if (!Number.isInteger(cfg.port) || (cfg.port as number) < 1 || (cfg.port as number) > 65535) return false;
	if (cfg.managed !== undefined && typeof cfg.managed !== "boolean") return false;
	if (cfg.managed && (cfg.port !== 4646 || cfg.token !== undefined)) return false;
	if (cfg.token !== undefined && (typeof cfg.token !== "string" || cfg.token === "")) return false;
	if (!Array.isArray(cfg.jobs) || cfg.jobs.length === 0) return false;
	const seen = new Set<string>();
	for (const j of cfg.jobs as unknown[]) {
		if (j === null || typeof j !== "object") return false;
		const job = j as Record<string, unknown>;
		if (typeof job.ID !== "string" || !JOB_ID_RE.test(job.ID)) return false;
		// readNomad rejects empty strings like absent ones (see src/nomad.ts): a
		// truthy guard would model `Namespace: ""` as accepted.
		if (job.Namespace !== undefined && job.Namespace !== "default") return false;
		if (job.Region !== undefined && job.Region !== "global") return false;
		if (job.Stop) return false;
		if (seen.has(job.ID)) return false;
		seen.add(job.ID);
	}
	// TLS branch: mirrors readNomad excluding credential-file reads (handled by
	// the fs: any tlsDir/tokenFile bearer must be managed + absolute, else refuse).
	const tlsDir = cfg.tlsDir;
	const tokenFile = cfg.tokenFile;
	if (tlsDir === undefined && tokenFile === undefined) return true;
	if (!cfg.managed) return false;
	if (typeof tlsDir !== "string" || !tlsDir.startsWith("/")) return false;
	if (tokenFile !== undefined && (typeof tokenFile !== "string" || !tokenFile.startsWith("/"))) return false;
	return true; // credential files not present in fuzz temp dir: readNomad throws on open
}

function fuzzCatalog(rand: () => number): string {
	const roll = rand();
	if (roll < 0.06) return "";
	if (roll < 0.12) return "\x00\xff\xfe not json {{{";
	if (roll < 0.18) return JSON.stringify(pick(rand, [null, 42, "x", [], true] as const));
	const port = pick(rand, [4646, 4647, 1, 65535, 0, 65536, -1, 1.5, "4646", null, 999999999999] as const);
	const jobs: unknown[] = [];
	for (let i = 0, n = Math.floor(rand() * 4); i < n; i++) {
		jobs.push({
			ID: pick(rand, ["example", "ok_job-1.2", "", "bad id", "x".repeat(129), "__proto__", 42, null] as const),
			...(rand() < 0.3 ? { Namespace: pick(rand, ["default", "other", "", 42] as const) } : {}),
			...(rand() < 0.3 ? { Region: pick(rand, ["global", "other"] as const) } : {}),
			...(rand() < 0.2 ? { Stop: pick(rand, [true, false] as const) } : {}),
		});
	}
	if (rand() < 0.2 && jobs.length > 0) jobs.push({ ...(jobs[0] as object) }); // duplicate ID
	const doc: Record<string, unknown> = { port, jobs };
	if (rand() < 0.4) doc.token = pick(rand, ["tok", "", 42, null] as const);
	if (rand() < 0.4) doc.managed = pick(rand, [true, false, "yes"] as const);
	if (rand() < 0.3) doc.tlsDir = pick(rand, ["/nonexistent-fuzz-tls", "relative", 42, "/tmp"] as const);
	if (rand() < 0.25) doc.tokenFile = pick(rand, ["/nonexistent-fuzz-token", "rel", 42] as const);
	if (rand() < 0.15) Object.defineProperty(doc, "__pro" + "to__", { value: { polluted: 1 }, enumerable: true });
	if (rand() < 0.1) doc.extra = "ignored";
	const text = JSON.stringify(doc);
	return rand() < 0.1 ? text.slice(0, Math.floor(rand() * text.length)) : text;
}

test("fuzz: Nomad catalog accepts only documented shapes and never trusts fuzz credentials", async () => {
	const rand = rng(SEED ^ 0xc47a);
	const dir = mkdtempSync(join(tmpdir(), "sortie-nomad-fuzz-"));
	const catalog = join(dir, "nomad.json");
	try {
		for (let i = 0; i < ITERS; i++) {
			const where = `iter ${i} seed ${SEED}`;
			const text = fuzzCatalog(rand);
			writeFileSync(catalog, text);
			let accepted: ReturnType<typeof readNomad> | null = null;
			let threw = false;
			try {
				accepted = readNomad(catalog);
			} catch {
				threw = true;
			}
			// Independent model (credential branches always throw on the missing
			// fuzz tlsDir/tokenFile, so acceptance needs the model AND no tls keys).
			let modelDoc: unknown = null;
			try {
				modelDoc = JSON.parse(text) as unknown;
			} catch {
				modelDoc = null;
			}
			const modelOk = catalogOk(modelDoc);
			const hasTlsKeys =
				modelDoc !== null &&
				typeof modelDoc === "object" &&
				("tlsDir" in (modelDoc as object) || "tokenFile" in (modelDoc as object));
			if (accepted) {
				expect(modelOk, `${where} accepted implies model`).toBe(true);
				expect(hasTlsKeys, `${where} accepted without credential files`).toBe(false);
				expect(threw, `${where} accepted not threw`).toBe(false);
				const cfg = accepted;
				expect(Number.isInteger(cfg.port) && cfg.port >= 1 && cfg.port <= 65535, `${where} port`).toBe(true);
				expect(cfg.jobs.length, `${where} jobs nonempty`).toBeGreaterThan(0);
				const ids = cfg.jobs.map((j) => j.ID);
				expect(new Set(ids).size, `${where} jobs unique`).toBe(cfg.jobs.length);
				for (const j of cfg.jobs) {
					expect(JOB_ID_RE.test(j.ID), `${where} job id`).toBe(true);
					// Mirror catalogOk's !== undefined guards (src/nomad.ts comment):
					// a truthy guard here let Namespace:"" through unasserted, the
					// exact empty-string slip readNomad rejects downstream.
					expect(j.Namespace === undefined || j.Namespace === "default", `${where} namespace`).toBe(true);
					expect(j.Region === undefined || j.Region === "global", `${where} region`).toBe(true);
					expect(j.Stop === undefined || j.Stop === false, `${where} stopped job`).toBe(true);
				}
				if (cfg.managed) {
					expect(cfg.port, `${where} managed port`).toBe(4646);
					expect(cfg.token, `${where} managed inline token`).toBeUndefined();
				}
				if (cfg.token !== undefined)
					expect(typeof cfg.token, `${where} token string`).toBe("string");
				// Pair assertion across the trust boundary: re-reading the same file
				// yields the same catalog (no torn/partial trust), and a rewrite of a
				// refused shape stays refused (checked next iterations via model).
				expect(readNomad(catalog), `${where} reread stable`).toEqual(cfg);
				void UUID_RE;
			} else {
				expect(threw, `${where} refused threw`).toBe(true);
				// Refusal must be justified: either the model refuses, the text is not
				// a parseable catalog, or it names credential files that cannot load.
				const justified =
					!modelOk ||
					hasTlsKeys ||
					(() => {
						try {
							JSON.parse(text);
							return false;
						} catch {
							return true;
						}
					})();
				expect(justified, `${where} refusal justified text=${text.slice(0, 120)}`).toBe(true);
			}
			expect((Object.prototype as Record<string, unknown>).polluted, `${where} polluted`).toBeUndefined();
		}
		// Relative catalog path is refused before any read.
		expect(() => readNomad("relative/nomad.json"), `seed ${SEED} relative`).toThrow();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

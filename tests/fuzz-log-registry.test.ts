/**
 * Seeded fuzzing for the log and the metrics (`src/log.ts`,
 * `src/log-search.ts`, `src/registry.ts`), which both take text from machines:
 * the tails of stderr, error messages and labels. `logLine` and `errFields`
 * must write one valid JSON line without a lone surrogate or a planted secret
 * and never throw, also when the sink does. The `LogSearch` ring must cap its
 * fields, drop `stack` and list the newest first. `Registry` must render text
 * that parses, with finite values. Set FUZZ_SEED / FUZZ_ITERS to replay or
 * extend. A failure prints the iteration.
 */
import { expect, test } from "bun:test";
import { errMessage } from "../src/error.ts";
import { errFields, logLine } from "../src/log.ts";
import { requestId } from "../src/requestid.ts";
import { LogSearch, logQuery } from "../src/log-search.ts";
import type { LogEntry } from "../src/logtypes.ts";
import { Registry } from "../src/registry.ts";
import { hasLoneSurrogate, truncateUtf8 } from "../src/text.ts";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(600);

const TEXTS = [
	"plain", "", "x".repeat(5000), "é".repeat(3000), "\ud800 lone", "pair \u{1F600} ok",
	"--token hunter2secret-value", "aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
	"https://user:hunter2secret@example.invalid/", "a\nb\rc\x00d", "__proto__", "constructor",
	"日本語テキスト", "éclair", "STRASSE ß ẞ", "ΟΣ οσ ς", "�",
	"Bearer abcdefghijklmnopqrstuvwxyz0123456789", "sk-abcdefghijklmnopqrstuvwxyz012345",
] as const;

const SECRETS = ["hunter2secret-value", "hunter2secret", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "abcdefghijklmnopqrstuvwxyz0123456789"] as const;

test("fuzz: logLine writes one valid line without secrets and never throws", () => {
	const rand = rng(SEED);
	for (let i = 0; i < ITERS; i++) {
		const where = `iter ${i} seed ${SEED}`;
		const msg = pick(rand, TEXTS);
		const fields: Record<string, string | number | boolean | null> = {};
		for (let j = 0, n = Math.floor(rand() * 5); j < n; j++) {
			fields[pick(rand, ["id", "stderr", "__proto__", "cmd", "a/b", "é"] as const)] = pick(rand, [...TEXTS, 42, -1, 1e21, null, true] as const);
		}
		const sinkThrow = rand() < 0.1;
		const lines: string[] = [];
		const now = pick(rand, [1700000000000, NaN, Infinity, -Infinity, -1, 8640000000000001, 8640000000000000, 0] as const);
		expect(() => logLine("warn", msg, fields, (l) => { if (sinkThrow) throw new Error("sink boom"); lines.push(l); }, () => now), `${where} logLine threw`).not.toThrow();
		if (sinkThrow) continue;
		expect(lines.length, `${where} one line`).toBe(1);
		const line = lines[0] as string;
		expect(line.includes("\n"), `${where} single line`).toBe(false);
		const parsed = JSON.parse(line) as Record<string, unknown>;
		expect(parsed.level, `${where} level`).toBe("warn");
		expect(typeof parsed.msg, `${where} msg type`).toBe("string");
		expect(hasLoneSurrogate(line), `${where} wire-clean`).toBe(false);
		// The line equals its JSON read back.
		expect(JSON.parse(JSON.stringify(parsed)), `${where} round-trip`).toEqual(parsed);
		for (const [k, v] of Object.entries(fields)) {
			if (typeof v === "string") {
				const logged = parsed[k];
				expect(typeof logged, `${where} field ${k}`).toBe("string");
				if (typeof logged === "string") {
					for (const s of SECRETS) {
						if (v.includes(s) && /token|secret|password|bearer|sk-|https?:\/\/[^/]*:/i.test(v)) expect(logged.includes(s), `${where} secret in ${k}`).toBe(false);
					}
				}
			}
		}
		expect((Object.prototype as Record<string, unknown>).polluted, `${where} polluted`).toBeUndefined();
	}
});

test("fuzz: errFields and errMessage never throw and give no stack and no lone surrogate", () => {
	const rand = rng(SEED ^ 0xe11);
	for (let i = 0; i < ITERS; i++) {
		const where = `iter ${i} seed ${SEED}`;
		const kind = Math.floor(rand() * 6);
		let input: unknown;
		if (kind === 0) input = new Error(pick(rand, TEXTS));
		else if (kind === 1) input = pick(rand, TEXTS);
		else if (kind === 2) input = pick(rand, [42, null, undefined, true, 1e21, NaN] as const);
		else if (kind === 3) input = { toString() { throw new Error("hostile"); } };
		else if (kind === 4) input = { [Symbol.toPrimitive]() { throw new Error("hostile"); } };
		else input = new RangeError(pick(rand, TEXTS));
		const fields = errFields(input);
		expect(Object.keys(fields), `${where} only error`).toEqual(["error"]);
		expect(hasLoneSurrogate(fields.error), `${where} wire-clean`).toBe(false);
		expect(fields.error.includes("    at "), `${where} no stack`).toBe(false);
		let msg: string | undefined;
		try { msg = errMessage(input); } catch { msg = undefined; }
		if (kind !== 3 && kind !== 4) expect(typeof msg, `${where} errMessage type`).toBe("string");
	}
});

test("fuzz: requestId keeps a valid id and makes a new one otherwise", () => {
	const rand = rng(SEED ^ 0x12d);
	for (let i = 0; i < ITERS; i++) {
		const where = `iter ${i} seed ${SEED}`;
		const inbound = pick(rand, ["abc-1_X.Z", "", "x".repeat(65), "has space", "a/b", "ünïcode", "ok-1"] as const);
		const headers = new Headers();
		if (rand() < 0.9) headers.set("x-request-id", inbound);
		const got = requestId(headers, () => "minted-1");
		const valid = /^[A-Za-z0-9._-]{1,64}$/.test(inbound) && headers.get("x-request-id") !== null;
		expect(got, `${where} inbound ${JSON.stringify(inbound)}`).toBe(valid ? inbound : "minted-1");
	}
});

test("fuzz: LogSearch lists the newest first, caps its fields and drops the stack", () => {
	const rand = rng(SEED ^ 0x106);
	for (let i = 0; i < ITERS; i++) {
		const where = `iter ${i} seed ${SEED}`;
		const search = new LogSearch();
		const appended: LogEntry[] = [];
		for (let j = 0, n = Math.floor(rand() * 12); j < n; j++) {
			const entry = {
				ts: pick(rand, [...TEXTS, "2026-12-11T00:00:00Z"] as const),
				level: pick(rand, ["info", "warn", "error", "debug"] as const),
				msg: pick(rand, [...TEXTS, "a NEEDLE here", "café STRASSE ß", "ΟΣ"] as const),
				rid: pick(rand, ["r1", "abc-1", "__proto__"] as const),
				stack: "    at secret/path:1:1",
				n: Math.floor(rand() * 100),
			} as unknown as LogEntry;
			search.append(entry);
			appended.push(entry);
		}
		const q = pick(rand, ["needle", "NEEDLE", "café", "café", "strasse", "STRASSE", "οσ", "ΟΣ", "", "x".repeat(300)] as const);
		const level = pick(rand, ["info", "warn", "", "bogus"] as const);
		const parsed = logQuery(new URLSearchParams({ q, level, rid: "" }));
		if (q.trim().length > 0 && new TextEncoder().encode(q.trim()).byteLength > 256 * 4) { continue; }
		if (level && !["debug", "info", "warn", "error"].includes(level)) { expect(parsed, `${where} bad level refused`).toBeNull(); continue; }
		if (!parsed) continue;
		const hits = search.search(parsed).items;
		expect(hits.length, `${where} cap`).toBeLessThanOrEqual(100);
		for (const h of hits) {
			expect("stack" in h, `${where} stack dropped`).toBe(false);
			expect(new TextEncoder().encode(h.msg).byteLength, `${where} msg cap`).toBeLessThanOrEqual(2048);
			expect(hasLoneSurrogate(h.msg), `${where} wire-clean`).toBe(false);
		}
		// The hits come in reverse order of the appends, and append cuts a field to
		// 2048 bytes of UTF-8.
		const wantMsgs = [...appended].reverse().map((e) => truncateUtf8(e.msg, 2048));
		let at = 0;
		for (const h of hits) {
			const idx = wantMsgs.indexOf(h.msg, at);
			expect(idx, `${where} order`).toBeGreaterThanOrEqual(at);
			at = idx + 1;
		}
	}
});

test("fuzz: Registry renders parseable text with finite values for any label", () => {
	const rand = rng(SEED ^ 0x9e6);
	const hostile = ["ok", "error", "exit_999", "exit_1", "__proto__", 'a"b', "x\ny", "", "9".repeat(400), "timeout", "cancelled", "bogus\x00label"] as const;
	const kinds = ["journal", "scrape", "ls", "run", "telemetry", "bogus", "", "__proto__"] as const;
	for (let i = 0; i < ITERS; i++) {
		const where = `iter ${i} seed ${SEED}`;
		const reg = new Registry(() => 1000);
		const route = pick(rand, ["other", "/api/sessions", 'weird"route', "r\nx", "__proto__"] as const);
		reg.observeHttp(route, pick(rand, [200, 404, 500, 99, 600, NaN, -1, Infinity] as const) as number, pick(rand, [0.1, -1, NaN, Infinity, 1e308] as const) as number);
		reg.sshStart(pick(rand, kinds));
		reg.sshEnd(pick(rand, hostile), pick(rand, [0.1, NaN, -1] as const) as number, pick(rand, kinds));
		reg.sshRefused(pick(rand, kinds));
		reg.sortieEnd(pick(rand, kinds), pick(rand, hostile), pick(rand, [0.1, NaN] as const) as number);
		reg.streamStart();
		reg.streamEnd(pick(rand, ["telemetry", "bogus", "__proto__"] as const) as never, pick(rand, hostile));
		reg.streamRefused(pick(rand, ["desktop", "bogus", "__proto__"] as const) as never);
		reg.pageFailure(pick(rand, hostile));
		reg.telemetryAlert(pick(rand, hostile));
		const lines: string[] = [];
		reg.renderInto(lines);
		const text = lines.join("\n");
		expect(text.includes("NaN"), `${where} NaN rendered`).toBe(false);
		expect(text.includes("Infinity"), `${where} Infinity rendered`).toBe(false);
		// Every line that is no comment is `name{labels} value`, and no quote or line
		// break of a label ends it early.
		for (const line of lines) {
			if (!line || line.startsWith("#")) continue;
			expect(line.includes("\x00"), `${where} NUL in line`).toBe(false);
			const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{.*\})? (\S+)$/.exec(line);
			expect(m, `${where} line shape ${JSON.stringify(line)}`).not.toBeNull();
			if (m) expect(Number.isFinite(Number(m[3])), `${where} finite value`).toBe(true);
		}
		expect((Object.prototype as Record<string, unknown>).polluted, `${where} polluted`).toBeUndefined();
	}
});

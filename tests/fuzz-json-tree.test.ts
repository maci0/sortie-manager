/**
 * Seeded fuzzing for the walks over parsed JSON: `cleanLoneSurrogates` and
 * `cleanDoctorReport` (`src/sortie.ts`) and `redactDeep` (`src/redact.ts`, on
 * `mapJsonStrings`).
 *
 * Every `sortie -o json` document goes through them on its way to the browser.
 * A backend's output is capped at 16 MiB, and `JSON.parse` accepts a million
 * levels within that, while a recursive walk and `JSON.stringify` throw a
 * `RangeError` past about 30,000: the request failed, or a healthy launch copy
 * was reported as a failed spawn. So the walks are loops, and `sortieJSON`
 * refuses more than `MAX_JSON_DEPTH` levels.
 *
 * Checked are trees up to 200,000 levels deep: nothing throws, `__proto__`
 * stays data, no planted secret is left by `redactDeep` and
 * `cleanDoctorReport`, no lone surrogate by the cleaners, and the value equals
 * its JSON read back. Set FUZZ_SEED / FUZZ_ITERS to replay or extend. A failure
 * prints the seed and the input.
 */
import { expect, test } from "bun:test";
import { redactDeep } from "../src/redact.ts";
import {
	cleanDoctorReport,
	cleanLoneSurrogates,
	jsonDepth,
	MAX_JSON_DEPTH,
} from "../src/sortie.ts";
import { hasLoneSurrogate } from "../src/text.ts";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(600);

const SECRET = "hunter2secret-value";
const STRING_PIECES = [
	"ok",
	"",
	`--token ${SECRET}`,
	`TOKEN=${SECRET}`,
	`Bearer ${SECRET}`,
	"ordinary-value",
	"a\ud800b",
	"\udc00",
	"mix \ud800 tail",
	"\u{1f600}",
	"__proto__",
	"x".repeat(300),
] as const;

function fuzzValue(rand: () => number, depth: number): unknown {
	if (depth > 3 || rand() < 0.45) {
		return pick(rand, [
			null,
			true,
			false,
			0,
			42,
			-1,
			1.5,
			"",
			...STRING_PIECES,
		] as const);
	}
	if (rand() < 0.5)
		return Array.from({ length: Math.floor(rand() * 4) }, () =>
			fuzzValue(rand, depth + 1),
		);
	const o: Record<string, unknown> = {};
	for (const k of [
		"__proto__",
		"a",
		"token",
		"checks",
		"message",
		"nested",
		"\ud800k",
		`--token ${SECRET}`,
	]) {
		if (rand() < 0.4) o[k] = fuzzValue(rand, depth + 1);
	}
	return o;
}

/** Through JSON.parse, so that `__proto__` is data, as in an answer of sortie. */
function fuzzTree(rand: () => number): unknown {
	const value = fuzzValue(rand, 0);
	// From text, so that such keys are own properties and set no prototype.
	return JSON.parse(JSON.stringify(value)) as unknown;
}

function assertNoLone(value: unknown, where: string): void {
	// A loop, because this check must go as deep as the code under test.
	const stack: unknown[] = [value];
	while (stack.length > 0) {
		const v = stack.pop();
		if (typeof v === "string") expect(hasLoneSurrogate(v), where).toBe(false);
		else if (Array.isArray(v)) stack.push(...v);
		else if (v !== null && typeof v === "object") {
			for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
				expect(hasLoneSurrogate(k), `${where} key clean`).toBe(false);
				stack.push(child);
			}
		}
	}
}

function assertNoSecret(value: unknown, where: string): void {
	const stack: unknown[] = [value];
	while (stack.length > 0) {
		const v = stack.pop();
		if (typeof v === "string") expect(v.includes(SECRET), where).toBe(false);
		else if (Array.isArray(v)) stack.push(...v);
		else if (v !== null && typeof v === "object") {
			for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
				expect(k.includes(SECRET), `${where} key secret`).toBe(false);
				stack.push(child);
			}
		}
	}
}

test("fuzz: the JSON cleaners never throw, keep __proto__ as data, and give what JSON can carry", () => {
	const rand = rng(SEED ^ 0x7ee5);
	for (let i = 0; i < ITERS; i++) {
		const tree = fuzzTree(rand);
		const where = `iter ${i} seed ${SEED} tree ${JSON.stringify(tree)?.slice(0, 300)}`;
		let cleaned: unknown, redacted: unknown, doctor: unknown;
		try {
			cleaned = cleanLoneSurrogates(tree);
			redacted = redactDeep(tree);
			doctor = cleanDoctorReport(tree);
		} catch (e) {
			throw new Error(
				`${where} threw: ${e instanceof Error ? e.message : String(e)}`,
				{ cause: e },
			);
		}
		const proto = Object.prototype as Record<string, unknown>;
		expect(proto.polluted, `${where} polluted`).toBeUndefined();
		expect(proto.token, `${where} polluted token`).toBeUndefined();
		// The value must equal its JSON read back.
		for (const [name, out] of [
			["cleaned", cleaned],
			["redacted", redacted],
			["doctor", doctor],
		] as const) {
			expect(
				JSON.parse(JSON.stringify(out)),
				`${where} ${name} wire round-trip`,
			).toEqual(out);
		}
		assertNoLone(cleaned, `${where} cleaned lone-free`);
		assertNoLone(doctor, `${where} doctor lone-free`);
		// What the doctor route of server.ts sends: no secret in keys or values.
		assertNoSecret(
			redactDeep(doctor),
			`${where} doctor+redactDeep secret-free`,
		);
		assertNoSecret(redacted, `${where} redactDeep secret-free`);
		// These trees are shallow, and jsonDepth must say so.
		expect(
			jsonDepth(tree) <= MAX_JSON_DEPTH,
			`${where} shallow tree within ceiling`,
		).toBe(true);
		const protoKey = "__proto__";
		if (cleaned !== null && typeof cleaned === "object" && Object.hasOwn(cleaned, protoKey)) {
			expect(Object.getPrototypeOf(cleaned), `${where} proto key stays data`).toBe(Object.prototype);
		}
	}
});

test("fuzz: deeply nested arrays and objects come through every cleaner", () => {
	const rand = rng(SEED ^ 0xd33f);
	const depths = [
		0,
		1,
		17,
		999,
		MAX_JSON_DEPTH,
		MAX_JSON_DEPTH + 1,
		5000,
		200_000,
	];
	for (const depth of depths) {
		const leaf = pick(rand, [`--token ${SECRET}`, "a\ud800b", "ok"] as const);
		// Built as text, because `JSON.parse` is the way in and accepts any depth.
		const arrayText =
			"[".repeat(depth) + JSON.stringify(leaf) + "]".repeat(depth);
		const objectText =
			'{"a":'.repeat(depth) + JSON.stringify(leaf) + "}".repeat(depth);
		for (const [name, text] of [
			["array", arrayText],
			["object", objectText],
		] as const) {
			const where = `depth ${depth} ${name} seed ${SEED}`;
			const tree = JSON.parse(text) as unknown;
			expect(jsonDepth(tree), `${where} measured depth`).toBe(
				depth > MAX_JSON_DEPTH ? MAX_JSON_DEPTH + 1 : depth,
			);
			let out: unknown;
			try {
				out = redactDeep(cleanDoctorReport(cleanLoneSurrogates(tree)));
			} catch (e) {
				throw new Error(
					`${where} threw: ${e instanceof Error ? e.message : String(e)}`,
					{ cause: e },
				);
			}
			assertNoLone(out, `${where} lone-free`);
			assertNoSecret(out, `${where} secret-free`);
			// At MAX_JSON_DEPTH a document is served, one level deeper it is refused.
			expect(
				jsonDepth(tree) > MAX_JSON_DEPTH,
				`${where} ceiling predicate`,
			).toBe(depth > MAX_JSON_DEPTH);
		}
	}
});

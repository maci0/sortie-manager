/**
 * Seeded structure-aware fuzzing for the parsed-JSON tree walks that serve
 * sortie answers: `cleanLoneSurrogates` / `cleanDoctorReport` (`src/sortie.ts`)
 * and `redactDeep` (`src/redact.ts`, over the shared `mapJsonStrings` walk).
 *
 * Every `sortie -o json` document crosses these walks before the browser
 * (`sortieJSON` surrogate-cleaning, `fromSortie`/`doctor`/`launchCopy`
 * redaction), and a backend's stdout is capped at 16 MB but not nested —
 * `JSON.parse` accepts a 1M-deep document while the recursive walks and
 * `JSON.stringify` threw `RangeError` past ~30k, failing the request (or, in
 * `launchCopy`, misreporting a healthy copy as a spawn failure). The walks are
 * now iterative and `sortieJSON` refuses documents past `MAX_JSON_DEPTH`.
 * This harness pins: never throws on parseable hostile trees (including
 * 200k-deep nesting), `__proto__` stays data, planted secrets never survive
 * `redactDeep`/`cleanDoctorReport`, lone halves never survive the surrogate
 * cleaner, scalars pass through, and the wire pair (in-process value ==
 * its JSON round-trip) holds. Set FUZZ_SEED / FUZZ_ITERS to replay or extend.
 * Failures print the seed and the input.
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

/** JSON.parse so `__proto__` arrives as data, exactly as a sortie answer does. */
function fuzzTree(rand: () => number): unknown {
	const value = fuzzValue(rand, 0);
	// Re-parse through text so hostile keys are own data properties, not setters.
	return JSON.parse(JSON.stringify(value)) as unknown;
}

function assertNoLone(value: unknown, where: string): void {
	// Iterative: the harness must not recurse deeper than the code under test.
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

test("fuzz: JSON tree cleaners never throw, keep __proto__ as data, and hold the wire pair", () => {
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
		// Pair assertions across the trust boundary: in-process value == wire form.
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
		// The composed doctor exit (server.ts) must hide secrets in keys and values.
		assertNoSecret(
			redactDeep(doctor),
			`${where} doctor+redactDeep secret-free`,
		);
		assertNoSecret(redacted, `${where} redactDeep secret-free`);
		// Depth refusal predicate agrees with the textual nesting it guards.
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

test("fuzz: deeply nested documents (arrays and objects) survive every cleaner whole", () => {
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
		// Build as text: `JSON.parse` is the production entry and accepts any depth.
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
			// The ceiling itself: refused past MAX_JSON_DEPTH (sortieJSON/doctor), served whole at it.
			expect(
				jsonDepth(tree) > MAX_JSON_DEPTH,
				`${where} ceiling predicate`,
			).toBe(depth > MAX_JSON_DEPTH);
		}
	}
});

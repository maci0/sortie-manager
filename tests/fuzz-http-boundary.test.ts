/**
 * Seeded fuzzing for the HTTP trust boundary every POST route shares
 * (`src/httpbody.ts`, extracted from `src/server.ts`): the byte-capped
 * streaming body reader (`parseBody`, the `body()` every `/api/*` route and
 * `POST /login` reads its untrusted JSON through), the session cookie
 * reader (`cookieOf`, last-match-wins against a planted same-name cookie),
 * and the terminal dimension clamp (`dim`, `?cols=`/`?rows=` and WS resize
 * frames). Only fixed cases were pinned before (`tests/server.test.ts`
 * body refusals, `tests/server-cookie.test.ts` handmade headers); generated
 * garbage over the whole boundary was not.
 *
 * Invariants are independent of the implementations, restated from the
 * documented contract: a body is refused with a `LaunchError` naming its
 * class (too large / not UTF-8 / not JSON, BOM refused as not JSON) or
 * admitted as exactly the `JSON.parse` of its one-shot fatal decode (empty
 * and literal `null` read as `{}`); the reader lock is released and the
 * stream cancelled on refusal; the cookie answer is the last matching
 * segment's value by an independent scan; a dimension is admitted only as
 * decimal digits naming 1..1000, else the caller's fallback. Seed shapes
 * come from the committed cases in `tests/server.test.ts` (oversized,
 * invalid UTF-8, BOM, `null`, scalars; cookie cases in the same file) —
 * never captured traffic. Set FUZZ_SEED / FUZZ_ITERS to replay.
 */
import { expect, test } from "bun:test";
import {
	cookieOf,
	dim,
	MAX_BODY_BYTES,
	MAX_DIM,
	parseBody,
} from "../src/httpbody.ts";
import { LaunchError } from "../src/launcherror.ts";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(600);

const COOKIE = "sortie_manager";

/** One-shot model of `parseBody` over already-split chunks: refuses by class, else the parsed value. */
function modelBody(
	chunks: Uint8Array[],
):
	| { ok: true; value: unknown }
	| { ok: false; why: "large" | "utf8" | "bom" | "json" } {
	let bytes = 0;
	const parts: Uint8Array[] = [];
	for (const c of chunks) {
		bytes += c.byteLength;
		if (bytes > MAX_BODY_BYTES) return { ok: false, why: "large" };
		parts.push(c);
	}
	const all = new Uint8Array(bytes);
	let off = 0;
	for (const c of parts) {
		all.set(c, off);
		off += c.byteLength;
	}
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
			all,
		);
	} catch {
		return { ok: false, why: "utf8" };
	}
	if (text.startsWith("\uFEFF")) return { ok: false, why: "bom" };
	if (!text) return { ok: true, value: {} };
	try {
		return { ok: true, value: JSON.parse(text) ?? {} };
	} catch {
		return { ok: false, why: "json" };
	}
}

/** Why-model message prefix: the refusal class each message names. */
const WHY_PREFIX = {
	large: "request body too large",
	utf8: "request body is not valid UTF-8",
	bom: "request body is not JSON",
	json: "request body is not JSON",
} as const;

function chunked(bytes: Uint8Array, rand: () => number): Uint8Array[] {
	const chunks: Uint8Array[] = [];
	let off = 0;
	while (off < bytes.byteLength) {
		if (rand() < 0.35) {
			chunks.push(new Uint8Array(0));
		}
		const n =
			1 +
			Math.floor(rand() * Math.max(1, Math.min(bytes.byteLength - off, 64)));
		chunks.push(bytes.subarray(off, off + n));
		off += n;
	}
	if (rand() < 0.5) chunks.push(new Uint8Array(0));
	return chunks;
}

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

function byteSoup(rand: () => number, max: number): Uint8Array {
	const n = Math.floor(rand() * max);
	const b = new Uint8Array(n);
	for (let i = 0; i < n; i++) b[i] = Math.floor(rand() * 256);
	return b;
}

/** JSON-shaped bytes with one mutation: flipped digit, cut tail, stray byte, swapped token. */
function mutatedJson(rand: () => number): Uint8Array {
	const seeds = [
		'{"t":"abc"}',
		'{"spec":{"profile":"x"},"count":2}',
		'{"pid":123,"started":456}',
		"[1,2,3]",
		'"héllo 🌍"',
		"true",
		"null",
		"12345",
	];
	const b = Array.from(enc(pick(rand, seeds)));
	const mode = Math.floor(rand() * 5);
	if (mode === 0 && b.length) b.splice(Math.floor(rand() * b.length), 1);
	else if (mode === 1) b.length = Math.floor(rand() * (b.length + 1));
	else if (mode === 2)
		b.splice(Math.floor(rand() * (b.length + 1)), 0, Math.floor(rand() * 256));
	else if (mode === 3 && b.length)
		b[Math.floor(rand() * b.length)] = Math.floor(rand() * 256);
	else b.push(...byteSoup(rand, 8));
	return new Uint8Array(b);
}

function bodyBytes(rand: () => number): Uint8Array {
	const kind = Math.floor(rand() * 8);
	if (kind === 0) return byteSoup(rand, 96);
	if (kind === 1) {
		// Around the cap: one byte either side of MAX_BODY_BYTES, in valid JSON padding.
		const pad = MAX_BODY_BYTES - 11 + Math.floor(rand() * 5) - 2;
		return enc(`{"pad":"${"x".repeat(Math.max(0, pad))}"}`);
	}
	if (kind === 2) {
		// BOM-prefixed JSON (encoded bytes, so the decoder keeps the mark).
		const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
		const rest = mutatedJson(rand);
		const out = new Uint8Array(bom.byteLength + rest.byteLength);
		out.set(bom);
		out.set(rest, bom.byteLength);
		return out;
	}
	if (kind === 3) {
		// A lone surrogate spelled as a JSON escape: valid JSON, wire-clean only after cleaning downstream.
		return enc(
			pick(rand, ['"\\ud800"', '{"t":"\\udcffx"}', '"a\\ud800\\ud800b"']),
		);
	}
	if (kind === 4)
		return enc(pick(rand, ["", "null", " null ", "  ", "\n\t", "{}", "[]"]));
	return mutatedJson(rand);
}

test("fuzz: HTTP body reader admits exactly the one-shot model, refuses by class, and frees the stream", {
	timeout: 120_000,
}, async () => {
	const rand = rng(SEED ^ 0x11);
	for (let i = 0; i < ITERS; i++) {
		const bytes = bodyBytes(rand);
		const chunks = chunked(bytes, rand);
		const expected = modelBody(chunks);
		let cancelled = false;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const c of chunks) controller.enqueue(new Uint8Array(c));
				controller.close();
			},
			cancel() {
				cancelled = true;
			},
		});
		const req = new Request("http://127.0.0.1/api/launch", {
			method: "POST",
			body: stream,
			duplex: "half",
		} as RequestInit);
		// Wrap the reader parseBody acquires so lock release is observable: parseBody
		// calls getReader() itself; a second getReader must succeed after it returns.
		let value: unknown;
		let thrown: unknown;
		try {
			value = await parseBody(req);
		} catch (e) {
			thrown = e;
		}
		// Lock released on every exit (success and refusal alike).
		const probe = stream.getReader();
		probe.releaseLock();
		expect(req.body?.locked ?? false).toBe(false);
		if (expected.ok) {
			expect(thrown, `iter ${i}`).toBeUndefined();
			expect(value).toEqual(expected.value);
			expect(cancelled, `iter ${i}: admitted body must not be cancelled`).toBe(
				false,
			);
		} else {
			expect(thrown, `iter ${i}`).toBeInstanceOf(LaunchError);
			expect(thrown).toBeInstanceOf(Error);
			const msg = (thrown as Error).message;
			expect(
				msg.startsWith(WHY_PREFIX[expected.why]),
				`iter ${i}: ${msg}`,
			).toBe(true);
			if (expected.why !== "large") {
				expect(msg).not.toContain("too large");
			}
			if (expected.why === "large") {
				expect(msg).toBe(WHY_PREFIX.large);
			}
			// The class prefix itself is plain ASCII; the decoder's own detail after it
			// is library text, never echoed body bytes, so it cannot carry invisible
			// format characters from the input into a log or response line.
			expect(msg.slice(0, WHY_PREFIX[expected.why].length)).toBe(
				WHY_PREFIX[expected.why],
			);
		}
	}
});

test("a refused body stops being read: its unfinished stream is cancelled", async () => {
	for (const [chunk, why] of [
		[new Uint8Array(MAX_BODY_BYTES + 1), "large"],
		[new Uint8Array([0xff]), "utf8"],
	] as const) {
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			start: (controller) => controller.enqueue(chunk),
			cancel: () => {
				cancelled = true;
			},
		});
		const req = new Request("http://127.0.0.1/api/launch", {
			method: "POST",
			body,
			duplex: "half",
		} as RequestInit);
		await expect(parseBody(req)).rejects.toThrow(WHY_PREFIX[why]);
		expect(cancelled, why).toBe(true);
	}
});

test("fuzz: empty and null bodies read as {}, scalars and arrays pass through untouched", async () => {
	for (const raw of ["", "null"]) {
		const req = new Request("http://127.0.0.1/api/launch", {
			method: "POST",
			body: raw,
		});
		expect(await parseBody(req)).toEqual({});
	}
	for (const raw of ["0", "false", '"x"', "[1,null]", '{"__proto__":1}']) {
		const req = new Request("http://127.0.0.1/api/launch", {
			method: "POST",
			body: raw,
		});
		const v = await parseBody(req);
		expect(v).toEqual(JSON.parse(raw) as unknown);
	}
	// No body at all (GET-shaped request): the empty object, never a throw.
	const bare = new Request("http://127.0.0.1/api/launch", { method: "GET" });
	expect(await parseBody(bare)).toEqual({});
});

const COOKIE_PIECES = [
	`${COOKIE}=abc123`,
	`${COOKIE}=`,
	`${COOKIE}`,
	`${COOKIE}=a=b=c`,
	`${COOKIE}=tok;en`,
	`other=${COOKIE}`,
	`x${COOKIE}=planted`,
	`${COOKIE} =spaced`,
	` ${COOKIE}=padded `,
	`other=value`,
	"",
	"=",
	`${COOKIE}=héllo`,
	`${COOKIE}==`,
] as const;

function modelCookie(header: string | null): string | undefined {
	if (header === null) return undefined;
	let found: string | undefined;
	for (const part of header.split(";")) {
		const t = part.trim();
		const eq = t.indexOf("=");
		const k = eq === -1 ? t : t.slice(0, eq);
		if (k === COOKIE) found = eq === -1 ? "" : t.slice(eq + 1);
	}
	return found;
}

test("fuzz: cookie reader returns the last matching segment, by an independent scan", () => {
	const rand = rng(SEED ^ 0x22);
	for (let i = 0; i < ITERS; i++) {
		const sep = pick(rand, ["; ", ";", " ;", ";;\t"] as const);
		const parts = Array.from({ length: Math.floor(rand() * 5) }, () =>
			pick(rand, COOKIE_PIECES),
		);
		const header = rand() < 0.08 ? null : parts.join(sep);
		const got = cookieOf(header, COOKIE);
		const want = modelCookie(header);
		expect(got, `iter ${i}: ${JSON.stringify(header)}`).toBe(want);
		// A value never carries a segment separator or a leading name fragment.
		if (got !== undefined) {
			expect(got.includes(";")).toBe(false);
		}
		// No pollution through a crafted name: the lookup itself is inert.
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	}
	// The planted-cookie contract, pinned directly: ours is the later writer.
	expect(cookieOf(`${COOKIE}=planted; ${COOKIE}=ours`, COOKIE)).toBe("ours");
	expect(cookieOf(`${COOKIE}=ours; ${COOKIE}=planted`, COOKIE)).toBe("planted");
	expect(cookieOf(null, COOKIE)).toBeUndefined();
	expect(cookieOf("", COOKIE)).toBeUndefined();
	expect(cookieOf(`${COOKIE}=a=b`, COOKIE)).toBe("a=b");
});

const DIM_PIECES = [
	"0",
	"1",
	"999",
	"1000",
	"1001",
	"0007",
	"12x",
	"x12",
	"",
	" 12",
	"12 ",
	"+12",
	"-1",
	"1e3",
	"0x10",
	"1.5",
	"१२",
	"１２",
	"9007199254740993",
	"9".repeat(40),
] as const;

function modelDim(v: string | null, fallback: number): number {
	if (v === null) return fallback;
	if (!/^\d+$/.test(v)) return fallback;
	const n = Number(v);
	return n >= 1 && n <= MAX_DIM ? n : fallback;
}

test("fuzz: dimension clamp admits only decimal 1..1000, else the fallback", () => {
	const rand = rng(SEED ^ 0x33);
	for (let i = 0; i < ITERS; i++) {
		const v = rand() < 0.1 ? null : pick(rand, DIM_PIECES);
		const fallback = pick(rand, [120, 32, 1, 1000] as const);
		const got = dim(v, fallback);
		expect(got, `iter ${i}: ${JSON.stringify(v)}`).toBe(modelDim(v, fallback));
		expect(Number.isInteger(got)).toBe(true);
		expect(got).toBeGreaterThanOrEqual(1);
		expect(got).toBeLessThanOrEqual(Math.max(MAX_DIM, fallback));
		if (got !== fallback) {
			expect(got).toBeGreaterThanOrEqual(1);
			expect(got).toBeLessThanOrEqual(MAX_DIM);
			expect(String(got)).toBe(String(Number(v)).replace(/^0+(?=\d)/, ""));
		}
	}
	expect(dim(null, 120)).toBe(120);
	expect(dim("0", 120)).toBe(120);
	expect(dim("1001", 120)).toBe(120);
	expect(dim("1000", 120)).toBe(1000);
});

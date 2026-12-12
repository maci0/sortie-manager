/**
 * Seeded structure-aware fuzzing for the spawn output boundary
 * (`collectOutput`/`drainStderr`, `src/spawn.ts`): sortie/ssh stdout and
 * stderr are remote bytes, capped per stream and decoded as UTF-8. The
 * cap must cut the kept byte prefix identically no matter how the pipe
 * chunks the stream — a sequence split across chunks must drop whole at
 * the cap, never flush as manufactured U+FFFDs that depend on pipe
 * chunking the caller does not control. Below the cap the streaming
 * decode must agree with a one-shot decode. `drainStderr` must hold its
 * bounded tail and flush an EOF-truncated sequence. Set FUZZ_SEED /
 * FUZZ_ITERS to replay or extend; failures print the iteration.
 */
import { expect, test } from "bun:test";
import { collectOutput, drainStderr, STDERR_KEEP } from "../src/spawn.ts";
import { hasLoneSurrogate } from "../src/text.ts";
import { fuzzEnv, pick, rng } from "./fixtures/fuzz-harness.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzEnv("FUZZ_ITERS", 600);

type FakeProc = Parameters<typeof collectOutput>[0];

function fakeProc(outChunks: Uint8Array[], errChunks: Uint8Array[]): FakeProc {
	const mk = (chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({
		start(c) {
			for (const chunk of chunks) c.enqueue(chunk);
			c.close();
		},
	});
	return {
		pid: 999999,
		kill: () => {},
		stdout: mk(outChunks),
		stderr: mk(errChunks),
		exited: Promise.resolve(0),
		exitCode: 0,
	} as FakeProc;
}

/** Remote byte soup: valid text mixed with leads, continuations and truncations. */
function fuzzBytes(rand: () => number): Uint8Array {
	const units: number[][] = [
		[0x61], [0x20], [0x0a], [0xc3, 0xa9], [0xe2, 0x82, 0xac], [0xf0, 0x9f, 0x98, 0x80],
		[0xc3], [0xe2, 0x82], [0xf0, 0x9f, 0x98], [0x80], [0xa9], [0x82], [0xff], [0xfe],
		[0x00], [0xed, 0xb8], [0xc0, 0x80], [0xf4, 0x90, 0x80, 0x80],
	];
	const bytes: number[] = [];
	for (let i = 0, n = Math.floor(rand() * 40); i < n; i++) bytes.push(...pick(rand, units));
	if (rand() < 0.3) for (let i = 0, n = Math.floor(rand() * 20); i < n; i++) bytes.push(Math.floor(rand() * 256));
	return Uint8Array.from(bytes);
}

function chunkings(bytes: Uint8Array, rand: () => number): { whole: Uint8Array[]; split: Uint8Array[] } {
	const split: Uint8Array[] = [];
	let off = 0;
	while (off < bytes.length) {
		const n = 1 + Math.floor(rand() * 7);
		split.push(bytes.subarray(off, off + n));
		off += n;
	}
	return { whole: [bytes], split: split.length ? split : [bytes] };
}

test("fuzz: collectOutput cap cut is chunking-invariant and drops cut sequences whole", async () => {
	const rand = rng(SEED);
	const caps = [0, 1, 2, 3, 4, 5, 7, 10, 16, 100, 10_000] as const;
	for (let i = 0; i < ITERS; i++) {
		const where = `iter ${i} seed ${SEED}`;
		const bytes = fuzzBytes(rand);
		const cap = pick(rand, caps);
		const { whole, split } = chunkings(bytes, rand);
		const a = await collectOutput(fakeProc(whole, []), { maxBytes: cap, timeoutMs: 5_000 });
		const b = await collectOutput(fakeProc(split, []), { maxBytes: cap, timeoutMs: 5_000 });
		// Pair assertion across the pipe-chunking boundary: the same bytes and
		// cap must yield the same kept text however the OS chunked the pipe.
		expect(b.out, `${where} chunked === whole (cap ${cap}, bytes ${Buffer.from(bytes).toString("hex")})`).toBe(a.out);
		expect(a.code, `${where} code`).toBe(0);
		expect(a.timedOut, `${where} timedOut`).toBe(false);
		expect(hasLoneSurrogate(a.out), `${where} wire-clean`).toBe(false);
		// Independent model: keep the first `cap` bytes, drop a trailing
		// incomplete UTF-8 sequence whole, decode the rest as UTF-8.
		const kept = bytes.subarray(0, Math.min(cap, bytes.length));
		// Reaching the cap exactly (kept === cap) is a cut too: the kept prefix is
		// judged as a prefix, its trailing incomplete sequence dropped whole.
		const model = decodeKeptPrefix(kept, kept.byteLength >= cap && bytes.byteLength >= cap);
		expect(a.out, `${where} model (cap ${cap}, bytes ${Buffer.from(bytes).toString("hex")})`).toBe(model);
	}
});

/** Decode `kept` as the contract states: at the cap a trailing lead byte plus its partial continuations (an incomplete sequence by lead-byte length, valid range or not) drops whole; below it a genuinely truncated tail flushes as U+FFFD. Invalid bytes elsewhere decode to U+FFFD as before. */
function decodeKeptPrefix(kept: Uint8Array, atCap: boolean): string {
	if (!atCap) return new TextDecoder("utf-8").decode(kept);
	const end = kept.byteLength;
	if (end === 0) return "";
	let i = end - 1;
	while (i > 0 && ((kept[i] as number) & 0xc0) === 0x80 && end - i < 4) i--;
	const b = kept[i] as number;
	if ((b & 0xc0) === 0x80 || b < 0xc2) return new TextDecoder("utf-8").decode(kept);
	const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2;
	return new TextDecoder("utf-8").decode(end - i >= need ? kept : kept.subarray(0, i));
}

test("fuzz: collectOutput below the cap agrees with a one-shot decode, chunked or not", async () => {
	const rand = rng(SEED ^ 0x51a1);
	for (let i = 0; i < ITERS; i++) {
		const where = `iter ${i} seed ${SEED}`;
		const bytes = fuzzBytes(rand);
		const { whole, split } = chunkings(bytes, rand);
		const a = await collectOutput(fakeProc(whole, []), { maxBytes: 1 << 20, timeoutMs: 5_000 });
		const b = await collectOutput(fakeProc(split, []), { maxBytes: 1 << 20, timeoutMs: 5_000 });
		expect(b.out, `${where} chunked decode`).toBe(a.out);
		expect(a.out, `${where} one-shot decode`).toBe(new TextDecoder("utf-8").decode(bytes));
	}
});

test("fuzz: drainStderr keeps a bounded tail and flushes an EOF-truncated sequence", async () => {
	const rand = rng(SEED ^ 0xd12a);
	for (let i = 0; i < ITERS; i++) {
		const where = `iter ${i} seed ${SEED}`;
		const bytes = fuzzBytes(rand);
		const { split } = chunkings(bytes, rand);
		const stream = new ReadableStream<Uint8Array>({
			start(c) {
				for (const chunk of split) c.enqueue(chunk);
				c.close();
			},
		});
		let errors = 0;
		const drained = drainStderr(stream, () => true, () => { errors++; });
		// Poll briefly: the drain is async; the tail model is the settled state.
		const want = tailModel(bytes, STDERR_KEEP);
		for (let n = 0; n < 200; n++) {
			await new Promise((r) => setTimeout(r, 1));
			if (drained.text() === want) break;
			if (n === 199) expect(drained.text(), `${where} tail`).toBe(want);
		}
		expect(errors, `${where} errors`).toBe(0);
		expect(new TextEncoder().encode(drained.text()).byteLength, `${where} keep bound`).toBeLessThanOrEqual(STDERR_KEEP + 3);
		expect(hasLoneSurrogate(drained.text()), `${where} wire-clean`).toBe(false);
		drained.cancel();
	}
});

function tailModel(bytes: Uint8Array, keep: number): string {
	const full = new TextDecoder("utf-8").decode(bytes);
	// drainStderr holds at most STDERR_KEEP UTF-16 units via tailChars; model the
	// same grapheme-safe tail by the tailChars contract on the decoded text.
	let units = full;
	if (units.length > keep) {
		// Mirror tailChars: last `keep` units, backing off a split surrogate pair.
		let start = units.length - keep;
		const c = units.charCodeAt(start);
		if (c >= 0xdc00 && c <= 0xdfff) start++;
		units = units.slice(start);
	}
	return units;
}

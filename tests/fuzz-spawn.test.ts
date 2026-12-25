/**
 * Seeded fuzzing for `collectOutput` and `drainStderr` (`src/spawn.ts`), which
 * read what sortie and ssh print: bytes from a machine, capped per stream and
 * decoded as UTF-8.
 *
 * The kept text must not depend on how the pipe splits the stream: a sequence
 * cut by the cap is dropped whole and leaves no U+FFFD. Below the cap, decoding
 * in parts must equal decoding at once. `drainStderr` must keep a bounded tail,
 * decode a sequence cut by the end of the stream, and never show a credential
 * split by its cut or by a chunk. Set FUZZ_SEED / FUZZ_ITERS to replay or
 * extend. A failure prints the iteration and the seed.
 */
import { expect, test } from "bun:test";
import { collectOutput, drainStderr, STDERR_KEEP } from "../src/spawn.ts";
import { redact } from "../src/redact.ts";
import { hasLoneSurrogate } from "../src/text.ts";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(600);

type FakeProc = Parameters<typeof collectOutput>[0];

function fakeProc(outChunks: Uint8Array[], errChunks: Uint8Array[]): FakeProc {
	const mk = (chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({
		start(c) {
			for (const chunk of chunks) c.enqueue(chunk);
			c.close();
		},
	});
	return {
		pid: 4194304, // past every real pid: a group kill reaches nobody
		kill: () => {},
		stdout: mk(outChunks),
		stderr: mk(errChunks),
		exited: Promise.resolve(0),
		exitCode: 0,
	} as FakeProc;
}

/** Valid text mixed with lead bytes, continuation bytes and cut sequences. */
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

/** Longer than drainStderr keeps, so that its cut falls somewhere in the bytes of `fuzzBytes`. */
function longBytes(rand: () => number): Uint8Array {
	const tail = fuzzBytes(rand);
	const fill = new TextEncoder().encode("é 😀 ok\n".repeat(Math.ceil(STDERR_KEEP / 8) + Math.floor(rand() * 40)));
	const after = new TextEncoder().encode("😀 ".repeat(Math.floor((rand() * STDERR_KEEP) / 3)));
	return Uint8Array.from([...fill, ...tail, ...after]);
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

test("fuzz: collectOutput keeps the same text however the stream is split, and drops a sequence cut by the cap", async () => {
	const rand = rng(SEED);
	const caps = [0, 1, 2, 3, 4, 5, 7, 10, 16, 100, 10_000] as const;
	for (let i = 0; i < ITERS; i++) {
		const where = `iter ${i} seed ${SEED}`;
		const bytes = fuzzBytes(rand);
		const cap = pick(rand, caps);
		const { whole, split } = chunkings(bytes, rand);
		const a = await collectOutput(fakeProc(whole, []), { maxBytes: cap, timeoutMs: 5_000 });
		const b = await collectOutput(fakeProc(split, []), { maxBytes: cap, timeoutMs: 5_000 });
		expect(b.out, `${where} chunked === whole (cap ${cap}, bytes ${Buffer.from(bytes).toString("hex")})`).toBe(a.out);
		expect(a.code, `${where} code`).toBe(0);
		expect(a.timedOut, `${where} timedOut`).toBe(false);
		expect(hasLoneSurrogate(a.out), `${where} wire-clean`).toBe(false);
		// The model: the first `cap` bytes, without an incomplete sequence at their
		// end.
		const kept = bytes.subarray(0, Math.min(cap, bytes.length));
		// Output of exactly `cap` bytes counts as cut too.
		const model = decodeKeptPrefix(kept, kept.byteLength >= cap && bytes.byteLength >= cap);
		expect(a.out, `${where} model (cap ${cap}, bytes ${Buffer.from(bytes).toString("hex")})`).toBe(model);
	}
});

/**
 * Decodes `kept` as collectOutput must. At the cap an incomplete sequence at the end, judged by the length its lead
 * byte announces, is dropped whole; below the cap it gives U+FFFD. Invalid bytes elsewhere give U+FFFD in both cases.
 */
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

test("fuzz: collectOutput below the cap decodes like one call of TextDecoder", async () => {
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

test("fuzz: drainStderr keeps the last characters of the output and decodes a sequence cut by the end of the stream", async () => {
	const rand = rng(SEED ^ 0xd12a);
	for (let i = 0; i < ITERS; i++) {
		const where = `iter ${i} seed ${SEED}`;
		const bytes = i % 8 === 0 ? longBytes(rand) : fuzzBytes(rand);
		const { split } = chunkings(bytes, rand);
		const stream = new ReadableStream<Uint8Array>({
			start(c) {
				for (const chunk of split) c.enqueue(chunk);
				c.close();
			},
		});
		let errors = 0;
		const drained = drainStderr(stream, () => true, () => { errors++; });
		// The drain is asynchronous, so poll until it has settled.
		const want = tailModel(bytes, STDERR_KEEP);
		for (let n = 0; n < 200; n++) {
			await new Promise((r) => setTimeout(r, 1));
			if (drained.text() === want) break;
			if (n === 199) expect(drained.text(), `${where} tail`).toBe(want);
		}
		expect(errors, `${where} errors`).toBe(0);
		expect(drained.text().length, `${where} keep bound`).toBeLessThanOrEqual(STDERR_KEEP);
		expect(hasLoneSurrogate(drained.text()), `${where} wire-clean`).toBe(false);
		drained.cancel();
	}
});

test("fuzz: drainStderr never shows a credential its cut or a chunk boundary splits", async () => {
	const rand = rng(SEED ^ 0x5ec);
	const secret = "hunter2secret";
	const shapes = [`--token ${secret} `, `password: "${secret} two" `, `Authorization: Basic ${secret} `, `https://me:${secret}@host `, `{"token":"${secret}"} `] as const;
	const turn = () => new Promise<void>((done) => { setImmediate(done); });
	for (let i = 0; i < Math.ceil(ITERS / 4); i++) {
		const shape = pick(rand, shapes);
		// The end of the text puts the cut anywhere in the credential, or well past it.
		const after = STDERR_KEEP - Math.floor(rand() * (shape.length + 1)) + (rand() < 0.3 ? Math.floor(rand() * 60_000) : 0);
		const full = "line ok\n".repeat(Math.floor(rand() * 4000)) + shape + "done ".repeat(Math.ceil(after / 5)).slice(0, after);
		const where = `iter ${i} seed ${SEED} shape ${shape} after ${after} length ${full.length}`;
		let ctl!: ReadableStreamDefaultController<Uint8Array>;
		const drained = drainStderr(new ReadableStream<Uint8Array>({ start(c) { ctl = c; } }), () => true, () => {});
		const bytes = new TextEncoder().encode(full);
		const start = full.length - after - shape.length;
		for (let off = 0; off < bytes.length;) {
			// Small chunks, read at every boundary, only around the credential.
			const near = off >= start - 5000 && off < start + shape.length;
			const n = near ? pick(rand, [1, 7, 500] as const) : 4096 + Math.floor(rand() * 900);
			ctl.enqueue(bytes.subarray(off, off + n));
			off += n;
			if (off > start && off < start + shape.length + 600) {
				await turn();
				expect(drained.text(), `${where} at ${off}`).not.toContain("hunt");
			}
		}
		ctl.close();
		await turn();
		await turn();
		const text = drained.text();
		expect(text, where).not.toMatch(/hunt|secret/);
		expect(text.length, `${where} keep bound`).toBeLessThanOrEqual(STDERR_KEEP);
		expect(text.length, `${where} keeps its tail`).toBeGreaterThan(STDERR_KEEP - 10);
		expect(redact(full).endsWith(text), `${where} is the redacted tail`).toBe(true);
	}
});

function tailModel(bytes: Uint8Array, keep: number): string {
	const full = redact(new TextDecoder("utf-8").decode(bytes));
	// drainStderr shows the last STDERR_KEEP UTF-16 units of the redacted text.
	let units = full;
	if (units.length > keep) {
		// The cut must not split a surrogate pair.
		let start = units.length - keep;
		const c = units.charCodeAt(start);
		if (c >= 0xdc00 && c <= 0xdfff) start++;
		units = units.slice(start);
	}
	return units;
}

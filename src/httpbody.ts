import { LaunchError } from "./launch.ts";
import { errMessage } from "./log.ts";

/** Byte ceiling for one request body (`src/server.ts` routes read it through `parseBody`). */
export const MAX_BODY_BYTES: number = 512 * 1024;

/** Terminal dimension ceiling (`dim`): past it the caller's fallback sizes the terminal. */
export const MAX_DIM: number = 1000;

/** The dimension `v` names, or `fallback`. Decimal digits only: `Number()` also reads hex
 * (`0x10`), binary and exponent spellings the page never sends, so a crafted value would
 * size the terminal instead of falling back. */
export function dim(v: string | null, fallback: number): number {
	if (v === null || !/^\d+$/.test(v)) return fallback;
	const n = Number(v);
	return n > 0 && n <= MAX_DIM ? n : fallback;
}

/** The last `name` cookie in the header, or `undefined`. Last match wins: another loopback app
 * can plant a same-name cookie (cookies are not port-scoped), and browsers order equal-path
 * cookies by creation time, so a plant made before login precedes the login cookie forever.
 * The login set is the later writer, so the last value is ours; a wrong last value still
 * fails the digest compare (fail-closed). */
export function cookieOf(
	header: string | null,
	name: string,
): string | undefined {
	let found: string | undefined;
	for (const part of (header ?? "").split(";")) {
		const [k, ...v] = part.trim().split("=");
		if (k === name) found = v.join("=");
	}
	return found;
}

/** Release a stream reader's lock, swallowing an already-released lock. Shared by the
 * streaming arms in `src/server.ts` (desktop stdout, terminal pipes), which release
 * their readers in a `finally` exactly as `parseBody` does. */
export function releaseReader(reader: { releaseLock(): void }): void {
	try {
		reader.releaseLock();
	} catch {
		/* already released */
	}
}

/**
 * The request body as parsed JSON (`{}` for an empty or `null` body). Bytes are counted as
 * they arrive and decoded with a fatal UTF-8 decoder, so an oversized or non-UTF-8 body is
 * refused before it buffers without bound; chunk splits inside a multi-byte sequence decode
 * exactly as one shot. Refusals are `LaunchError`s naming the class, never a raw decoder or
 * `SyntaxError` leak.
 */
export async function parseBody(req: Request): Promise<unknown> {
	const reader = req.body?.getReader();
	if (!reader) return {};
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	let text = "";
	let bytes = 0;
	// The lock is released on every exit, success included: a reader left locked pins
	// the request body stream (and the connection behind it) past this handler.
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > MAX_BODY_BYTES) {
				await reader.cancel().catch(() => {});
				throw new LaunchError("request body too large");
			}
			try {
				text += decoder.decode(value, { stream: true });
			} catch (e) {
				await reader.cancel().catch(() => {});
				throw new LaunchError(
					`request body is not valid UTF-8: ${errMessage(e)}`,
				);
			}
		}
		try {
			text += decoder.decode();
		} catch (e) {
			await reader.cancel().catch(() => {});
			throw new LaunchError(
				`request body is not valid UTF-8: ${errMessage(e)}`,
			);
		}
	} finally {
		releaseReader(reader);
	}
	if (!text) return {};
	if (text.startsWith("\uFEFF"))
		throw new LaunchError("request body is not JSON");
	try {
		// A literal `null` body names no fields: hand back the empty object every
		// route's missing-field guard already answers, never a null to dereference.
		return (JSON.parse(text) as unknown) ?? {};
	} catch (e) {
		throw new LaunchError(`request body is not JSON: ${errMessage(e)}`);
	}
}

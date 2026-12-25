import { LaunchError } from "./launcherror.ts";
import { releaseReader } from "./spawn.ts";

/** Byte ceiling for one request body (`src/server.ts` routes read it through `parseBody`). */
export const MAX_BODY_BYTES: number = 512 * 1024;

/** Terminal dimension ceiling (`dim`): past it the caller's fallback sizes the terminal. */
export const MAX_DIM: number = 1000;

/** The dimension `v` names, or `fallback`. Decimal digits only: `Number()` also reads hex
 * (`0x10`), binary and exponent spellings, which the page never sends. */
export function dim(v: string | null, fallback: number): number {
	if (v === null || !/^\d+$/.test(v)) return fallback;
	const n = Number(v);
	return n > 0 && n <= MAX_DIM ? n : fallback;
}

/** The last `name` cookie in the header, or `undefined`. Another loopback app can plant a
 * cookie of the same name (cookies ignore the port), and browsers send cookies of equal path
 * in order of creation: one planted before the sign-in always comes before ours. A wrong last
 * value fails the digest compare. */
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

/**
 * The request body as parsed JSON (`{}` for an empty or `null` body). Bytes are counted as
 * they arrive, so an oversized body is refused before all of it is buffered, and decoded as
 * fatal UTF-8; a sequence split across chunks decodes as in one piece. Every refusal is a
 * `LaunchError` that names the kind of fault, without the parser's message, which would quote the body.
 */
export async function parseBody(req: Request): Promise<unknown> {
	const reader = req.body?.getReader();
	if (!reader) return {};
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	let text = "";
	let bytes = 0;
	// Release the lock on every exit: a locked reader keeps the body stream, and its connection,
	// past this handler.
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
			} catch {
				await reader.cancel().catch(() => {});
				throw new LaunchError("request body is not valid UTF-8");
			}
		}
		try {
			text += decoder.decode();
		} catch {
			await reader.cancel().catch(() => {});
			throw new LaunchError("request body is not valid UTF-8");
		}
	} finally {
		releaseReader(reader);
	}
	if (!text) return {};
	if (text.startsWith("\uFEFF"))
		throw new LaunchError("request body is not JSON");
	try {
		// `null` becomes the empty object, which every route's missing-field check answers.
		return (JSON.parse(text) as unknown) ?? {};
	} catch {
		throw new LaunchError("request body is not JSON");
	}
}

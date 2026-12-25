/**
 * Seeded fuzzing for remote-JSON answer parsers with no prior fuzz target:
 * OTLP trace ingestion (`AgentTraces`, `src/agent-telemetry.ts`), Paseo agent
 * counts / probe line (`src/paseo.ts`), session timeline items
 * (`src/timeline.ts`), and the bounded query parsers (`parseHistoryQuery`
 * `src/history.ts`, `logQuery` `src/log-search.ts`, `nomadLog`
 * `src/nomad.ts`).
 *
 * Shapes come from the committed fixtures that define these wire formats
 * (`tests/fake-sortie` timeline, `tests/agent-telemetry.test.ts` OTLP export,
 * `tests/paseo.test.ts` probe line) — never captured production traffic.
 * Invariants are independent of the implementations: counts recomputed from
 * the generated spans/rows, timeline filtering restated, query acceptance
 * restated from the documented limits. A malformed answer must degrade to
 * null / empty counts / refusal — never throw, pollute, exceed its caps, or
 * lie about a linked run. Byte-cap note: HTTP bodies are capped upstream
 * (`MAX_BODY_BYTES` in `src/httpbody.ts`); the in-process sizes here stay
 * inside what that cap admits once parsed, plus oversized-count shapes the
 * parsers themselves must bound. Set FUZZ_SEED / FUZZ_ITERS to replay.
 */
import { expect, test } from "bun:test";
import { AgentTraces } from "../src/agent-telemetry.ts";
import { parseHistoryQuery } from "../src/history.ts";
import { LogSearch, logQuery } from "../src/log-search.ts";
import { nomadLog } from "../src/nomad.ts";
import { parsePaseoAgents, parsePaseoProbe, validPort } from "../src/paseo.ts";
import { SESSION_ID } from "../src/session.ts";
import { parseInstantMs } from "../instant.ts";
import { timelineItems } from "../src/timeline.ts";
import { fuzzEnv, fuzzIters, pick, rng } from "./fixtures/fuzz-harness.ts";

const SEED = fuzzEnv("FUZZ_SEED", 0x5eed);
const ITERS = fuzzIters(600);

const fixedHex = (rand: () => number, len: number): string => {
	const hex = "0123456789abcdef";
	let s = "";
	for (let i = 0; i < len; i++) s += hex[Math.floor(rand() * 16)];
	// `hex()` in agent-telemetry requires a non-zero digit somewhere.
	return s === "0".repeat(len) ? `1${s.slice(1)}` : s;
};

const protoLookup = "__proto__";

test("fuzz: OTLP ingestion counts only model-valid spans and links only surviving parents", () => {
	const rand = rng(SEED ^ 0x07);
	for (let i = 0; i < ITERS; i++) {
		const session = pick(rand, ["20261211-122115", "1211-122115"] as const);
		const other = "20261211-130000";
		const traces = new AgentTraces();
		const now = 1000 * 60000;
		const reviewTrace = fixedHex(rand, 32);
		const reviewId = fixedHex(rand, 16);
		type ModelSpan = {
			kind: "review" | "agent";
			session: string;
			trace: string;
			id: string;
			parent: string | null;
		};
		const stored: ModelSpan[] = [];
		const seen = new Set<string>();
		const exportSpan = (
			sess: string,
			source: string,
			span: Record<string, unknown>,
		): Record<string, unknown> => ({
			resourceSpans: [
				{
					resource: {
						attributes: [
							{ key: "sortie.session.id", value: { stringValue: sess } },
						],
					},
					scopeSpans: [{ scope: { name: source }, spans: [span] }],
				},
			],
		});
		const n = Math.floor(rand() * 8);
		for (let j = 0; j < n; j++) {
			const source = pick(rand, ["gauntlet", "microagent", "other"] as const);
			const name = pick(rand, [
				"invoke_agent microagent",
				"invoke_agent other",
				"invoke_agent",
				"other",
			] as const);
			const sess = rand() < 0.85 ? session : other;
			const useReviewTrace = rand() < 0.6;
			const traceId = pick(rand, [
				useReviewTrace ? reviewTrace : fixedHex(rand, 32),
				"g".repeat(32),
				"short",
			] as const);
			const spanId = rand() < 0.5 ? reviewId : fixedHex(rand, 16);
			const parentRaw: unknown = pick(rand, [
				reviewId,
				fixedHex(rand, 16),
				"0".repeat(16),
				"",
				null,
				7,
			] as const);
			const span: Record<string, unknown> = { name, traceId, spanId };
			if (rand() < 0.8) span.parentSpanId = parentRaw;
			const kind =
				source === "gauntlet" && name.startsWith("invoke_agent ")
					? "review"
					: source === "microagent" && name === "invoke_agent microagent"
						? "agent"
						: null;
			const hexOk = (v: unknown, len: number): v is string =>
				typeof v === "string" &&
				v.length === len &&
				/^[0-9a-f]+$/.test(v) &&
				/[1-9a-f]/.test(v);
			traces.ingest(exportSpan(sess, source, span), now);
			if (kind && hexOk(traceId, 32) && hexOk(spanId, 16)) {
				const key = `${sess}/${traceId}/${spanId}`;
				if (!seen.has(key)) {
					seen.add(key);
					// Parent is whatever the wire actually carried (assignment above is gated).
					const wireParent: unknown = span.parentSpanId;
					stored.push({
						kind,
						session: sess,
						trace: traceId,
						id: spanId,
						parent: hexOk(wireParent, 16) ? wireParent : null,
					});
				}
			}
		}
		// Random junk payloads must return false, never throw (body() failures are upstream).
		if (rand() < 0.3) {
			const junk = pick(rand, [
				null,
				42,
				"x",
				[],
				{},
				{ resourceSpans: "no" },
				{ resourceSpans: [null, 7, {}] },
			] as const);
			expect(
				() => traces.ingest(junk, now),
				`iter ${i} junk ingest`,
			).not.toThrow();
		}
		const summary = traces.summary([session, other, "__proto__"], now);
		for (const sess of [session, other] as const) {
			const mine = stored.filter((s) => s.session === sess);
			const reviews = mine.filter((s) => s.kind === "review").length;
			const runs = mine.filter((s) => s.kind === "agent").length;
			const byKey = new Map(
				mine.map((s) => [`${s.session}/${s.trace}/${s.id}`, s]),
			);
			const linked = mine.filter(
				(s) =>
					s.kind === "agent" &&
					s.parent !== null &&
					byKey.get(`${s.session}/${s.trace}/${s.parent}`)?.kind === "review",
			).length;
			const got = summary[sess];
			expect(got, `iter ${i} ${sess} present`).toBeDefined();
			if (!got) continue;
			// Empty sessions stay null (never coerced to zero); otherwise exact model counts.
			// Per-field: a kind with no spans stays null even when the other kind ran.
			// linkedRuns counts among runs, so it is 0 when runs exist but none link.
			expect(got.reviews, `iter ${i} ${sess} reviews`).toBe(
				reviews === 0 ? null : reviews,
			);
			expect(got.microagentRuns, `iter ${i} ${sess} runs`).toBe(
				runs === 0 ? null : runs,
			);
			expect(got.linkedRuns, `iter ${i} ${sess} linked`).toBe(
				runs === 0 ? null : linked,
			);
		}
		expect(
			(Object.prototype as Record<string, unknown>).polluted,
			`iter ${i} polluted`,
		).toBeUndefined();
		expect(summary[protoLookup], `iter ${i} proto session`).toEqual({
			reviews: null,
			microagentRuns: null,
			linkedRuns: null,
		});
	}
});

test("fuzz: Paseo probe line and agent rows degrade to null, never throw or invent a port", () => {
	const rand = rng(SEED ^ 0x9a5e);
	const HEX64 = "a".repeat(64);
	for (let i = 0; i < ITERS; i++) {
		const where = `iter ${i} seed ${SEED}`;
		const version = pick(rand, [
			"1.2.3-bun.4",
			"0.0.0-bun.0",
			"999.888.777-bun.12345",
		] as const);
		const portText = pick(rand, [
			"1",
			"7680",
			"65535",
			"0",
			"65536",
			"99999",
			"080",
			"80x",
			"",
			"-1",
			" 80",
		] as const);
		const hex = pick(rand, [
			HEX64,
			"a".repeat(63),
			"a".repeat(65),
			"A".repeat(64),
			"g".repeat(64),
		] as const);
		const suffix = pick(rand, ["\n", "", "\r\n", "\nextra\n"] as const);
		const line = `${version}-${hex} ${portText}${suffix}`;
		const got = parsePaseoProbe(line);
		const expectOk =
			(suffix === "\n" || suffix === "\r\n") &&
			/^[0-9]+\.[0-9]+\.[0-9]+-bun\.[0-9]+$/.test(version) &&
			hex === HEX64 &&
			/^\d{1,5}$/.test(portText) &&
			validPort(Number(portText));
		if (expectOk)
			expect(got, `${where} probe ${JSON.stringify(line)}`).toEqual({
				version,
				port: Number(portText),
			});
		else
			expect(
				got,
				`${where} probe refused ${JSON.stringify(line.slice(0, 120))}`,
			).toBeNull();

		// Agent rows: mixed statuses, hostile rows, torn JSON. Model restates
		// parsePaseoAgents: null unless the text parses to an array whose every
		// row has a string status; then exact counts.
		const rows: unknown[] = [];
		let running = 0;
		for (let j = 0, n = Math.floor(rand() * 6); j < n; j++) {
			const status = pick(rand, [
				"running",
				"idle",
				"RUNNING",
				"",
				42,
				null,
			] as const);
			const row: unknown =
				rand() < 0.15
					? pick(rand, [null, 42, "x"] as const)
					: { status, pid: j };
			rows.push(row);
			if (
				row !== null &&
				typeof row === "object" &&
				(row as { status?: unknown }).status === "running"
			)
				running++;
		}
		const allStringStatus = rows.every(
			(r) =>
				r !== null &&
				typeof r === "object" &&
				typeof (r as { status?: unknown }).status === "string",
		);
		const torn = rand() < 0.15;
		const text = torn
			? JSON.stringify(rows).slice(0, Math.floor(rand() * 20))
			: JSON.stringify(rows);
		const agents = parsePaseoAgents(text);
		if (!torn && allStringStatus)
			expect(agents, `${where} agents exact`).toEqual({
				total: rows.length,
				running,
			});
		else if (!torn) expect(agents, `${where} agents refused`).toBeNull();
		else
			expect(agents, `${where} torn agents refused-or-exact`).toSatisfy(
				(a: unknown) =>
					a === null ||
					(a as { total: number; running: number }).total === rows.length,
			);
		if (agents)
			expect(
				agents.running <= agents.total && agents.total >= 0,
				`${where} agents bounds`,
			).toBe(true);
	}
	// validPort boundaries, independent model.
	for (const v of [
		0,
		1,
		65535,
		65536,
		-1,
		1.5,
		NaN,
		Infinity,
		"7680",
		null,
		undefined,
	]) {
		expect(validPort(v), `validPort ${String(v)}`).toBe(
			typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 65535,
		);
	}
});

const TIMELINE_ACTIONS = [
	"started",
	"exited",
	"token=supersecretvalue",
	"--token hunter2secret-value",
	"",
	"x".repeat(2000),
	"a\u2028b",
	"safe",
] as const;

test("fuzz: timeline items keep only matching valid events, redacted and truncated, last 100", () => {
	const rand = rng(SEED ^ 0x71e1);
	const id = "20261211-122115";
	for (let i = 0; i < ITERS; i++) {
		const where = `iter ${i} seed ${SEED}`;
		const n = Math.floor(rand() * 130);
		const items: unknown[] = [];
		for (let j = 0; j < n; j++) {
			const keep = rand() < 0.55;
			const time = pick(rand, [
				"2026-12-11T12:21:15Z",
				"2026-12-11T12:21:15+01:00",
				"yesterday",
				"",
				"2026-02-30T00:00:00Z",
			] as const);
			const exit = pick(rand, [null, 0, 7, -1, 1.5, 2 ** 53, "7"] as const);
			items.push({
				id: keep ? id : pick(rand, ["20261211-130000", 42, null] as const),
				time,
				action: pick(rand, [...TIMELINE_ACTIONS] as const),
				exit_code: exit,
				extra: "ignored",
			});
		}
		const got = timelineItems({ items }, id);
		expect(got, `${where} present`).not.toBeNull();
		if (!got) continue;
		expect(got.length, `${where} cap`).toBeLessThanOrEqual(100);
		// The documented window is this session's latest events: keep every valid
		// event for the session, then slice — the raw page is not sliced first, or
		// other sessions' tail events evict this machine's own latest events.
		const keptModel = items.filter((raw) => {
			const e = raw as Record<string, unknown>;
			return (
				e.id === id &&
				typeof e.time === "string" &&
				parseInstantMs(e.time) !== null &&
				typeof e.action === "string" &&
				(e.exit_code === null ||
					(typeof e.exit_code === "number" &&
						Number.isSafeInteger(e.exit_code)))
			);
		}).slice(-100);
		expect(got.length, `${where} model count`).toBe(keptModel.length);
		got.forEach((e, k) => {
			// Timeline stamps canonicalize to UTC (see src/timeline.ts): the kept
			// instant, not the remote spelling, is what the browser renders.
			const keptAt = parseInstantMs((keptModel[k] as { time: string }).time);
			if (keptAt !== null) expect(e.time, `${where} time`).toBe(new Date(keptAt).toISOString());
			expect(e.exit_code, `${where} exit`).toBe(
				(keptModel[k] as { exit_code: number | null }).exit_code,
			);
			expect(
				new TextEncoder().encode(e.action).length,
				`${where} action bytes`,
			).toBeLessThanOrEqual(120);
			expect(
				e.action.includes("hunter2secret-value") ||
					e.action.includes("supersecretvalue"),
				`${where} secret`,
			).toBe(false);
			// Re-encoding the action must round-trip: no lone surrogate may
			// survive to the wire, where UTF-8 encoding would manufacture
			// U+FFFD. `toBeDefined()` on this boolean passed for false too.
			expect(e.action.isWellFormed(), `${where} action re-encoded ${k}`).toBe(true);
			expect(
				new TextDecoder("utf-8", { fatal: true }).decode(
					new TextEncoder().encode(e.action),
				),
				`${where} action wire round-trip ${k}`,
			).toBe(e.action);
		});
		// Non-array items / missing doc degrade to null, never throw.
		expect(
			timelineItems(pick(rand, [null, 42, {}, { items: "no" }] as const), id),
			`${where} junk`,
		).toBeNull();
		expect(
			(Object.prototype as Record<string, unknown>).polluted,
			`${where} polluted`,
		).toBeUndefined();
	}
});

test("fuzz: history/log/nomad query parsers accept only their documented shapes", () => {
	const rand = rng(SEED ^ 0x9e57);
	const goodId = "20261211-122115";
	for (let i = 0; i < ITERS; i++) {
		const where = `iter ${i} seed ${SEED}`;
		const ids = pick(rand, [
			[goodId],
			[goodId, "20261211-130000"],
			[],
			Array.from({ length: 9 }, () => goodId),
			["bad"],
			[goodId, "x".repeat(5000)],
			["__proto__"],
		] as const);
		const range = pick(rand, [
			"1h",
			"24h",
			"7d",
			"1y",
			"",
			"__proto__",
		] as const);
		const metric: string = pick(rand, [
			"cpu",
			"memory",
			"gpu",
			"workloadCpu",
			"workloadMemory",
			"__proto__",
			"bogus",
		] as const);
		const workload = pick(rand, [
			"",
			"gauntlet",
			"x".repeat(81),
			"é".repeat(50),
		] as const);
		const q = new URLSearchParams({
			ids: [...ids].join(","),
			range,
			metric,
			...(workload ? { workload } : {}),
			alerts: pick(rand, ["1", "0", "true"] as const),
		});
		const got = parseHistoryQuery(q);
		const parsedIds = [...new Set([...ids].join(",").split(","))];
		const idsOk =
			parsedIds.length <= 8 && parsedIds.every((v) => SESSION_ID.test(v));
		const fieldsOk = workload
			? (metric as string) === "workloadCpu" ||
				(metric as string) === "workloadMemory"
			: [
					"cpu",
					"memory",
					"diskRead",
					"diskWrite",
					"networkIn",
					"networkOut",
					"gpu",
					"gpuMemory",
					"gpuTemperature",
				].includes(metric);
		const workloadOk =
			!workload || new TextEncoder().encode(workload).length <= 80;
		const rangeOk = range === "1h" || range === "24h" || range === "7d";
		if (idsOk && fieldsOk && workloadOk && rangeOk) {
			expect(
				got,
				`${where} history accepted ids=${ids.length} ${range}/${metric}`,
			).not.toBeNull();
			if (got) {
				expect(
					got.ids.every((v) => SESSION_ID.test(v)),
					`${where} history ids valid`,
				).toBe(true);
				expect(got.ids.length, `${where} history ids cap`).toBeLessThanOrEqual(
					8,
				);
				expect(
					[3600000, 86400000, 7 * 86400000].includes(got.range),
					`${where} history range`,
				).toBe(true);
			}
		} else
			expect(
				got,
				`${where} history refused ${range}/${metric}/wl=${workload.length}`,
			).toBeNull();

		const level = pick(rand, [
			"info",
			"warn",
			"error",
			"debug",
			"INFO",
			"",
			"bogus",
		] as const);
		const rid = pick(rand, [
			"abc-1",
			"",
			"x".repeat(65),
			"has space",
			"a/b",
			"ünïcode",
		] as const);
		const text = pick(rand, ["needle", "NEEDLE", "", "x".repeat(300)] as const);
		const lq = logQuery(
			new URLSearchParams({ q: text, level, rid, extra: "ignored" }),
		);
		const lOk =
			text.trim().length <= 256 &&
			(level === "" || ["debug", "info", "warn", "error"].includes(level)) &&
			(rid === "" || /^[A-Za-z0-9._-]{1,64}$/.test(rid));
		if (lOk) {
			expect(lq, `${where} log accepted`).not.toBeNull();
			if (lq) {
				const search = new LogSearch();
				search.append({
					ts: "2026-12-11T00:00:00Z",
					level: (level || "info") as never,
					msg: "a NEEDLE here",
					rid: rid || "r1",
				});
				const hits = search.search(lq).items;
				expect(hits.length, `${where} log hits`).toBeLessThanOrEqual(1);
				expect(
					hits.every((h) => h.msg.includes("NEEDLE") || !lq.q),
					`${where} log match`,
				).toBe(true);
			}
		} else expect(lq, `${where} log refused`).toBeNull();

		const alloc = pick(rand, [
			"123e4567-e89b-12d3-a456-426614174000",
			"bad",
			"",
			"x".repeat(200),
		] as const);
		const task = pick(rand, [
			"web",
			"bad task",
			"",
			"a".repeat(129),
			"ok_task-1.2",
		] as const);
		const stream = pick(rand, ["stdout", "stderr", "other", ""] as const);
		const nl = nomadLog(
			new URLSearchParams({ allocation: alloc, task, stream }),
		);
		const nOk =
			/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(alloc) &&
			/^[a-zA-Z0-9_.-]{1,128}$/.test(task) &&
			(stream === "stdout" || stream === "stderr");
		if (nOk)
			expect(nl, `${where} nomad accepted`).toEqual({
				allocation: alloc,
				task,
				stream,
			});
		else expect(nl, `${where} nomad refused`).toBeNull();
	}
});

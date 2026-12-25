import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { logQuery, LogSearch } from "../src/log-search.ts";
import { startServer } from "../src/server.ts";
import { timelineItems } from "../src/timeline.ts";
import { parseSchema, sortieJSON } from "../src/sortie.ts";

const id = "20261211-122115";

test("structured log search caps storage and results and combines case-insensitive text with exact fields", () => {
  const search = new LogSearch();
  for (let i = 0; i < 1025; i++) search.append({ ts: "", level: "warn", msg: "Review failed", rid: String(i) });
  expect(search.search(defined(logQuery(new URLSearchParams("q=REVIEW&level=warn&rid=0")))).items).toEqual([]);
  expect(search.search(defined(logQuery(new URLSearchParams("q=REVIEW&level=warn&rid=1")))).items).toMatchObject([{ rid: "1" }]);
  const latest = search.search(defined(logQuery(new URLSearchParams())));
  expect(latest.items).toHaveLength(100);
  expect(latest.items[0]?.rid).toBe("1024");
  expect(latest.more).toBe(true);
  // Exactly the limit is everything: only a match that was left out counts as more.
  const full = new LogSearch();
  for (let i = 0; i < 100; i++) full.append({ ts: "", level: "warn", msg: "Review failed", rid: String(i) });
  full.append({ ts: "", level: "info", msg: "other" });
  expect(full.search(defined(logQuery(new URLSearchParams("level=warn"))))).toMatchObject({ items: { length: 100 }, more: false });
  expect(logQuery(new URLSearchParams("level=WRONG"))).toBeNull();
  // rid is an exact-match filter over request ids (requestId admits [A-Za-z0-9._-]{1,64}):
  // a malformed rid must reject the whole query (400), never silently match nothing/then all rows.
  expect(logQuery(new URLSearchParams("rid=a/b"))).toBeNull();
  expect(logQuery(new URLSearchParams("rid=has spaces"))).toBeNull();
  expect(logQuery(new URLSearchParams(`rid=${"a".repeat(65)}`))).toBeNull();
  expect(logQuery(new URLSearchParams("rid="))).toEqual({ q: "", level: "", rid: "" });
  expect(logQuery(new URLSearchParams("rid=abc-123_OK."))).toEqual({ q: "", level: "", rid: "abc-123_OK." });
  expect(logQuery(new URLSearchParams("level=INFO"))).toBeNull();
  expect(logQuery(new URLSearchParams("level=info"))).toEqual({ q: "", level: "info", rid: "" });
});

test("log search folds each entry once at append: a later search matches its pre-folded fields, ring wrap included", () => {
  // Fold-at-append is only sound if every slot's folded fields travel with its row across
  // ring wraps: appending past capacity overwrites the oldest slot's row and folded fields
  // together, so a stale fold can never answer for a successor row.
  const search = new LogSearch();
  for (let i = 0; i < 1025; i++) search.append({ ts: "", level: "info", msg: i === 0 ? "needle-first" : "hay", rid: String(i) });
  // Row 0 was overwritten by row 1024 at slot 0: its needle is gone with it.
  expect(search.search(defined(logQuery(new URLSearchParams("q=needle-first")))).items).toEqual([]);
  expect(search.search(defined(logQuery(new URLSearchParams("q=hay&rid=1024")))).items).toMatchObject([{ rid: "1024" }]);
  // A query spanning two fields must not match: folds stay per field.
  const span = new LogSearch();
  span.append({ ts: "", level: "info", msg: "alpha", route: "beta" });
  expect(span.search(defined(logQuery(new URLSearchParams({ q: "alpha\nbeta" })))).items).toEqual([]);
  expect(span.search(defined(logQuery(new URLSearchParams("q=alpha")))).items).toHaveLength(1);
});

test("log search folds a lone-surrogate query to the U+FFFD its stored row carries", () => {
  // Stored rows clean lone surrogates at append (`truncateUtf8`); the query fold cleans
  // first too, so the two spellings of the same broken byte pair instead of stranding.
  const search = new LogSearch();
  search.append({ ts: "", level: "info", msg: "bad \ud800 byte" });
  expect(search.search(defined(logQuery(new URLSearchParams({ q: "\ud800" })))).items).toHaveLength(1);
  expect(search.search(defined(logQuery(new URLSearchParams({ q: "�" })))).items).toHaveLength(1);
  expect(defined(logQuery(new URLSearchParams({ q: "a\ud800b" }))).q).toBe("a�b");
});

test("log search drops invisible format characters on both sides: a pasted query still matches", () => {
  // trim() does not remove U+200B (not White_Space), nor any of these mid-string, so a query
  // copied from a page using them as padding/separators stranded as a spelling no plain row
  // carries. The whole invisible-format class folds away (src/log-search.ts fold), not just
  // zero-width space: a ZWJ joining two letters folds to the plain pair too.
  const search = new LogSearch();
  search.append({ ts: "", level: "info", msg: "hello world" });
  expect(search.search(defined(logQuery(new URLSearchParams({ q: "\u200bhello\u200b" })))).items).toHaveLength(1);
  expect(search.search(defined(logQuery(new URLSearchParams({ q: "hel\u200blo" })))).items).toHaveLength(1);
  expect(defined(logQuery(new URLSearchParams({ q: "\u200bhello" }))).q).toBe("hello");
  for (const ch of ["\u200c", "\u200d", "\u2060", "\ufeff", "\u00ad", "\ufe0f"]) {
    expect(search.search(defined(logQuery(new URLSearchParams({ q: `hel${ch}lo` })))).items).toHaveLength(1);
    expect(defined(logQuery(new URLSearchParams({ q: `hel${ch}lo` }))).q).toBe("hello");
  }
  const joined = new LogSearch();
  joined.append({ ts: "", level: "info", msg: "hel\u200dlo" });
  expect(joined.search(defined(logQuery(new URLSearchParams({ q: "hello" })))).items).toHaveLength(1);
});

test("the log ring never serves a stack field to the page", () => {
  const search = new LogSearch();
  search.append({ ts: "", level: "error", msg: "x", error: "boom", stack: "at f (/home/op/.sortie/internal.ts:1:1)" });
  const [row] = search.search(defined(logQuery(new URLSearchParams()))).items;
  expect(row?.error).toBe("boom");
  expect(row && "stack" in row).toBe(false);
});

test("the log ring stores a __proto__ field as data on a null-prototype row, never as the row's prototype", () => {
  const search = new LogSearch();
  // A parsed-JSON-shaped entry: `__proto__` as an own data key, like the fuzz feeds `logLine`.
  search.append(JSON.parse('{"ts":"","level":"info","msg":"x","__proto__":{"polluted":1},"constructor":"c"}') as never);
  const [row] = search.search(defined(logQuery(new URLSearchParams()))).items;
  expect(row && Object.getPrototypeOf(row)).toBeNull();
expect(row && Object.hasOwn(row, "__proto__")).toBe(true);
  // eslint-disable-next-line no-proto -- reading the stored data key back, not the prototype accessor
  expect(JSON.parse(JSON.stringify(row))["__proto__"]).toEqual({ polluted: 1 });
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

test("log search folds NFC, full case folding and sigma: NFD, ß and final-sigma spellings match", () => {
  const search = new LogSearch();
  search.append({ ts: "", level: "info", msg: "Café Straße ΟΣ" });
  // NFD query (e + combining acute) against the NFC row, ß against ss, medial σ against final ς.
  expect(search.search(defined(logQuery(new URLSearchParams({ q: "Cafe\u0301" })))).items).toHaveLength(1);
  expect(search.search(defined(logQuery(new URLSearchParams({ q: "STRASSE" })))).items).toHaveLength(1);
  expect(search.search(defined(logQuery(new URLSearchParams({ q: "οσ" })))).items).toHaveLength(1);
  // Capital ẞ (U+1E9E) lowers to ß first; only a second upper+lower round expands it to ss,
  // so every spelling of the sharp s finds the same row.
  for (const q of ["\u1e9e", "SS", "ß"]) expect(search.search(defined(logQuery(new URLSearchParams({ q })))).items).toHaveLength(1);
  const sharp = new LogSearch();
  sharp.append({ ts: "", level: "info", msg: "x \u1e9e y" });
  expect(sharp.search(defined(logQuery(new URLSearchParams({ q: "SS" })))).items).toHaveLength(1);
  expect(sharp.search(defined(logQuery(new URLSearchParams({ q: "ß" })))).items).toHaveLength(1);
  // The 256 limit counts the folded form in UTF-8 bytes: 129 ß fold to 258 bytes of "ss".
  expect(logQuery(new URLSearchParams({ q: "ß".repeat(129) }))).toBeNull();
  expect(logQuery(new URLSearchParams({ q: "ß".repeat(128) }))).not.toBeNull();
});

test("the log-search inputs carry no maxlength: it counts UTF-16 units, the server caps bytes and ASCII", async () => {
  // maxlength="256" stopped a typist at 128 astral characters (256 UTF-16 units) though the
  // server byte cap admits them, yet admitted 200 two-byte characters (400 bytes) the server
  // then refuses wholesale; logQuery's folded-byte cap is the one authority, like preset-name.
  const src = await Bun.file(join(import.meta.dir, "..", "web", "operations.ts")).text();
  const form = src.slice(src.indexOf("log-search-form"), src.indexOf("</form>"));
  expect(form).toContain('name="q"');
  expect(form).not.toContain("maxlength");
});

test("the timeline validates dates and discards events from other sessions", () => {
  const event = { id, time: "2026-12-11T12:21:15Z", action: "token=private", exit_code: null };
  expect(timelineItems({ items: [event, { ...event, id: "20261211-130000" }, { ...event, time: "yesterday" }] }, id))
    .toEqual([{ time: "2026-12-11T12:21:15.000Z", action: "token=[redacted]", exit_code: null }]);
  // An offset stamp canonicalizes to UTC: two instants in the fall-back repeated
  // hour (01:30 EDT -04:00 and 01:30 EST -05:00) must not round-trip to one string.
  const repeated = [
    { id, time: "2026-11-01T01:30:00-04:00", action: "a", exit_code: null },
    { id, time: "2026-11-01T01:30:00-05:00", action: "b", exit_code: null },
  ];
  expect(timelineItems({ items: repeated }, id)?.map((e) => e.time))
    .toEqual(["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]);
  // Edge years: year 0000 at +14:00 canonicalizes to year -1, 9999 at -14:00 to
  // year 10000 — spellings `parseInstantMs` rejects, so the event drops like any
  // stamp naming no wire-holdable instant instead of emitting an unparseable form.
  const edge = [
    { id, time: "0000-01-01T00:00:00+14:00", action: "a", exit_code: null },
    { id, time: "9999-12-31T23:59:59-14:00", action: "b", exit_code: null },
    { id, time: "2026-12-11T12:21:15Z", action: "c", exit_code: null },
  ];
  expect(timelineItems({ items: edge }, id)?.map((e) => e.action)).toEqual(["c"]);
});

test("the cockpit can pivot from a fixture timeline read to its request log", async () => {
  const cfg = { port: 0, sortie: join(import.meta.dir, "fixtures", "fake-sortie"), intervalS: 2, profilesDir: import.meta.dir };
  const schema = await sortieJSON(cfg, ["schema"]);
  if (!schema.ok) throw new Error(schema.message);
  const server = startServer(cfg, parseSchema(schema.data), "fixture-token");
  const base = `http://127.0.0.1:${server.port}`;
  const cookie = "sortie_manager=fixture-token";
  try {
    expect((await fetch(`${base}/api/sessions/${id}/timeline`)).status).toBe(401);
    const timeline = await fetch(`${base}/api/sessions/${id}/timeline`, {
      headers: { cookie, "x-request-id": "history-fixture" },
    });
    expect(timeline.status).toBe(200);
    expect(await timeline.json()).toEqual({ items: [
      { time: "2026-12-11T12:21:15.000Z", action: "started", exit_code: null },
      { time: "2026-12-11T12:22:45.000Z", action: "exited", exit_code: 7 },
    ] });
    expect((await fetch(`${base}/api/logs`)).status).toBe(401);
    const logs = await fetch(`${base}/api/logs?rid=history-fixture&level=info&q=timeline`, { headers: { cookie } });
    expect(logs.status).toBe(200);
    expect(await logs.json()).toMatchObject({ items: [{ rid: "history-fixture", route: "/api/sessions/:id/timeline", status: 200 }] });
  } finally {
    await server.stop(true);
  }
});

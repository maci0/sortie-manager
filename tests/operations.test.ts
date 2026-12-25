import { defined } from "../defined.ts";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { logQuery, LogSearch } from "../src/log-search.ts";
import { startServer } from "../src/server.ts";
import { timelineItems } from "../src/timeline.ts";
import { parseSchema, sortieJSON } from "../src/sortie.ts";

const id = "20261211-122115";

test("log search keeps 1024 entries, gives back 100, and joins text in any case with exact fields", () => {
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
  // Request ids are [A-Za-z0-9._-]{1,64} (`requestId`). Anything else refuses the query, for an answer of no row,
  // or of all of them, would hide the mistake.
  expect(logQuery(new URLSearchParams("rid=a/b"))).toBeNull();
  expect(logQuery(new URLSearchParams("rid=has spaces"))).toBeNull();
  expect(logQuery(new URLSearchParams(`rid=${"a".repeat(65)}`))).toBeNull();
  expect(logQuery(new URLSearchParams("rid="))).toEqual({ q: "", level: "", rid: "" });
  expect(logQuery(new URLSearchParams("rid=abc-123_OK."))).toEqual({ q: "", level: "", rid: "abc-123_OK." });
  expect(logQuery(new URLSearchParams("level=INFO"))).toBeNull();
  expect(logQuery(new URLSearchParams("level=info"))).toEqual({ q: "", level: "info", rid: "" });
});

test("an entry that leaves the log ring takes its search text along, and each field is searched alone", () => {
  // The text is folded once, when the entry comes in, and lies beside it in the ring.
  const search = new LogSearch();
  for (let i = 0; i < 1025; i++) search.append({ ts: "", level: "info", msg: i === 0 ? "needle-first" : "hay", rid: String(i) });
  // Entry 1024 has taken the place of entry 0.
  expect(search.search(defined(logQuery(new URLSearchParams("q=needle-first")))).items).toEqual([]);
  expect(search.search(defined(logQuery(new URLSearchParams("q=hay&rid=1024")))).items).toMatchObject([{ rid: "1024" }]);
  // No query matches across two fields.
  const span = new LogSearch();
  span.append({ ts: "", level: "info", msg: "alpha", route: "beta" });
  expect(span.search(defined(logQuery(new URLSearchParams({ q: "alpha\nbeta" })))).items).toEqual([]);
  expect(span.search(defined(logQuery(new URLSearchParams("q=alpha")))).items).toHaveLength(1);
});

test("a lone surrogate in a query finds the U+FFFD that stands for it in the log", () => {
  // `truncateUtf8` replaces it when the entry comes in.
  const search = new LogSearch();
  search.append({ ts: "", level: "info", msg: "bad \ud800 byte" });
  expect(search.search(defined(logQuery(new URLSearchParams({ q: "\ud800" })))).items).toHaveLength(1);
  expect(search.search(defined(logQuery(new URLSearchParams({ q: "�" })))).items).toHaveLength(1);
  expect(defined(logQuery(new URLSearchParams({ q: "a\ud800b" }))).q).toBe("a�b");
});

test("log search skips invisible format characters, in the query and in the log", () => {
  // Text copied from a page may hold them, and `trim()` leaves even U+200B at the ends.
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

test("a __proto__ field of a log entry is stored as data, not as a prototype", () => {
  const search = new LogSearch();
  // JSON.parse makes `__proto__` a key of the object's own.
  search.append(JSON.parse('{"ts":"","level":"info","msg":"x","__proto__":{"polluted":1},"constructor":"c"}') as never);
  const [row] = search.search(defined(logQuery(new URLSearchParams()))).items;
  expect(row && Object.getPrototypeOf(row)).toBeNull();
  expect(row && Object.hasOwn(row, "__proto__")).toBe(true);
  // eslint-disable-next-line no-proto -- reading the stored data key back, not the prototype accessor
  expect(JSON.parse(JSON.stringify(row))["__proto__"]).toEqual({ polluted: 1 });
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

test("log search finds a word in every spelling: NFC and NFD, ß and ss, both small sigmas", () => {
  const search = new LogSearch();
  search.append({ ts: "", level: "info", msg: "Café Straße ΟΣ" });
  // NFD query (e + combining acute) against the NFC row, ß against ss, medial σ against final ς.
  expect(search.search(defined(logQuery(new URLSearchParams({ q: "Cafe\u0301" })))).items).toHaveLength(1);
  expect(search.search(defined(logQuery(new URLSearchParams({ q: "STRASSE" })))).items).toHaveLength(1);
  expect(search.search(defined(logQuery(new URLSearchParams({ q: "οσ" })))).items).toHaveLength(1);
  // Capital ẞ (U+1E9E) lowers to ß, and only a second round of upper and lower makes that ss.
  for (const q of ["\u1e9e", "SS", "ß"]) expect(search.search(defined(logQuery(new URLSearchParams({ q })))).items).toHaveLength(1);
  const sharp = new LogSearch();
  sharp.append({ ts: "", level: "info", msg: "x \u1e9e y" });
  expect(sharp.search(defined(logQuery(new URLSearchParams({ q: "SS" })))).items).toHaveLength(1);
  expect(sharp.search(defined(logQuery(new URLSearchParams({ q: "ß" })))).items).toHaveLength(1);
  // The 256 limit counts the folded form in UTF-8 bytes: 129 ß fold to 258 bytes of "ss".
  expect(logQuery(new URLSearchParams({ q: "ß".repeat(129) }))).toBeNull();
  expect(logQuery(new URLSearchParams({ q: "ß".repeat(128) }))).not.toBeNull();
});

test("the inputs of the log search have no maxlength", async () => {
  // maxlength counts UTF-16 units and `logQuery` the folded text in UTF-8 bytes: 200 two-byte characters pass a
  // maxlength of 256, and the server refuses their 400 bytes.
  const src = await Bun.file(join(import.meta.dir, "..", "web", "operations.ts")).text();
  const form = src.slice(src.indexOf("log-search-form"), src.indexOf("</form>"));
  expect(form).toContain('name="q"');
  expect(form).not.toContain("maxlength");
});

test("the timeline validates dates and discards events from other sessions", () => {
  const event = { id, time: "2026-12-11T12:21:15Z", action: "token=private", exit_code: null };
  expect(timelineItems({ items: [event, { ...event, id: "20261211-130000" }, { ...event, time: "yesterday" }] }, id))
    .toEqual([{ time: "2026-12-11T12:21:15.000Z", action: "token=[redacted]", exit_code: null }]);
  // Times are sent in UTC, so the two 01:30 of the night the clocks go back (-04:00 and -05:00) stay apart.
  const repeated = [
    { id, time: "2026-11-01T01:30:00-04:00", action: "a", exit_code: null },
    { id, time: "2026-11-01T01:30:00-05:00", action: "b", exit_code: null },
  ];
  expect(timelineItems({ items: repeated }, id)?.map((e) => e.time))
    .toEqual(["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]);
  // In UTC, year 0000 at +14:00 is year -1 and 9999 at -14:00 is year 10000. `parseInstantMs` reads neither, so
  // these events are left out.
  const edge = [
    { id, time: "0000-01-01T00:00:00+14:00", action: "a", exit_code: null },
    { id, time: "9999-12-31T23:59:59-14:00", action: "b", exit_code: null },
    { id, time: "2026-12-11T12:21:15Z", action: "c", exit_code: null },
  ];
  expect(timelineItems({ items: edge }, id)?.map((e) => e.action)).toEqual(["c"]);
});

test("the request id of a timeline read finds its line in the log", async () => {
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

test("refreshTimeline re-enables Refresh without painting stale data when the selected machine changes mid-flight", async () => {
  const { mountOperations } = await import("../web/operations.ts");
  const { held, installDom, settle } = await import("./fixtures/fake-dom.ts");
  const dom = installDom();
  try {
    dom.document.body.insertAdjacentHTML("beforeend", `<details id="log-search"></details><details id="job-timeline"></details>`);
    let currentId = "20261211-122115";
    const replies: ReturnType<typeof held<unknown>>[] = [];
    const api = <T>() => {
      const r = held<unknown>();
      replies.push(r);
      return r.promise as Promise<T>;
    };
    mountOperations(api, () => currentId, (iso) => iso);
    const timeline = dom.get("job-timeline");
    const refresh = dom.get("job-timeline-refresh");
    const results = dom.get("job-timeline-results");
    const status = dom.get("job-timeline-status");

    // Case 1: resolve after switching machine.
    timeline.open = true;
    timeline.fire("toggle");
    expect(refresh.disabled).toBe(true);
    expect(refresh.textContent).toBe("Reading…");
    currentId = "20261211-130000";
    replies[0]?.resolve({ items: [{ time: "2026-12-11T12:21:15Z", action: "stale-action", exit_code: null }] });
    await settle();
    expect(refresh.disabled).toBe(false);
    expect(refresh.textContent).toBe("Refresh");
    expect(refresh.hasAttribute("aria-busy")).toBe(false);
    expect(results.textContent).toBe("");

    // Case 2: reject after switching machine.
    refresh.click();
    expect(refresh.disabled).toBe(true);
    currentId = "20261211-140000";
    replies[1]?.reject(new Error("boom"));
    await settle();
    expect(refresh.disabled).toBe(false);
    expect(refresh.textContent).toBe("Refresh");
    expect(refresh.hasAttribute("aria-busy")).toBe(false);
    expect(status.classList.contains("bad")).toBe(false);
  } finally {
    dom.restore();
  }
});

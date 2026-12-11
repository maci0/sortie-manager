import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Goal: pin the friction fixes from the UX pass so a rebuild cannot silently
// reintroduce them. Static source pins (the harness has no DOM), in the style
// of a11y.test.ts / alerts.test.ts.

const app = readFileSync("web/app.ts", "utf8");

test("byte sizes name PiB past TiB and huge KiB counters never overflow through v * 1024", () => {
  expect(app).toContain('"PiB"');
  expect(app).toContain("bytes(v, \"\", 1)");
  expect(app).not.toContain("bytes(v * 1024)");
});

test("a failed boot offers a retry instead of a dead end", () => {
  const boot = app.slice(app.indexOf("async function boot"), app.indexOf("syncModeRadios();", app.indexOf("async function boot")));
  expect(boot).toContain("location.reload()");
  expect(boot).toContain("startup failed:");
});

test("boot fetches meta in parallel with the first fleet paint, not before it", () => {
  const boot = app.slice(app.indexOf("async function boot"));
  // The meta fetch is claimed (bootMeta) without awaiting it; the first fleet poll runs
  // before `await metaReady` gates timer installation, so the fleet no longer waterfalls
  // behind a response only dialogs and the version suffix need.
  expect(boot).toContain("bootMeta = (async");
  expect(boot.indexOf("await refreshFleet()")).toBeLessThan(boot.indexOf("await metaReady"));
  expect(app).toContain("meta ? `${items.length} machine");
});

test("the fleet list loads before it claims the fleet is empty", () => {
  expect(app).toContain("let fleetLoaded = false");
  expect(app).toContain("fleetLoaded = true");
  expect(app).toContain('"Reading the fleet…"');
  expect(app).toContain("Launch a machine");
});

test("a second bulk click during a run says why nothing happened", () => {
  expect(app).toContain("a bulk action is already running; wait for it to finish");
  const bulkFn = app.slice(app.indexOf("async function bulk(verb"), app.indexOf("async function bulkOnce"));
  expect(bulkFn).toContain("syncBulk()");
});

test("bulk button titles track the live disabled reason", () => {
  expect(app).toContain('bulking ? "Wait for the running bulk action to finish"');
});

test("dialog-open failures reach the fleet status line, not a closed dialog", () => {
  expect(app).toContain('guard(openProfiles(), "action-status")');
  expect(app).toContain('guard(openLaunch(), "action-status")');
});

test("check and update are offered only on a running gauntlet machine", () => {
  expect(app).toContain("function syncGauntletActions(");
  expect(app).toContain('i.profile === "gauntlet" && i.machine === "running"');
  expect(app).toContain("syncGauntletActions(i)");
});

test("closing the launch dialog keeps the half-typed spec", () => {
  expect(app).toContain("LAUNCH_DRAFT_KEY");
  expect(app).toContain("function storeLaunchDraft()");
  expect(app).toContain('addEventListener("close", storeLaunchDraft)');
});

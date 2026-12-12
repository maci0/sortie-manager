import { expect, test } from "bun:test";
import { componentsScript } from "../src/components.ts";
import { journalScript } from "../src/gauntlet.ts";
import { scrapeScript } from "../src/metrics.ts";
import { paseoProbe } from "../src/paseo.ts";
import { probeScript } from "../src/probes.ts";
import { requireSessionId, SESSION_ID } from "../src/session.ts";

// Direct pin for the shared shell-splice guard (`src/session.ts`). Every remote
// script builder calls `requireSessionId` before splicing its id into a shell
// command, and `sortie.test.ts` pins `SESSION_ID` itself — but no test called
// the guard directly, so a guard that stopped throwing (or threw the wrong
// error) passed while the builders' indirect cases kept the regex honest.
// These cases pin the guard's own contract: valid ids pass, every other shape
// throws "invalid session id" before any splice can happen.
test("requireSessionId accepts both sortie id shapes and refuses every other spelling", () => {
  expect(() => requireSessionId("20261211-122115")).not.toThrow();
  expect(() => requireSessionId("1211-122115")).not.toThrow();
  for (const bad of ["", "x;rm -rf ~", "$(id)", "--help", "20261211-122115x", "20261211-122115\nid", " 20261211-122115", "20261211-122115 ", "../etc", "2026121-122115", "20261211-12215"]) {
    expect(() => requireSessionId(bad), JSON.stringify(bad)).toThrow("invalid session id");
    expect(SESSION_ID.test(bad), JSON.stringify(bad)).toBe(false);
  }
});

test("every remote-script builder refuses a bad id through the shared guard, never splicing it", () => {
  // The AGENTS.md splice list: probeScript/scriptRunLog, scrapeScript,
  // journalScript, componentsScript, paseoProbe. Each builder must refuse
  // before interpolation — a string that merely contains the id after other
  // checks would still put browser text into the remote login shell.
  for (const bad of ["x;rm -rf ~", "$(reboot)", "20261211-122115;id"]) {
    expect(() => probeScript("bench", bad), bad).toThrow("invalid session id");
    expect(() => scrapeScript(bad), bad).toThrow("invalid session id");
    expect(() => journalScript(bad), bad).toThrow("invalid session id");
    expect(() => componentsScript(bad, true), bad).toThrow("invalid session id");
    expect(() => componentsScript(bad, false), bad).toThrow("invalid session id");
    expect(() => paseoProbe(bad), bad).toThrow("invalid session id");
  }
  // Valid ids still build, and carry the id exactly once as the session dir.
  const id = "20261211-122115";
  expect(probeScript("bench", id)).toContain(`~/.sortie/${id}/`);
  expect(scrapeScript(id)).toContain(`~/.sortie/${id}/env`);
  expect(componentsScript(id, true)).toContain(`~/.sortie/${id}/bin`);
});

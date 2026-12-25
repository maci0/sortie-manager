import { expect, test } from "bun:test";
import { componentsScript } from "../src/components.ts";
import { journalScript } from "../src/gauntlet.ts";
import { scrapeScript } from "../src/metrics.ts";
import { paseoProbe } from "../src/paseo.ts";
import { probeScript } from "../src/probes.ts";
import { requireSessionId, SESSION_ID } from "../src/session.ts";

// Every remote script builder calls `requireSessionId` (`src/session.ts`)
// before it puts an id into a shell command. This tests the guard itself;
// tests/sortie.test.ts has the cases of `SESSION_ID`.
test("requireSessionId accepts both forms of a sortie id and refuses everything else", () => {
  expect(() => requireSessionId("20261211-122115")).not.toThrow();
  expect(() => requireSessionId("1211-122115")).not.toThrow();
  for (const bad of ["", "x;rm -rf ~", "$(id)", "--help", "20261211-122115x", "20261211-122115\nid", " 20261211-122115", "20261211-122115 ", "../etc", "2026121-122115", "20261211-12215"]) {
    expect(() => requireSessionId(bad), JSON.stringify(bad)).toThrow("invalid session id");
    expect(SESSION_ID.test(bad), JSON.stringify(bad)).toBe(false);
  }
});

test("every remote script builder refuses a bad id through the shared guard", () => {
  // A bad id would put text from the browser into the login shell of the
  // machine.
  for (const bad of ["x;rm -rf ~", "$(reboot)", "20261211-122115;id"]) {
    expect(() => probeScript("bench", bad), bad).toThrow("invalid session id");
    expect(() => scrapeScript(bad), bad).toThrow("invalid session id");
    expect(() => journalScript(bad), bad).toThrow("invalid session id");
    expect(() => componentsScript(bad, true), bad).toThrow("invalid session id");
    expect(() => componentsScript(bad, false), bad).toThrow("invalid session id");
    expect(() => paseoProbe(bad), bad).toThrow("invalid session id");
  }
  const id = "20261211-122115";
  expect(probeScript("bench", id)).toContain(`~/.sortie/${id}/`);
  expect(scrapeScript(id)).toContain(`~/.sortie/${id}/env`);
  expect(componentsScript(id, true)).toContain(`~/.sortie/${id}/bin`);
});

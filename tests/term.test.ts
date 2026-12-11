import { expect, test } from "bun:test";
import { openTerminalLink } from "../web/term.ts";

test("terminal links open only http(s), in a new tab without an opener", () => {
  const opened: [string, string, string][] = [];
  const g = globalThis as { window?: unknown };
  const prev = g.window;
  g.window = {
    open: (url: string, target: string, features: string) => {
      opened.push([url, target, features]);
      return null;
    },
  };
  try {
    expect(openTerminalLink("https://example.com/a?b=1")).toBe(true);
    expect(openTerminalLink("http://127.0.0.1:7777/x")).toBe(true);
    expect(opened).toEqual([
      ["https://example.com/a?b=1", "_blank", "noopener,noreferrer"],
      ["http://127.0.0.1:7777/x", "_blank", "noopener,noreferrer"],
    ]);
    // Remote terminal output chooses these URIs: none may execute in this origin.
    for (const uri of [
      "javascript:fetch('/api/launch',{method:'POST'})",
      "JaVaScRiPt:alert(1)",
      " javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "//evil.example/x",
      "/relative/path",
      "not a url",
      "",
    ]) {
      expect(openTerminalLink(uri)).toBe(false);
    }
    expect(opened).toHaveLength(2);
  } finally {
    if (prev === undefined) delete g.window;
    else g.window = prev;
  }
});

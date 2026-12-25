// Names `make install` when `bun test` runs on a clone without node_modules;
// the page suites would fail with `Cannot find module '@novnc/novnc'`. make and
// `bun run` refuse earlier. It only warns, because the pure suites
// (tests/text.test.ts, tests/frames.test.ts, tests/session.test.ts) run without
// an install, as with `make test-one`.
import { existsSync } from "node:fs";

if (!existsSync("node_modules/@novnc/novnc")) {
  console.error("bun test: node_modules missing; run 'make install' first (pure suites like tests/text.test.ts, tests/frames.test.ts still run; page-building suites fail until then)");
}

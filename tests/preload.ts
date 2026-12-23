// Bun test preload: name a bare clone before the page suites bury it.
// `make test`/`make check` (and `bun run test`/`check`) already refuse a
// missing install via check-deps/their inline guards, but a bare
// `bun test` — the IDE/newcomer instinct — died with
// `Cannot find module '@novnc/novnc'` and never named `make install`.
// This preload prints that hint once for every direct invocation; it runs
// under the gated entry points too (same hint, harmless) and stays silent
// once installed. It only warns: pure suites (tests/text.test.ts,
// tests/frames.test.ts, tests/session.test.ts) must still run before
// install, exactly like the `make test-one` pre-install whitelist.
import { existsSync } from "node:fs";

if (!existsSync("node_modules/@novnc/novnc")) {
  console.error("bun test: node_modules missing; run 'make install' first (pure suites like tests/text.test.ts, tests/frames.test.ts still run; page-building suites fail until then)");
}

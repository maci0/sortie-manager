# Contributing

## Set up a clean clone

```sh
make install
```

Prerequisites:

- `make` and exact Bun version from `.bun-version` (also in `.tool-versions` for mise/asdf). Bun targets reject any other version with install instructions.
- `python3`, `curl`, `openssl`, `bash`, and `git` for tests. `make check`, `make test`, and `make verify` fail fast naming missing tools. Direct `bun test` surfaces missing tools as test failures (and skips changelog/tag tests without `git`, which CI runs).
- `uv` and Chromium only for `make test-browser` ([Browser tests](docs/browser-e2e.md)).

`sortie` is not needed: tests use `tests/fixtures/fake-sortie`, and `make demo` uses `scripts/demo-sortie`. Typecheck, lint, and format are built into Bun (`bun check`, `bun lint` via `bunfig.toml`, `bun fmt`).

`make install` deletes `node_modules` and installs strictly from `bun.lock`. If `package.json` and `bun.lock` disagree, it fails and prints the lockfile update command—review that diff before committing. CI sets `MAKE_INSTALL_FROZEN_ONLY=1`. Targets requiring `node_modules` fail naming `make install`.

Run `make` alone to list all targets.

## Edit and test

```sh
make demo                                # synthetic fleet, no sortie required
make typecheck                           # bun check --no-script
make test-one FILE=tests/text.test.ts    # single test file
make test                                # all tests
make test TEST_ARGS="-t <name-regex>"    # filter tests by name
```

`make test-one` accepts `tests/text`, `text`, `text.test`, or `text.test.ts` plus `TEST_ARGS="-t <regex>"`, rejects zero or ambiguous matches, and runs pre-`make install` for non-page-building suites.

Add tests as `tests/<name>.test.ts` (auto-discovered by `bun test`). Tests unable to run locally must print `SKIP …` on stderr. For polling waits, use `until` from `tests/fixtures/until.ts` with no custom timeout (the test runners enforce 60 s).

## Before a commit

```sh
make verify
```

Runs the three CI gates (`make check`, `make validate`, `make sbom`). Never silently skip or weaken a gate.

| Gate | Runs |
| --- | --- |
| `make check` | `bun check --no-script`, all tests, `bun audit`, `bash -n` on the three shell scripts, `ast.parse` on `tests/browser/run.py`, and `shellcheck` if installed (CI enforces `shellcheck` 0.10.0) |
| `make validate` | `bun lint` (zero warnings allowed) |
| `make sbom` | Generates `sbom.cdx.json` component inventory |

Run at least `make check` before committing. `bun run check`, `validate`, `sbom`, `verify`, `test`, `typecheck`, and `demo` mirror `make` with identical version/tool checks; `bun run test-one` and `bun run shellcheck` delegate to `make`.

In the same commit:

- Any `src/` or `web/` change adds an `[Unreleased]` entry in `CHANGELOG.md` (enforced by tests).
- Any route or control change updates `docs/THREAT_MODEL.md`.

Full rules: [AGENTS.md](AGENTS.md).

CI runs on pushes to `main`, release tags, and PRs on Linux and macOS; failures block merge. After `web/` changes, also run `make test-browser` (not run in CI).

`make clean` removes `sbom.cdx.json`, `dist/sortie-manager`, and `.scratch/` test artifacts (screenshots, uv/Playwright caches, test profiles); `node_modules` stays.

## Releasing

`package.json` `version` is the single version source. Pre-1.0 minor releases may break compatibility; mark each break **Breaking** in `CHANGELOG.md` with before, after, and migration steps. Only the current release line is supported ([SECURITY.md](SECURITY.md)); no backports are promised.

1. In one commit: move `[Unreleased]` entries under `## [X.Y.Z] - YYYY-MM-DD` (UTC), bump `version` in `package.json`, update `running version (X.Y.Z)` in `SECURITY.md` and `at release X.Y.Z` in `docs/THREAT_MODEL.md` (`tests/release.test.ts` catches drift), and append a row to `docs/provenance.md`.
2. Run `make verify`; tag only after it passes.
3. Tag the bump commit `vX.Y.Z` and run `make test-one FILE=tests/release.test.ts` before pushing (at a tagged HEAD it verifies empty `[Unreleased]` and tag/manifest match). Never move or reuse a published tag.
4. Push commit and tag. After tag CI passes, publish a GitHub release (`sortie manager` installs the latest published release, not the newest tag). Re-run macOS jobs that fail without running steps (15-minute runner acquisition timeout).

Layout/security/invariants: [AGENTS.md](AGENTS.md). Configuration: [README.md](README.md#configuration). History: [CHANGELOG.md](CHANGELOG.md).

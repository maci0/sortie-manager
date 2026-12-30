# Contributing

## Setup

```sh
make install   # deletes node_modules, installs strictly from bun.lock
```

Prerequisites: `make`, exact Bun from `.bun-version` (`.tool-versions` for mise/asdf; other versions rejected), plus `python3`, `curl`, `openssl`, `bash`, `git` for tests (`make check`/`test`/`verify` fail fast naming missing tools; bare `bun test` fails or skips git checks CI runs). `uv` + Chromium only for `make test-browser` ([Browser tests](docs/browser-e2e.md)). `sortie` not needed (tests use `tests/fixtures/fake-sortie`; `make demo` uses `scripts/demo-sortie`). Typecheck/lint/fmt use built-in Bun (`bun check`, `bun lint` via `bunfig.toml`, `bun fmt`).

Lockfile mismatch fails with update command (review diff before committing); CI sets `MAKE_INSTALL_FROZEN_ONLY=1`. Targets needing `node_modules` name `make install`. Run `make` to list targets.

## Edit & test

```sh
make demo                             # synthetic fleet
make typecheck                        # bun check --no-script
make test-one FILE=tests/text.test.ts # accepts tests/text, text, text.test, text.test.ts; supports TEST_ARGS="-t <re>"
make test                             # all tests (TEST_ARGS="-t <re>")
```

`make test-one` rejects zero/ambiguous matches and runs pre-install for non-page-building suites. Add tests as `tests/<name>.test.ts`; skipped tests must print `SKIP …` on stderr. Use `until` (`tests/fixtures/until.ts`) with no custom timeout (60 s runner limit).

## Gates & commits

`make verify` runs all three CI gates (never skip/weaken):
- `make check`: `bun check --no-script`, `bun test`, `bun audit`, `bash -n` on 3 shell scripts, `ast.parse` on `tests/browser/run.py`, `shellcheck` if installed (CI pins 0.10.0).
- `make validate`: `bun lint` (0 warnings).
- `make sbom`: generates `sbom.cdx.json`.

Run >= `make check` before committing. `bun run {check,validate,sbom,verify,test,typecheck,demo}` mirror `make`; `test-one`/`shellcheck` delegate to `make`.

Same commit requirements: `src/`/`web/` changes add `[Unreleased]` in `CHANGELOG.md` (enforced by tests); route/control changes update `docs/THREAT_MODEL.md`. Full rules: [AGENTS.md](AGENTS.md).

CI (`ci.yml`, Linux) runs on `main`, tags, PRs; red blocks merge. It also cross-compiles the macOS binary. `macos.yml` runs the gates on a Mac and starts the Linux-built binary there, on `main`, tags, manual dispatch and PRs that change the Mac build; it can queue for over an hour and nothing waits for it. Run `make test-browser` after `web/` changes (not in CI). `make clean` removes `sbom.cdx.json`, `dist/sortie-manager*`, and `.scratch/` artifacts (keeps `node_modules`).

## Releasing

`package.json` `version` is the single source. Pre-1.0 minors may break; mark **Breaking** in `CHANGELOG.md` with before/after/migration. Current line only ([SECURITY.md](SECURITY.md)); no backports.

1. One commit: move `[Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD` (UTC), bump `package.json`, update `running version (X.Y.Z)` in `SECURITY.md` and `at release X.Y.Z` in `docs/THREAT_MODEL.md`, append `docs/provenance.md` row.
2. Run `make verify`; tag only when green.
3. Tag `vX.Y.Z`; run `make test-one FILE=tests/release.test.ts` before pushing (verifies empty `[Unreleased]` and tag/manifest match). Never move/reuse tags.
4. Push commit + tag; after tag CI passes, publish GitHub release (`sortie manager` installs latest published release). All release files are built on Linux: the macOS file is checked for format and signature, but **has not run on a Mac when it is published**. Check the tag's `macos` run afterwards; on a failure, fix forward with a patch release. Re-run macOS jobs hitting 15 min runner-acquisition timeout.

See [AGENTS.md](AGENTS.md), [README.md](README.md#configuration), [CHANGELOG.md](CHANGELOG.md).

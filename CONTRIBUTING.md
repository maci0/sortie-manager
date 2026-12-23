# Contributing

## Setup (clean clone)

Install `make` and the exact `bun` in `.bun-version` (mise/asdf read `.tool-versions`). `make install` rejects other versions and gives installation instructions if missing. Typechecking, linting and formatting use Bun 1.5's built-in tools (`bun check`, `bun lint` via `bunfig.toml`, `bun fmt`). Development and tests need no `sortie`. Tests use `tests/fixtures/fake-sortie` and need `python3`, `curl`, `openssl`, `bash` and `git` on `PATH` (`make check`/`test`/`verify` name all five through `check-tools`; without `python3` the desktop-fallback and JSON-depth suites fail naming the missing tool, without `openssl` the Nomad mTLS suite fails naming it, without `bash` the probe/journal/scrape sections die with a bare ENOENT, without `git` the changelog/tag guards SKIP green locally while CI runs them blocking, and every remaining premise skip prints a `SKIP …` line to stderr). `make test-browser` also needs `uv` and a Chromium executable (see [docs/browser-e2e.md](docs/browser-e2e.md)); it is not part of `make verify`.

```sh
make install     # bun install --frozen-lockfile only (a mismatch fails naming the deliberate lock regen; CI sets MAKE_INSTALL_FROZEN_ONLY=1), after the bun version check
```

`make` lists all tasks (`make help`).

## Edit-test loop

```sh
make test-one FILE=tests/text.test.ts   # one file; FILE=tests/text, FILE=text, FILE=text.test or FILE=text.test.ts also matches (pure suites run before make install; page-building suites refuse naming it; bare `bun test` names it via tests/preload.ts; a name matching several files refuses naming them, a no-match names itself; TEST_ARGS="-t <regex>" filters within the file)
make test                                # all tests (needs make install first)
make test TEST_ARGS="-t <name-regex>"   # only tests whose name matches (for example, -t tails)
make typecheck                           # bun check --no-script
make demo                                # run the UI against scripts/demo-sortie (no sortie needed)
```

Add `tests/<name>.test.ts` beside the code it covers. `bun test` (via `make test` / `make check`) discovers it automatically. Wait with `until` (`tests/fixtures/until.ts`), not with a deadline of your own: these commands end a test after 60 s.

Run `make test-browser` for the Chromium suite. See the [browser walkthrough](docs/browser-e2e.md) for setup and screenshots.

## Before committing

Run the full gate before committing.

```sh
make verify   # tests, bun lint validation and SBOM (everything CI runs)
```

At minimum, run `make check` (`bun check --no-script`, all tests, `bun audit`, `bash -n` on the three shell scripts and `shellcheck` when installed; CI installs pinned shellcheck 0.10.0 and runs it blocking). Without `node_modules`, `make check`/`test`/`typecheck`/`validate`/`run`/`demo`/`test-browser`/`sbom` point to `make install` and stop; `bun run check`/`typecheck`/`validate`/`test`/`demo`/`sbom`/`start` name `make install` too, and `bun run verify` chains `check`+`validate`+`sbom` like `make verify` (the `demo`/`sbom`/`verify`/`start`/`test-one`/`shellcheck` scripts mirror the make targets; `test-one`/`shellcheck` delegate to the Makefile so `FILE=` normalization and `SHELL_SCRIPTS` stay single-sourced there); `bun run check`/`test` also name missing `python3`/`curl`/`openssl`/`bash`/`git` like `check-tools`, and `bun run check`/`test`/`typecheck`/`validate`/`sbom` refuse a non-pinned bun like `check-bun` (only `make` did before, so a wrong-version `bun run check` could pass locally and fail CI); `make test-one` still runs pure suites before install. For a nonexistent path-like `FILE=`, `make test-one` names the path instead of Bun’s “no tests found”. Every `src/`/`web/` commit also touches `CHANGELOG.md` `[Unreleased]` in the same commit, and route/control changes update `docs/THREAT_MODEL.md` (see `AGENTS.md`); a release also appends one row to `docs/provenance.md`. Never silently skip a gate or weaken it to pass. CI runs `make check`, `make validate` and `make sbom` on pushes to `main` and release tags and on pull requests. Failures block merge. `make clean` removes the generated `sbom.cdx.json`, `dist/sortie-manager`, browser-e2e screenshot dirs and the gate suites' `.scratch/` state (uv/playwright caches, test profiles) without touching `node_modules`.

## Releasing

Pre-1.0: `package.json` `version` is the single source of truth, and a
minor bump may carry breaking changes (each marked **Breaking** in
`CHANGELOG.md` with before/after and the migration). Only the current
release line is supported (`SECURITY.md`); there is no backport promise.

1. Move `[Unreleased]` under a new `## [X.Y.Z] - YYYY-MM-DD` heading (UTC
   date) and bump `package.json` `version` in the same commit. Update the
   prose copies in `SECURITY.md` (`running version (X.Y.Z)`) and
   `docs/THREAT_MODEL.md` (`at release X.Y.Z`) in that commit — a test
   fails when they drift (`tests/release.test.ts`). Append the release's
   row to `docs/provenance.md` there too.
2. Run `make verify`. Cut the tag only after this passes.
3. Tag the bump commit `vX.Y.Z` and, before pushing, run
   `make test-one FILE=tests/release.test.ts`: only at a tagged HEAD does it
   check that `[Unreleased]` is empty and the tag matches the manifest.
   Never move or reuse a published tag.
4. Push the commit and the tag. Once CI passes on the tag, publish a GitHub
   release for it: `sortie manager` installs the latest published release,
   not the newest tag. A macOS job that failed without running a step got no
   runner within 15 minutes; re-run it.

Layout, security rules and invariants: [AGENTS.md](AGENTS.md). Runtime
configuration: [README.md](README.md#configuration). Release history:
[CHANGELOG.md](CHANGELOG.md).

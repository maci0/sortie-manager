# Contributing

## Setup (clean clone)

Install `make` and the exact `bun` in `.bun-version` (mise/asdf read `.tool-versions`). `make install` rejects other versions and gives installation instructions if missing. Only `make fetch-vnu` (validation) needs `curl` and `sha256sum`/`shasum`, named on failure. Development and tests need no `sortie`. Tests use `tests/fixtures/fake-sortie`.

```sh
make install     # bun install --frozen-lockfile, after the bun version check
make fetch-vnu   # download the pinned vnu.jar to .scratch/vnu.jar (sha256-checked; validate-only)
```

`make` lists all tasks (`make help`).

## Edit–test loop

```sh
make test-one FILE=tests/text.test.ts   # one file; FILE=text also matches by name
make test                                # all tests
make test TEST_ARGS="-t <name-regex>"   # only tests whose name matches (e.g. -t tails)
make typecheck                           # tsc --noEmit
make demo                                # run the UI against scripts/demo-sortie (no sortie needed)
```

Add `tests/<name>.test.ts` beside the code it covers. `bun test` (via `make test` / `make check`) discovers it automatically.

Run `make test-browser` for the Chromium suite. See the [browser walkthrough](docs/browser-e2e.md) for setup and screenshots.

## Before committing

Run the full gate before committing.

```sh
make verify   # make check + VNU validate (uses .scratch/vnu.jar unless VNU_JAR set; needs a JRE 21)
```

At minimum, run `make check` (tsc, all tests, `bash -n` on shell scripts and `shellcheck` when installed). Without `node_modules`, `make check`/`typecheck` point to `make install` and stop. A missing jar (default `.scratch/vnu.jar`) makes `validate` name it and exit 2. Run `make fetch-vnu`. For a nonexistent path-like `FILE=`, `make test-one` names the path instead of Bun’s “no tests found”. Never silently skip a gate or weaken it to pass. CI runs the same `check` and `validate` with shellcheck and vnu.jar installed on every push and pull request. Failures block merge.

## Releasing

Pre-1.0: `package.json` `version` is the single source of truth, and a
minor bump may carry breaking changes (each marked **Breaking** in
`CHANGELOG.md` with before/after and the migration). Only the current
release line is supported (`SECURITY.md`); there is no backport promise.

1. Move `[Unreleased]` under a new `## [X.Y.Z] - YYYY-MM-DD` heading (UTC
   date) and bump `package.json` `version` in the same commit. Update the
   prose copies in `SECURITY.md` (`running version (X.Y.Z)`) and
   `docs/THREAT_MODEL.md` (`at release X.Y.Z`) in that commit — a test
   fails when they drift (`tests/release.test.ts`).
2. Run `make verify` (the tagged-HEAD guards in `tests/release.test.ts`
   assert `[Unreleased]` is empty and the `vX.Y.Z` tag matches the
   manifest, so cut the tag only after this passes).
3. Tag the bump commit `vX.Y.Z`. Never move or reuse a published tag.

Layout, security rules and invariants: [AGENTS.md](AGENTS.md). Runtime
configuration: [README.md](README.md#configuration). Release history:
[CHANGELOG.md](CHANGELOG.md).

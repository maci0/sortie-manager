# Contributing

## Setup (clean clone)

Needs `bun` exactly as pinned in `.bun-version` (mise/asdf read `.tool-versions`;
`make install` refuses any other version and names how to install it when
missing) and `make`. `curl` plus `sha256sum`/`shasum` are needed only for
`make fetch-vnu` (validate-only; named on failure). No `sortie` is needed to
develop or test: tests use `tests/fixtures/fake-sortie`.

```sh
make install     # bun install --frozen-lockfile, after the bun version check
make fetch-vnu   # download the pinned vnu.jar to .scratch/vnu.jar (sha256-checked; validate-only)
```

`make` with no target lists every task (`make help`).

## Edit–test loop

```sh
make test-one FILE=tests/text.test.ts   # one file; FILE=text also matches by name
make test                                # all tests
make test TEST_ARGS="-t <name-regex>"   # only tests whose name matches (e.g. -t tails)
make typecheck                           # tsc --noEmit
make demo                                # run the UI against scripts/demo-sortie (no sortie needed)
```

Add a test as a new `tests/<name>.test.ts` file next to the code it covers;
`bun test` (via `make test` / `make check`) picks it up automatically.

## Before committing

Run the full gate (`make verify`: `make check` plus VNU validate):

```sh
make verify   # make check + VNU validate (uses .scratch/vnu.jar unless VNU_JAR set; needs a JRE 21)
```

`make check` alone (tsc + all tests + `bash -n` on the shell scripts, plus
`shellcheck` when installed) is the minimum. `make check`/`typecheck` refuse
a tree with no `node_modules`, naming `make install`. `validate` exits 2
naming the missing jar (default `.scratch/vnu.jar`; run `make fetch-vnu`).
`make test-one` names a nonexistent path-like `FILE=` instead of a bun
"no tests found" note. Never skip the gate
silently, and never weaken a gate to pass it. CI runs the same `check` and
`validate` gate on every push and pull request, with shellcheck and
vnu.jar installed, so the gate blocks merge rather than only guarding local
commits.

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
3. Tag the bump commit `vX.Y.Z`. Never move or reuse a published tag, and
   never cut `v0.4.0` on a tree whose `[Unreleased]` breaks are still
   parked above the `[0.4.0]` heading: the entries ship only under the
   next bump (see the note at the top of `CHANGELOG.md`).

Layout, security rules and invariants: [AGENTS.md](AGENTS.md). Runtime
configuration: [README.md](README.md#configuration). Release history:
[CHANGELOG.md](CHANGELOG.md).

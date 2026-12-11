# Contributing

## Setup (clean clone)

Needs `bun` exactly as pinned in `.bun-version` (mise/asdf read `.tool-versions`;
`make install` refuses any other version) and `make`. No `sortie` is needed to
develop or test: tests use `tests/fixtures/fake-sortie`.

```sh
make install   # bun install --frozen-lockfile, after the bun version check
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
make verify   # make check + VNU validate (needs VNU_JAR and a JRE; see README Develop)
```

`make check` alone (tsc + all tests + `bash -n` on the shell scripts, plus
`shellcheck` when installed) is the minimum. `validate` exits 2 naming
`VNU_JAR` when it is unset. Set it (see README Develop). Never skip the gate
silently, and never weaken a gate to pass it. CI runs the same `check` and
`validate` gate on every push and pull request, with shellcheck and
vnu.jar installed, so the gate blocks merge rather than only guarding local
commits.

Layout, security rules and invariants: [AGENTS.md](AGENTS.md). Runtime
configuration: [README.md](README.md#configuration). Release history:
[CHANGELOG.md](CHANGELOG.md).

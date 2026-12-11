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
make typecheck                           # tsc --noEmit
make demo                                # run the UI against scripts/demo-sortie (no sortie needed)
```

Add a test as a new `tests/<name>.test.ts` file next to the code it covers;
`bun test` (via `make test` / `make check`) picks it up automatically.

## Before committing

Run the full gate — the same commands CI-equivalent local checks use:

```sh
make verify   # make check + VNU validate (needs VNU_JAR and a JRE; see README Develop)
```

`make check` alone (tsc + all tests + `bash -n` on the shell scripts) is the
minimum. `validate` exits 2 naming `VNU_JAR` when it is unset — set it (see
README Develop) rather than skipping the gate silently. Never weaken a gate to
pass it.

Layout, security rules and invariants: [AGENTS.md](AGENTS.md). Runtime
configuration: [README.md](README.md#configuration). Release history:
[CHANGELOG.md](CHANGELOG.md).

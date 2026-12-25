# Contributing

## Set up a clean clone

```sh
make install
```

You need:

- `make`, and Bun in exactly the version that `.bun-version` names. mise and asdf read it from `.tool-versions`. Every `make` target that uses Bun refuses another version and says how to install the right one.
- `python3`, `curl`, `openssl`, `bash` and `git` for the tests. `make check`, `make test` and `make verify` stop and name one that is missing. If you call `bun test` directly, a missing tool shows as failed tests, and without `git` the tests of the changelog and the version tags are skipped, while CI runs them.
- `uv` and Chromium only for `make test-browser` ([Browser tests](docs/browser-e2e.md)).

You do not need `sortie`: the tests use `tests/fixtures/fake-sortie`, and `make demo` uses `scripts/demo-sortie`. The type checker, the linter and the formatter come with Bun (`bun check`, `bun lint` with the rules in `bunfig.toml`, `bun fmt`).

`make install` deletes `node_modules` and installs exactly what `bun.lock` says. If `package.json` and the lockfile do not agree, it fails and prints the command that writes a new lockfile. Look at that diff before you commit it. CI sets `MAKE_INSTALL_FROZEN_ONLY=1`. Targets that need `node_modules` stop without it and name `make install`.

`make` alone lists all targets.

## Edit and test

```sh
make demo                                # the page with made-up machines, without sortie
make typecheck                           # bun check --no-script
make test-one FILE=tests/text.test.ts    # one test file
make test                                # all tests
make test TEST_ARGS="-t <name-regex>"    # only the tests whose name matches
```

`make test-one` also takes `tests/text`, `text`, `text.test` or `text.test.ts`, and `TEST_ARGS="-t <regex>"`. It refuses a name that matches several files, or none. It works before `make install` for tests that do not build the page.

Add `tests/<name>.test.ts` for the code it covers. `bun test` finds it by its name. A test that cannot run on this computer must say so with a line `SKIP …` on stderr. To wait for something, use `until` from `tests/fixtures/until.ts` and set no time limit of your own: these commands end a test after 60 seconds.

## Before a commit

```sh
make verify
```

It runs the three gates that CI runs, `make check`, `make validate` and `make sbom`. Never skip a gate in silence, and never weaken one to pass it.

| Gate | Runs |
| --- | --- |
| `make check` | `bun check --no-script`, all tests, `bun audit`, `bash -n` on the three shell scripts, a syntax check of `tests/browser/run.py`, and `shellcheck` if you have it. CI always runs `shellcheck` 0.10.0 |
| `make validate` | `bun lint` without any warning |
| `make sbom` | Writes the list of components, `sbom.cdx.json` |

Run at least `make check` before a commit. `bun run check`, `validate`, `sbom`, `verify`, `test`, `typecheck` and `demo` do the same as the targets, with the same checks of versions and tools. `bun run test-one` and `bun run shellcheck` call `make`.

In the same commit:

- a change in `src/` or `web/` adds an entry under `[Unreleased]` in `CHANGELOG.md`. A test checks that;
- a change of a route or a control updates `docs/THREAT_MODEL.md`.

[AGENTS.md](AGENTS.md) has the rules in full.

CI runs on every push to `main`, on release tags and on pull requests, on Linux and macOS. A failure blocks the merge. After a change in `web/`, also run `make test-browser`, which CI does not run.

`make clean` removes `sbom.cdx.json`, `dist/sortie-manager` and what the tests left in `.scratch/`: screenshots, the caches of uv and Playwright, and test profiles. `node_modules` stays.

## Releasing

`version` in `package.json` is the one source of the version. Before 1.0, a
minor release may break something. Each such change is marked **Breaking** in
`CHANGELOG.md`, with what was before, what is now, and how to move over. Only
the current release line is supported (`SECURITY.md`), and nothing is promised
for older ones.

1. In one commit: move the entries of `[Unreleased]` under a new heading
   `## [X.Y.Z] - YYYY-MM-DD` (UTC date), change `version` in `package.json`,
   and change the version where the text repeats it: `running version (X.Y.Z)`
   in `SECURITY.md` and `at release X.Y.Z` in `docs/THREAT_MODEL.md`.
   `tests/release.test.ts` fails if they differ. Add the release's row to
   `docs/provenance.md`.
2. Run `make verify`. Make the tag only after it passes.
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

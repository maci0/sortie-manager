# Builds and tests use a fixed locale, time zone and timestamp base, so the host's settings do not reach them.
# Every build and gate command also passes `bun --no-env-file`: Bun loads `.env*` from the current
# directory, and a stray file beside the checkout could set `NODE_ENV`, `BUN_ENV`, `BUN_CONFIG_REGISTRY`,
# `TZ` or `LC_ALL` for the gate itself. Variables of the real environment still apply, and `bun start`
# keeps loading the operator's `.env`, as documented.
# `run` and `demo` get back what the shell had: sortie may start the user's own tmux server, which would keep the pins.
USER_ENV := env -u LC_ALL -u TZ -u SOURCE_DATE_EPOCH $(foreach v,LC_ALL TZ SOURCE_DATE_EPOCH,$(if $($(v)),'$(v)=$($(v))'))
export LC_ALL := C
export TZ := UTC
# NODE_ENV and BUN_ENV are not exported: they select which env files Bun reads, and an export would put
# `make run` and `make demo` on .env.test* instead of the operator's values. The test recipes set
# NODE_ENV=test BUN_ENV=test inline, as the package.json test scripts do. The epoch defaults to 0 like
# package.json (`${SOURCE_DATE_EPOCH:-0}`), so `make` and `bun run` stamp the same artifacts from one
# checkout. An empty value counts as unset there but as defined for make's `?=`, so it is set to 0 here.
ifeq ($(strip $(SOURCE_DATE_EPOCH)),)
export SOURCE_DATE_EPOCH := 0
endif
# .bun-version alone pins Bun (bun, mise and asdf support it natively; reading it needs no python3 or jq), and
# tests/release.test.ts checks that package.json's packageManager agrees. check-bun runs before every
# target that calls Bun. The uv and Python pins of the browser harness come from .tool-versions (the
# mise/asdf file); test-browser refuses to run without them.
#
# check-deps names `make install` when node_modules is missing. Without it the type check, the page-building
# suites and the vendored-asset suites fail on unresolved imports (`Could not resolve "@fontsource/..."`),
# and `run` and `demo` answer every page request with 503. `make test-one` has a check of its own: it runs
# the pure suites (tests/text.test.ts, tests/frames.test.ts, tests/session.test.ts, tests/childenv.test.ts,
# tests/termargv.test.ts) before an install and refuses the others.
#
# check-tools names the host tools the full suites spawn, before a test fails on one of them: python3 (JSON-depth
# fixture, desktop fallback, browser-harness CLI checks), curl (wire fetch of the reproducibility test in
# tests/release.test.ts), openssl (mTLS fixture in tests/nomad.test.ts), bash (the probe, journal, scrape and
# component sections run under `bash -c`, the sortie stand-ins start with `#!/usr/bin/env bash`, the shell
# lint runs `bash -n`) and git (the changelog-touch and version-tag tests in tests/release.test.ts read
# `git log` and `git tag`; without git they print SKIP and pass here, and first run in CI, which fetches
# the full history).
.DEFAULT_GOAL := help
PINNED_BUN := $(shell cat .bun-version 2>/dev/null)
PINNED_UV := $(shell sed -n 's/^uv //p' .tool-versions 2>/dev/null)
PINNED_PYTHON := $(shell sed -n 's/^python //p' .tool-versions 2>/dev/null)
BUN_VERSION := $(shell bun --version 2>/dev/null)
define check_bun_recipe
@test -n "$(PINNED_BUN)" || { echo "check-bun: .bun-version missing or empty" >&2; exit 2; }
@command -v bun >/dev/null 2>&1 || { echo "check-bun: bun not found on PATH; install bun $(PINNED_BUN) (https://bun.sh, or mise/asdf via .tool-versions), then re-run" >&2; exit 2; }
@test "$(BUN_VERSION)" = "$(PINNED_BUN)" || { echo "need bun $(PINNED_BUN) (.bun-version), found '$(BUN_VERSION)'; install bun $(PINNED_BUN) (https://bun.sh, or mise/asdf via .tool-versions)" >&2; exit 2; }
endef

.PHONY: help check-bun check-deps check-tools install build run check verify test test-one test-browser typecheck validate fmt demo shellcheck sbom clean

check-bun:
	$(check_bun_recipe)

check-deps:
	@test -d node_modules/@novnc/novnc || { echo "check-deps: node_modules missing; run 'make install' first" >&2; exit 2; }

check-tools:
	@command -v python3 >/dev/null 2>&1 || { echo "check-tools: python3 not found on PATH; install python3 (tests spawn it: JSON-depth fixture, desktop fallback)" >&2; exit 2; }
	@command -v curl >/dev/null 2>&1 || { echo "check-tools: curl not found on PATH; install curl (tests/release.test.ts wire fetch spawns it)" >&2; exit 2; }
	@command -v openssl >/dev/null 2>&1 || { echo "check-tools: openssl not found on PATH; install openssl (tests/nomad.test.ts mTLS fixture spawns it)" >&2; exit 2; }
	@command -v bash >/dev/null 2>&1 || { echo "check-tools: bash not found on PATH; install bash (tests spawn it: probe/journal/scrape sections, fake-sortie shebang, shell-lint leg)" >&2; exit 2; }
	@command -v git >/dev/null 2>&1 || { echo "check-tools: git not found on PATH; install git (tests/release.test.ts changelog/tag guards walk git log/tag; without it they SKIP locally but run blocking in CI)" >&2; exit 2; }

help:
	@printf '%s\n' \
	  'Usage: make [target]   (no target runs this help; exit 0)' \
	  'make install     bun install --frozen-lockfile only (bun pinned in .bun-version; a lock mismatch fails and names the command that regenerates the lock)' \
	  'make build       compile a single native AOT binary to dist/sortie-manager (Bun 1.5 AOT + trim)' \
	  'make run         bun start (needs sortie on PATH; see README Run it)' \
	  'make demo        bun start against scripts/demo-sortie (no sortie needed)' \
	  'make test        bun test (all tests; needs make install first; TEST_ARGS=-t <name-regex> runs matching tests only)' \
	  'make test-one FILE=tests/text.test.ts   one test file (also FILE=tests/text, FILE=text, FILE=text.test, FILE=text.test.ts; a name that matches several files is refused and the matches are listed; TEST_ARGS=-t <regex> filters within it)' \
	  'make test-browser  Chromium E2E against local fixtures (see docs/browser-e2e.md)' \
	  'make typecheck   bun check (built-in TypeScript checker)' \
	  'make check       bun check, bun test, bun audit, bash/shellcheck lint (see AGENTS.md Gates)' \
	  'make verify      make check + make validate + make sbom (full pre-commit gate; mirrors CI)' \
	  'make validate    bun lint --max-warnings=0 (built-in linter)' \
	  'make fmt FILE=src/pid.ts   bun fmt on the files you name (the tree as a whole is not kept in its format)' \
	  'make shellcheck  bash -n plus shellcheck when installed' \
	  'make sbom        CycloneDX SBOM from bun.lock (sbom.cdx.json, untracked; replaces an existing one)' \
	  'make clean       remove sbom.cdx.json, dist/sortie-manager and .scratch gate/browser state (node_modules stays)'

install: check-bun
# The install is always frozen. CI sets MAKE_INSTALL_FROZEN_ONLY=1 (step "Install dependencies"); any value
# but unset, empty or "1" is refused, so a mistyped one cannot read as permission to resolve anew. There is
# no unfrozen retry: it would drift from the committed lock and store the drifted packages in CI's install
# cache under that lock's key. A mismatch fails and names the command that regenerates the lock.
# node_modules goes first because a frozen install never prunes undeclared extras (a stray `@webgpu/types`
# survives `--frozen-lockfile` and even `--force`), and only the installed-packages test would notice one.
# The rebuild comes from the install cache (`~/.bun`), not from the network; CI starts with an empty tree.
	@case "$$MAKE_INSTALL_FROZEN_ONLY" in ""|1) ;; *) echo "install: MAKE_INSTALL_FROZEN_ONLY must be unset or 1, found '$$MAKE_INSTALL_FROZEN_ONLY'; refusing to guess unfrozen" >&2; exit 2 ;; esac
	@rm -rf node_modules
	@_t0=$$(date +%s); bun --no-env-file install --frozen-lockfile --registry=https://registry.npmjs.org || _rc=$$?; echo "gate-step: install $$(( $$(date +%s) - _t0 ))s" >&2; test $${_rc:-0} -eq 0 || { echo "install: frozen-lockfile install failed (lockfile/package.json mismatch or registry error); refusing to drift from bun.lock. Regenerate the lock deliberately with 'bun install --registry=https://registry.npmjs.org', review the bun.lock diff, and commit it, then re-run 'make install'" >&2; exit $$_rc; }

build: check-bun check-deps
	@_t0=$$(date +%s); LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} bun --no-env-file scripts/compile.ts || _rc=$$?; echo "gate-step: build $$(( $$(date +%s) - _t0 ))s" >&2; exit $${_rc:-0}

run: check-bun check-deps
	$(USER_ENV) bun start

check: check-bun check-deps check-tools
	bun --no-env-file run check

# Runs the gates one after another, also under make -j: together they are what CI runs.
verify: check-bun check-deps check-tools
	$(MAKE) check && $(MAKE) validate && $(MAKE) sbom

test: check-bun check-deps check-tools
	# Prints its own time, like the package.json scripts, so a grown suite shows in a bare `make test` log.
	# --timeout only bounds a hang: bun's own 5 s per test is short on a busy host. A later --timeout in TEST_ARGS wins.
	@_t0=$$(date +%s); NODE_ENV=test BUN_ENV=test bun --no-env-file test --timeout 60000 $(TEST_ARGS) || _rc=$$?; echo "gate-step: test $$(( $$(date +%s) - _t0 ))s" >&2; exit $${_rc:-0}

test-one: check-bun
	@test -n "$(FILE)" || { echo 'test-one: usage: make test-one FILE=tests/text.test.ts  (or FILE=tests/text, FILE=text, FILE=text.test, FILE=text.test.ts)' >&2; exit 2; }
	@f="$(FILE)"; case "$$f" in tests/browser/*|*run.py) echo "test-one: FILE=$$f launches the browser harness, not a bun test file; use 'make test-browser' for tests/browser/run.py" >&2; exit 2 ;; esac
	@f="$(FILE)"; case "$$f" in tests/*.test.ts) ;; tests/*.test) f="$$f.ts" ;; tests/*) f="$$f.test.ts" ;; esac; case "$$f" in */*) test -f "$$f" || { echo "test-one: no such test file: $$f (try FILE=tests/text.test.ts; patterns without / match by name, e.g. FILE=text)" >&2; exit 2; } ;; esac; case "$$f" in *.test.ts) ;; *.test) f="$$f.ts" ;; *) test -f "tests/$$f" || ls tests/*"$$f"*.test.ts >/dev/null 2>&1 || { echo "test-one: no test file matches FILE=$$f; a name pattern must match a basename under tests/ (e.g. FILE=text or FILE=tests/text)" >&2; exit 2; } ;; esac; case "$$f" in *.test.ts) ;; *) if test ! -f "tests/$$f" && test ! -f "tests/$$f.test.ts"; then n=$$(ls tests/*"$$f"*.test.ts 2>/dev/null | wc -l); if test "$$n" -gt 1; then echo "test-one: FILE=$$f matches several test files: $$(ls tests/*"$$f"*.test.ts | tr '\n' ' '); name one exactly, e.g. FILE=tests/server.test.ts" >&2; exit 2; fi; fi ;; esac
	@f="$(FILE)"; case "$$f" in tests/*.test.ts) ;; tests/*.test) f="$$f.ts" ;; tests/*) f="$$f.test.ts" ;; esac; if test ! -d node_modules/@novnc/novnc; then case "$$f" in tests/text.test.ts|tests/frames.test.ts|tests/session.test.ts|tests/childenv.test.ts|tests/termargv.test.ts|tests/*[Tt]ext*|text|text.test|text.test.ts) ;; *) echo "test-one: node_modules missing; run 'make install' first (pure suites like tests/text.test.ts, tests/frames.test.ts, tests/session.test.ts run before install; page-building suites need it)" >&2; exit 2 ;; esac; fi
	@f="$(FILE)"; case "$$f" in tests/*.test.ts) ;; tests/*.test) f="$$f.ts" ;; tests/*) f="$$f.test.ts" ;; *.test) f="$$f.ts" ;; esac; case "$$f" in */*) ;; *) if test -f "tests/$$f.test.ts"; then f="tests/$$f.test.ts"; elif test -f "tests/$$f"; then f="tests/$$f"; fi ;; esac; _t0=$$(date +%s); NODE_ENV=test BUN_ENV=test bun --no-env-file test --timeout 60000 $$f $(TEST_ARGS) || _rc=$$?; echo "gate-step: test-one $$(( $$(date +%s) - _t0 ))s" >&2; exit $${_rc:-0}

test-browser: check-bun check-deps
	@command -v uv >/dev/null 2>&1 || { echo "test-browser: uv not found on PATH; install uv $(PINNED_UV) (https://docs.astral.sh/uv/getting-started/installation/), which runs the pinned Playwright in tests/browser/run.py, then re-run" >&2; exit 2; }
	@test -n "$(PINNED_UV)" || { echo "test-browser: uv pin missing from .tool-versions; refusing to float the uv version" >&2; exit 2; }
	@test "$$(uv --version | cut -d' ' -f1-2)" = "uv $(PINNED_UV)" || { echo "test-browser: need uv $(PINNED_UV), found '$$(uv --version)'; install uv $(PINNED_UV) (https://docs.astral.sh/uv/getting-started/installation/)" >&2; exit 2; }
	@test -n "$(PINNED_PYTHON)" || { echo "test-browser: python pin missing from .tool-versions; refusing to float the interpreter" >&2; exit 2; }
	@test "$$(python3 -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")')" = "$(PINNED_PYTHON)" || { echo "test-browser: need python $(PINNED_PYTHON) (.tool-versions), found '$$(python3 -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")')'; install python $(PINNED_PYTHON) (https://www.python.org/downloads/, or mise/asdf via .tool-versions)" >&2; exit 2; }
	@if [ -z "$${CHROMIUM:-}" ] && { ! find "$(CURDIR)/.scratch/ms-playwright" -name 'chrome' -print 2>/dev/null | head -n 1 | grep -q . || ! find "$(CURDIR)/.scratch/ms-playwright" -name 'headless_shell' -print 2>/dev/null | head -n 1 | grep -q .; }; then echo "test-browser: no complete Chromium under .scratch/ms-playwright and CHROMIUM unset; installing the bundled Chromium for the pinned driver (one-time, ~150 MB, set CHROMIUM=/path/to/chromium to skip)"; LC_ALL=C TZ=UTC PYTHONHASHSEED=0 UV_CACHE_DIR="$(CURDIR)/.scratch/uv-cache" PLAYWRIGHT_BROWSERS_PATH="$(CURDIR)/.scratch/ms-playwright" uvx --no-sources --no-config --isolated --no-managed-python --python $(PINNED_PYTHON) --default-index=https://pypi.org/simple playwright==1.61.0 pyee==13.0.1 greenlet==3.5.6 typing-extensions==4.16.0 install chromium || { echo "test-browser: bundled Chromium install failed; set CHROMIUM=/path/to/chromium (see docs/browser-e2e.md) to use a system Chromium instead" >&2; exit 1; }; fi
	@_t0=$$(date +%s); LC_ALL=C TZ=UTC PYTHONHASHSEED=0 UV_CACHE_DIR="$(CURDIR)/.scratch/uv-cache" PLAYWRIGHT_BROWSERS_PATH="$(CURDIR)/.scratch/ms-playwright" SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} uv run --no-project --no-sources --no-config --no-managed-python --python $(PINNED_PYTHON) --default-index=https://pypi.org/simple tests/browser/run.py || _rc=$$?; echo "gate-step: test-browser $$(( $$(date +%s) - _t0 ))s" >&2; exit $${_rc:-0}

typecheck: check-bun check-deps
	NODE_ENV=test BUN_ENV=test bun --no-env-file run typecheck

validate: check-bun check-deps
	bun --no-env-file run validate

fmt: check-bun
	bun --no-env-file run fmt $(FILE)

demo: check-bun check-deps
	$(USER_ENV) SORTIE_MANAGER_SORTIE="$(CURDIR)/scripts/demo-sortie" bun start

# The scripts both shell lints read: `make shellcheck` here and `bun run check` in package.json, which
# repeats the list. tests/release.test.ts fails when the two differ.
SHELL_SCRIPTS := scripts/demo-sortie tests/fixtures/fake-sortie tests/browser/sortie

shellcheck:
	@_t0=$$(date +%s); _rc=0; for f in $(SHELL_SCRIPTS); do LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} bash -n "$$f" || { _rc=1; break; }; done; if test $$_rc -eq 0; then if command -v shellcheck >/dev/null 2>&1; then LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} shellcheck $(SHELL_SCRIPTS) || _rc=$$?; else echo "SKIP shell lint: shellcheck not on PATH (CI installs pinned 0.10.0 and runs it blocking)" >&2; fi; fi; echo "gate-step: shell lint $$(( $$(date +%s) - _t0 ))s" >&2; exit $$_rc

# CycloneDX inventory from the frozen lockfile (scripts/sbom.ts, no network). check-deps comes first because
# the licenses are read from node_modules. The output is ignored by git: a committed copy would drift.
# The generator never overwrites (wx), so that `bun scripts/sbom.ts <path>` cannot write through a
# symlink. This target writes only the default path and removes that file first (a symlink there is
# unlinked, not followed), so `make verify` can run again over an existing inventory.
sbom: check-bun check-deps
	@_t0=$$(date +%s); rm -f sbom.cdx.json && LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} bun --no-env-file scripts/sbom.ts || _rc=$$?; echo "gate-step: sbom $$(( $$(date +%s) - _t0 ))s" >&2; exit $${_rc:-0}

# Removes the compiled binary and what a gate run leaves behind: the untracked SBOM, the browser suite's
# screenshot directories, uv and playwright caches, the harness's bytecode cache and the suites' directories
# under .scratch/. Those are globs, not names, so a suite that adds a directory under a known prefix is
# covered. Everything else in .scratch/ stays, and so does node_modules: `rm -rf node_modules` is the full
# reset, after which the other gates ask for `make install`.
clean:
	rm -f sbom.cdx.json dist/sortie-manager
	@rm -rf .scratch/browser-e2e-* .scratch/uv-cache .scratch/ms-playwright .scratch/pycache .scratch/collector-* .scratch/copies-* .scratch/desktop-* .scratch/fetch-* .scratch/journal-home* .scratch/native-telemetry-* .scratch/ps-* .scratch/scrape-* .scratch/test-* .scratch/ts-probe* .scratch/counting-* .scratch/*-home .scratch/server-clock .scratch/sortie-fake .scratch/repro-profiles
	@echo "clean: removed sbom.cdx.json, dist/sortie-manager, browser-e2e dirs, uv/playwright caches, harness bytecode and gate .scratch state (node_modules stays; rm -rf node_modules for a full reset)"

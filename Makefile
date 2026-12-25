# Pin locale, timezone and timestamp base so builds and tests do not depend on host env.
# Build/test entry points also pass `bun --no-env-file` (install, run wrappers,
# check, test, audit, validate, sbom): Bun auto-loads `.env*` from the cwd, so a stray operator file beside
# the checkout could set `NODE_ENV`/`BUN_ENV`/`BUN_CONFIG_REGISTRY`/`TZ`/`LC_ALL` for the
# gate itself and make one checkout build differently from the same tree elsewhere.
# Real environment still wins; `bun start` keeps the documented operator `.env` auto-load.
# `run` and `demo` get back what the shell had: sortie may start the user's own tmux server, which would keep the pins.
USER_ENV := env -u LC_ALL -u TZ -u SOURCE_DATE_EPOCH $(foreach v,LC_ALL TZ SOURCE_DATE_EPOCH,$(if $($(v)),'$(v)=$($(v))'))
export LC_ALL := C
export TZ := UTC
# Keep NODE_ENV/BUN_ENV out of global exports. They select Bun’s env files. Test recipes set
# NODE_ENV=test BUN_ENV=test inline, as do package.json test scripts. `make run`/`make demo`
# preserve operator values and .env selection instead of forcing .env.test*. Default the
# epoch to 0 like package.json (`${SOURCE_DATE_EPOCH:-0}`). A git-derived default made
# `make test`/`make run` stamp different artifacts from `bun run test`/`bun start` on the same
# checkout. An empty env value counts as unset (`make`'s `?=` treats it as defined), so
# normalize it too, matching package.json's `:-0`.
ifeq ($(strip $(SOURCE_DATE_EPOCH)),)
export SOURCE_DATE_EPOCH := 0
endif
# .bun-version alone pins Bun (native bun/mise/asdf support, no python3/jq).
# PINNED_UV reads the uv pin from .tool-versions (the mise/asdf file) so the
# browser-harness version lives in one place; test-browser refuses a missing pin.
# tests/release.test.ts checks package.json packageManager agrees. check-bun gates every Bun
# target. check-deps names the missing node_modules install before typecheck/tests
# (otherwise imports fail cryptically), vendored-asset tests and run/demo page builds (otherwise 503
# `Bundle failed`). `make test` (all suites) needs node_modules too: page-build and
# vendored-asset suites resolve packages from it and fail cryptically (`Could not
# resolve "@fontsource/..."`) on a bare clone, so it shares check-deps. `make test-one`
# stays exempt for the fast single-file loop on pure suites (tests/text.test.ts,
# tests/frames.test.ts, tests/session.test.ts, tests/childenv.test.ts, tests/termargv.test.ts);
# a page-building single file without node_modules still fails with Bun's resolve error.
# check-tools names the undeclared host tools the full suites spawn: python3 (sortie JSON-
# depth fixture; desktop-fallback suite; browser-harness CLI checks), curl (release
# reproducibility wire fetch), openssl (Nomad mTLS TLS fixture in tests/nomad.test.ts) and
# bash (probe/journal/scrape/component sections run under `bash -c`; the sortie stand-ins
# shebang `#!/usr/bin/env bash`; the check gate's shell-lint leg runs `bash -n`) and
# git (tests/release.test.ts changelog-touch/version-tag guards walk `git log`/`git tag`;
# without it they SKIP locally — green — while CI, which pins fetch-depth: 0, runs them blocking).
# Without the gate a missing python3 fails the depth test with a bare expect mismatch and
# silently skips the desktop leg; a missing curl crashes the wire child with no tool named;
# a missing openssl fails the mTLS suite as a bare "Could not generate local Nomad TLS
# fixture" with no tool named; a missing bash dies with a bare ENOENT spawn error.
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
	  'make install     bun install --frozen-lockfile only (bun pinned in .bun-version; a lock mismatch fails naming the regen)' \
	  'make build       compile single native AOT binary to dist/sortie-manager (Bun 1.5 AOT + trim)' \
	  'make run         bun start (needs sortie on PATH; see README Run it)' \
	  'make demo        bun start against scripts/demo-sortie (no sortie needed)' \
	  'make test        bun test (all tests; needs make install first; TEST_ARGS=-t <name-regex> runs matching tests only)' \
	  'make test-one FILE=tests/text.test.ts   one test file (also FILE=tests/text, FILE=text, FILE=text.test, FILE=text.test.ts; a name matching several files refuses naming them; TEST_ARGS=-t <regex> filters within it)' \
	  'make test-browser  Chromium E2E against local fixtures (see docs/browser-e2e.md)' \
	  'make typecheck   bun check (built-in TypeScript checker)' \
	  'make check       bun check, bun test, bun audit, bash/shellcheck lint (see AGENTS.md Gates)' \
	  'make verify      make check + make validate + make sbom (full pre-commit gate; mirrors CI)' \
	  'make validate    bun lint --max-warnings=0 (built-in linter)' \
	  'make fmt FILE=src/pid.ts   bun fmt on the files you name (the tree as a whole is not kept in its format)' \
	  'make shellcheck  bash -n plus shellcheck when installed' \
	  'make sbom        CycloneDX SBOM from bun.lock (sbom.cdx.json, untracked; regenerates over an existing one)' \
	  'make clean       remove sbom.cdx.json, dist/sortie-manager and .scratch gate/browser state (node_modules stays)'

install: check-bun
# Frozen-only once: CI sets MAKE_INSTALL_FROZEN_ONLY=1 (see the Install
# dependencies step) and a mismatch fails naming the deliberate regen. The
# same frozen command serves every caller — there is no unfrozen retry to
# drift from the committed lock or poison CI's install cache under its
# key. Any value other than unset/empty or "1" refuses outright instead
# of silently reading as unfrozen: a typo'd CI value must not reopen the
# drift path the guard exists to close. `rm -rf node_modules` first: a
# frozen install over an existing tree never prunes undeclared extras
# (verified: a stray `@webgpu/types` survives `--frozen-lockfile` and
# even `--force`), so the installed tree could ship a package the lock
# never named while every gate but the installed-set test stayed green.
# The install cache (`~/.bun`) makes the rebuild a cache hit, not a
# re-download; CI starts from an empty tree, so the rm is a no-op there.
	@case "$$MAKE_INSTALL_FROZEN_ONLY" in ""|1) ;; *) echo "install: MAKE_INSTALL_FROZEN_ONLY must be unset or 1, found '$$MAKE_INSTALL_FROZEN_ONLY'; refusing to guess unfrozen" >&2; exit 2 ;; esac
	@rm -rf node_modules
	@_t0=$$(date +%s); bun --no-env-file install --frozen-lockfile --registry=https://registry.npmjs.org || _rc=$$?; echo "gate-step: install $$(( $$(date +%s) - _t0 ))s" >&2; test $${_rc:-0} -eq 0 || { echo "install: frozen-lockfile install failed (lockfile/package.json mismatch or registry error); refusing to drift from bun.lock. Regenerate the lock deliberately with 'bun install --registry=https://registry.npmjs.org', review the bun.lock diff, and commit it, then re-run 'make install'" >&2; exit $$_rc; }

build: check-bun check-deps
	@_t0=$$(date +%s); LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} bun --no-env-file scripts/compile.ts || _rc=$$?; echo "gate-step: build $$(( $$(date +%s) - _t0 ))s" >&2; exit $${_rc:-0}

run: check-bun check-deps
	$(USER_ENV) bun start

check: check-bun check-deps check-tools
	bun --no-env-file run check

# Run sequentially even with make -j. sbom joins check+validate so the documented
# full gate runs everything CI runs (CI's SBOM step had no local counterpart here).
verify: check-bun check-deps check-tools
	$(MAKE) check && $(MAKE) validate && $(MAKE) sbom

test: check-bun check-deps check-tools
	# Timed like the package.json legs so a grown suite shows in a bare `make test` log.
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

# One list for both gates (`make shellcheck` here, `bun run check` in package.json):
# adding a shell script to one recipe and not the other silently dropped it from
# one gate. Keep the two in step (pinned in tests/release.test.ts).
SHELL_SCRIPTS := scripts/demo-sortie tests/fixtures/fake-sortie tests/browser/sortie

shellcheck:
	@_t0=$$(date +%s); _rc=0; for f in $(SHELL_SCRIPTS); do LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} bash -n "$$f" || { _rc=1; break; }; done; if test $$_rc -eq 0; then if command -v shellcheck >/dev/null 2>&1; then LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} shellcheck $(SHELL_SCRIPTS) || _rc=$$?; else echo "SKIP shell lint: shellcheck not on PATH (CI installs pinned 0.10.0 and runs it blocking)" >&2; fi; fi; echo "gate-step: shell lint $$(( $$(date +%s) - _t0 ))s" >&2; exit $$_rc

# CycloneDX inventory from the frozen lockfile (scripts/sbom.ts, no network).
# check-deps gates it: licenseFor reads node_modules/<pkg>/package.json, so on
# a bare clone the generator silently emits NOASSERTION for every component
# (exit 0, plausible-looking file) instead of naming the missing install.
# Output is gitignored: regenerating is the point, committing it would drift.
# The generator refuses to clobber an existing output (wx) so a direct
# `bun scripts/sbom.ts <path>` can never overwrite through a symlink; this
# target writes only the fixed default path, so it removes that file first
# (a symlink there is unlinked, never followed) — which also makes
# `make verify` re-runnable over yesterday's inventory.
sbom: check-bun check-deps
	@_t0=$$(date +%s); rm -f sbom.cdx.json && LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} bun --no-env-file scripts/sbom.ts || _rc=$$?; echo "gate-step: sbom $$(( $$(date +%s) - _t0 ))s" >&2; exit $${_rc:-0}

# The compiled binary, plus what a gate run leaves behind: the untracked
# SBOM, the browser walkthrough per-run screenshot dirs, the harness-parse
# bytecode cache, and every gate suite's checkout-pinned `.scratch/` shard. The
# shard list is one glob set, not a name list: suites add dirs under
# `.scratch/` (collector-*, scrape-*, journal-*, *-home, test-*, ts-probe*,
# desktop-*, fetch-*, ps-*, counting-*) and a name list silently stopped
# covering them. `.scratch/` itself is gitignored operator state, so
# removing its contents is the whole reset; node_modules stays: removing
# it is a full reset (rm -rf node_modules), after which make install is
# required - the other gates name that.
clean:
	rm -f sbom.cdx.json dist/sortie-manager
	@rm -rf .scratch/browser-e2e-* .scratch/uv-cache .scratch/ms-playwright .scratch/pycache .scratch/collector-* .scratch/copies-* .scratch/desktop-* .scratch/fetch-* .scratch/journal-home* .scratch/native-telemetry-* .scratch/ps-* .scratch/scrape-* .scratch/test-* .scratch/ts-probe* .scratch/counting-* .scratch/*-home .scratch/server-clock .scratch/sortie-fake .scratch/repro-profiles
	@echo "clean: removed sbom.cdx.json, dist/sortie-manager, browser-e2e dirs, uv/playwright caches, harness bytecode and gate .scratch state (node_modules stays; rm -rf node_modules for a full reset)"

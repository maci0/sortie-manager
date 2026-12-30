# Pin locale/TZ/epoch and pass `--no-env-file` on gates so host settings or cwd `.env*` cannot skew builds/tests.
# `run`/`demo` restore caller env (`USER_ENV`) so `sortie` tmux servers never inherit pins, and keep `.env` loading.
USER_ENV := env -u LC_ALL -u TZ -u SOURCE_DATE_EPOCH $(foreach v,LC_ALL TZ SOURCE_DATE_EPOCH,$(if $($(v)),'$(v)=$($(v))'))
export LC_ALL := C
export TZ := UTC
# Keep NODE_ENV/BUN_ENV unexported (test recipes set them inline) so `run`/`demo` do not load `.env.test*`.
# Empty SOURCE_DATE_EPOCH counts as unset (matching `${SOURCE_DATE_EPOCH:-0}` in package.json).
ifeq ($(strip $(SOURCE_DATE_EPOCH)),)
export SOURCE_DATE_EPOCH := 0
endif
# Pins: `.bun-version` (Bun), `.tool-versions` (uv, Python).
# Guards: `check-bun` (version), `check-deps` (node_modules; `test-one` allows pure suites pre-install),
# `check-tools` (python3, curl, openssl, bash, git needed by full suites/CI parity).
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

.PHONY: help check-bun check-deps check-tools install build build-macos check-macos run check verify test test-one test-browser typecheck validate fmt demo shellcheck sbom clean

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
	  'make build-macos cross-compile dist/sortie-manager-darwin-arm64 on any host (no AOT) and verify its signature' \
	  'make check-macos build the same non-AOT configuration for Linux x64 and run its --version (needs Linux x64)' \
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
	  'make clean       remove sbom.cdx.json, dist/sortie-manager* and .scratch gate/browser state (node_modules stays)'

install: check-bun
# Always frozen (MAKE_INSTALL_FROZEN_ONLY must be unset/empty or 1); wipe node_modules first because
# `--frozen-lockfile` never prunes undeclared extras. Rebuilds from `~/.bun` cache.
	@case "$$MAKE_INSTALL_FROZEN_ONLY" in ""|1) ;; *) echo "install: MAKE_INSTALL_FROZEN_ONLY must be unset or 1, found '$$MAKE_INSTALL_FROZEN_ONLY'; refusing to guess unfrozen" >&2; exit 2 ;; esac
	@rm -rf node_modules
	@_t0=$$(date +%s); bun --no-env-file install --frozen-lockfile --registry=https://registry.npmjs.org || _rc=$$?; echo "gate-step: install $$(( $$(date +%s) - _t0 ))s" >&2; test $${_rc:-0} -eq 0 || { echo "install: frozen-lockfile install failed (lockfile/package.json mismatch or registry error); refusing to drift from bun.lock. Regenerate the lock deliberately with 'bun install --registry=https://registry.npmjs.org', review the bun.lock diff, and commit it, then re-run 'make install'" >&2; exit $$_rc; }

build: check-bun check-deps
	@_t0=$$(date +%s); LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} bun --no-env-file scripts/compile.ts || _rc=$$?; echo "gate-step: build $$(( $$(date +%s) - _t0 ))s" >&2; exit $${_rc:-0}

build-macos: check-bun check-deps
	@_t0=$$(date +%s); LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} bun --no-env-file scripts/compile.ts --target=bun-darwin-arm64 || _rc=$$?; echo "gate-step: build-macos $$(( $$(date +%s) - _t0 ))s" >&2; exit $${_rc:-0}

# A Linux host cannot run the macOS file, so this runs its twin: same bundle and options, Linux runtime.
check-macos: check-bun check-deps
	@LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} bun --no-env-file scripts/compile.ts --target=bun-linux-x64
	@want="sortie-manager $$(bun -e 'console.log(JSON.parse(await Bun.file("package.json").text()).version)')"; got="$$(./dist/sortie-manager-linux-x64 --version)"; test "$$got" = "$$want" || { echo "check-macos: the Linux twin reported '$$got', expected '$$want'" >&2; exit 1; }

run: check-bun check-deps
	$(USER_ENV) bun start

check: check-bun check-deps check-tools
	bun --no-env-file run check

# Sequential gate chain (safe under make -j); mirrors CI.
verify: check-bun check-deps check-tools
	$(MAKE) check && $(MAKE) validate && $(MAKE) sbom

test: check-bun check-deps check-tools
	# 60s per-test timeout overrides Bun's 5s default on busy hosts; later --timeout in TEST_ARGS wins.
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

# Kept in sync with package.json `check` (verified by tests/release.test.ts).
SHELL_SCRIPTS := scripts/demo-sortie tests/fixtures/fake-sortie tests/browser/sortie

shellcheck:
	@_t0=$$(date +%s); _rc=0; for f in $(SHELL_SCRIPTS); do LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} bash -n "$$f" || { _rc=1; break; }; done; if test $$_rc -eq 0; then if command -v shellcheck >/dev/null 2>&1; then LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} shellcheck $(SHELL_SCRIPTS) || _rc=$$?; else echo "SKIP shell lint: shellcheck not on PATH (CI installs pinned 0.10.0 and runs it blocking)" >&2; fi; fi; echo "gate-step: shell lint $$(( $$(date +%s) - _t0 ))s" >&2; exit $$_rc

# Offline CycloneDX SBOM (needs node_modules for licenses). Unlinks default path first so `make verify`
# re-runs cleanly while direct `bun scripts/sbom.ts <path>` keeps O_EXCL no-clobber safety.
sbom: check-bun check-deps
	@_t0=$$(date +%s); rm -f sbom.cdx.json && LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=$${SOURCE_DATE_EPOCH:-0} bun --no-env-file scripts/sbom.ts || _rc=$$?; echo "gate-step: sbom $$(( $$(date +%s) - _t0 ))s" >&2; exit $${_rc:-0}

# Removes binary, untracked SBOM, and gate/browser .scratch artifacts (keeps node_modules).
clean:
	rm -f sbom.cdx.json dist/sortie-manager dist/sortie-manager-darwin-arm64 dist/sortie-manager-linux-x64
	@rm -rf .scratch/browser-e2e-* .scratch/uv-cache .scratch/ms-playwright .scratch/pycache .scratch/collector-* .scratch/copies-* .scratch/desktop-* .scratch/fetch-* .scratch/journal-home* .scratch/native-telemetry-* .scratch/ps-* .scratch/scrape-* .scratch/test-* .scratch/ts-probe* .scratch/counting-* .scratch/*-home .scratch/server-clock .scratch/sortie-fake .scratch/repro-profiles
	@echo "clean: removed sbom.cdx.json, dist/sortie-manager*, browser-e2e dirs, uv/playwright caches, harness bytecode and gate .scratch state (node_modules stays; rm -rf node_modules for a full reset)"

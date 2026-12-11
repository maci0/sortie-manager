# Pin locale, timezone and timestamp base so builds and tests do not depend on host env.
export LC_ALL := C
export TZ := UTC
# NODE_ENV/BUN_ENV are NOT exported here: they select Bun's env-file set, so pinning
# them for every target would make `make run`/`make demo` load .env.test* instead of
# the operator's .env. Test recipes below set NODE_ENV=test BUN_ENV=test inline, and
# package.json scripts pin them too; run/demo leave the operator's values untouched.
export SOURCE_DATE_EPOCH ?= $(shell git log -1 --format=%ct 2>/dev/null || echo 0)
# Sole bun version source is .bun-version (bun/mise/asdf read it natively). package.json
# packageManager must agree — tests/release.test.ts fails when they drift. No python3/jq
# needed to read a one-line file. Every bun-running target gates on it via check-bun.
.DEFAULT_GOAL := help
PINNED_BUN := $(shell cat .bun-version 2>/dev/null)
BUN_VERSION := $(shell bun --version 2>/dev/null)
define check_bun_recipe
@test -n "$(PINNED_BUN)" || { echo "check-bun: .bun-version missing or empty" >&2; exit 2; }
@test "$(BUN_VERSION)" = "$(PINNED_BUN)" || { echo "need bun $(PINNED_BUN) (.bun-version), found '$(BUN_VERSION)'; see .tool-versions" >&2; exit 2; }
endef

.PHONY: help check-bun check-vnu install run check verify test test-one typecheck validate demo shellcheck

check-bun:
	$(check_bun_recipe)

# Fail fast in verify/validate: name a missing jar or java before the test run,
# instead of after it (validate recipe itself checks again under `bun run validate`).
check-vnu:
	@test -n "$$VNU_JAR" && test -f "$$VNU_JAR" || { echo "check-vnu: set VNU_JAR to the path of vnu.jar (see README Develop)" >&2; exit 2; }
	@command -v java >/dev/null 2>&1 || { echo "check-vnu: java not found on PATH; install a JRE (see README Develop)" >&2; exit 2; }

help:
	@printf '%s\n' \
	  'make install     bun install --frozen-lockfile (bun pinned in .bun-version)' \
	  'make run         bun start (needs sortie on PATH; see README Run it)' \
	  'make demo        bun start against scripts/demo-sortie (no sortie needed)' \
	  'make test        bun test (all tests; TEST_ARGS=-t <name-regex> runs matching tests only)' \
	  'make test-one FILE=tests/text.test.ts   one test file (patterns pass through: make test-one FILE=text)' \
	  'make typecheck   tsc --noEmit' \
	  'make check       tsc --noEmit, bun test, bash -n on the shell scripts' \
	  'make verify      make check + make validate (the full pre-commit gate; needs VNU_JAR)' \
	  'make validate    VNU on web/index.html + web/style.css (needs VNU_JAR and java; see README Develop)' \
	  'make shellcheck  bash -n plus shellcheck when installed'

install: check-bun
	bun install --frozen-lockfile

run: check-bun
	bun start

check: check-bun
	bun run check

# check-vnu stays a prerequisite so a missing jar/java fails before tsc/tests
# even without -j; `check validate` then run in order on one line, so a -j
# flag cannot run validate beside (or before) check. Plain prerequisites
# carry no order: GNU make may build them concurrently.
verify: check-bun check-vnu
	$(MAKE) check && $(MAKE) validate

test: check-bun
	NODE_ENV=test BUN_ENV=test bun test $(TEST_ARGS)

test-one: check-bun
	@test -n "$(FILE)" || { echo 'test-one: usage: make test-one FILE=tests/text.test.ts  (or FILE=text)' >&2; exit 2; }
	NODE_ENV=test BUN_ENV=test bun test $(FILE)

typecheck: check-bun
	NODE_ENV=test BUN_ENV=test bun run typecheck

validate: check-bun check-vnu
	bun run validate

demo: check-bun
	SORTIE_MANAGER_SORTIE="$(CURDIR)/scripts/demo-sortie" bun start

shellcheck:
	bash -n scripts/demo-sortie && bash -n tests/fixtures/fake-sortie && { if command -v shellcheck >/dev/null 2>&1; then shellcheck scripts/demo-sortie tests/fixtures/fake-sortie; else echo "make shellcheck: shellcheck not installed, skipping shell lint (CI installs 0.10.0-2 and runs it blocking)" >&2; fi; }

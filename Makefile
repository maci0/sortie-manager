# Pin locale, timezone and timestamp base so builds and tests do not depend on host env.
export LC_ALL := C
export TZ := UTC
export SOURCE_DATE_EPOCH ?= $(shell git log -1 --format=%ct 2>/dev/null || echo 0)
# Sole bun version source is packageManager in package.json. Fail before installing with any other bun.
BUN_VERSION := $(shell bun --version 2>/dev/null)
PINNED_BUN := $(shell python3 -c "import json;print(json.load(open('package.json'))['packageManager'].split('@')[1])" 2>/dev/null)

.PHONY: help install run check verify test test-one typecheck validate demo shellcheck

help:
	@printf '%s\n' \
	  'make install     bun install --frozen-lockfile (pinned by packageManager/.bun-version)' \
	  'make run         bun start (needs sortie on PATH; see README Run it)' \
	  'make demo        bun start against scripts/demo-sortie (no sortie needed)' \
	  'make test        bun test (all tests)' \
	  'make test-one FILE=tests/text.test.ts   one test file (patterns pass through: make test-one FILE=text)' \
	  'make typecheck   tsc --noEmit' \
	  'make check       tsc --noEmit, bun test, bash -n on the shell scripts' \
	  'make verify      make check + make validate (the full pre-commit gate; needs VNU_JAR)' \
	  'make validate    VNU on web/index.html + web/style.css (needs VNU_JAR and java; see README Develop)' \
	  'make shellcheck  bash -n scripts/demo-sortie tests/fixtures/fake-sortie'

install:
	@test "$(BUN_VERSION)" = "$(PINNED_BUN)" || { echo "install: need bun $(PINNED_BUN) (packageManager), found '$(BUN_VERSION)'; see .tool-versions" >&2; exit 2; }
	bun install --frozen-lockfile

run:
	bun start

check:
	bun run check

verify: check validate

test:
	bun test $(TEST_ARGS)

test-one:
	@test -n "$(FILE)" || { echo 'test-one: usage: make test-one FILE=tests/text.test.ts  (or FILE=text)' >&2; exit 2; }
	bun test $(FILE)

typecheck:
	bun run typecheck

validate:
	bun run validate

demo:
	SORTIE_MANAGER_SORTIE=$(CURDIR)/scripts/demo-sortie bun start

shellcheck:
	bash -n scripts/demo-sortie && bash -n tests/fixtures/fake-sortie

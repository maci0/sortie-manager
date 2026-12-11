.PHONY: help install run check test test-one typecheck validate demo shellcheck

help:
	@printf '%s\n' \
	  'make install     bun install --frozen-lockfile (pinned by packageManager/.bun-version)' \
	  'make run         bun start (needs sortie on PATH; see README Run it)' \
	  'make demo        bun start against scripts/demo-sortie (no sortie needed)' \
	  'make test        bun test (all tests)' \
	  'make test-one FILE=tests/text.test.ts   one test file (patterns pass through: make test-one FILE=text)' \
	  'make typecheck   tsc --noEmit' \
	  'make check       tsc --noEmit, bun test, bash -n on the shell scripts' \
	  'make validate    VNU on web/index.html + web/style.css (needs VNU_JAR and java; see README Develop)' \
	  'make shellcheck  bash -n scripts/demo-sortie tests/fixtures/fake-sortie'

install:
	bun install --frozen-lockfile

run:
	bun start

check:
	bun run check

test:
	bun test $(TEST_ARGS)

test-one:
	bun test $(FILE)

typecheck:
	bun run typecheck

validate:
	bun run validate

demo:
	SORTIE_MANAGER_SORTIE=$(CURDIR)/scripts/demo-sortie bun start

shellcheck:
	bash -n scripts/demo-sortie tests/fixtures/fake-sortie

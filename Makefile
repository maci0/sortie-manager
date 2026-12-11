.PHONY: install run check test typecheck validate demo

install:
	bun install --frozen-lockfile

run:
	bun start

check:
	bun run check

test:
	bun test

typecheck:
	bun run typecheck

validate:
	bun run validate

demo:
	SORTIE_MANAGER_SORTIE=$(CURDIR)/scripts/demo-sortie bun start

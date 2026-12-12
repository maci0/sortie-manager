# Pin locale, timezone and timestamp base so builds and tests do not depend on host env.
export LC_ALL := C
export TZ := UTC
# NODE_ENV/BUN_ENV are NOT exported here: they select Bun's env-file set, so pinning
# them for every target would make `make run`/`make demo` load .env.test* instead of
# the operator's .env. Test recipes below set NODE_ENV=test BUN_ENV=test inline, and
# package.json scripts pin them too; run/demo leave the operator's values untouched.
# Default 0, matching package.json scripts (`${SOURCE_DATE_EPOCH:-0}`): one timestamp
# base for make and bun entry points on a given checkout. A git-derived default here
# made `make test`/`make run` stamp a different epoch than `bun run test`/`bun start`
# on the same tree, so an artifact built via make differed from one built via bun.
export SOURCE_DATE_EPOCH ?= 0
# Sole bun version source is .bun-version (bun/mise/asdf read it natively). package.json
# packageManager must agree — tests/release.test.ts fails when they drift. No python3/jq
# needed to read a one-line file. Every bun-running target gates on it via check-bun.
# check-deps gates every target that needs node_modules (tsc, vendored-asset tests,
# and the page build behind run/demo): without it a clean clone dies as
# `tsc: command not found` (127) or serves a 503 `Bundle failed` page instead of
# naming the missing install. test/test-one deliberately do not gate: most suites
# run on a bare clone, so the single-file loop works pre-install.
VNU_JAR ?= .scratch/vnu.jar
export VNU_JAR
.DEFAULT_GOAL := help
PINNED_BUN := $(shell cat .bun-version 2>/dev/null)
BUN_VERSION := $(shell bun --version 2>/dev/null)
# vnu.jar pin: vnu publishes only a floating `latest` release, so the sha256
# below is the version. CI and local runs fetch through `fetch-vnu` only, so
# the hash is stated once here and nowhere else executable; README and
# tests/release.test.ts name it to prove the copies agree. `latest` may move
# under this hash (a new vnu release): fetch-vnu then fails closed and the
# bump is one deliberate line here plus the README/test literals.
VNU_SHA256 := 92b0cb708e011d7e3267f53746291a56149b1b355d6eca209b5252fdae534191
VNU_URL := https://github.com/validator/validator/releases/download/latest/vnu.jar
define check_bun_recipe
@test -n "$(PINNED_BUN)" || { echo "check-bun: .bun-version missing or empty" >&2; exit 2; }
@command -v bun >/dev/null 2>&1 || { echo "check-bun: bun not found on PATH; install bun $(PINNED_BUN) (https://bun.sh, or mise/asdf via .tool-versions), then re-run" >&2; exit 2; }
@test "$(BUN_VERSION)" = "$(PINNED_BUN)" || { echo "need bun $(PINNED_BUN) (.bun-version), found '$(BUN_VERSION)'; install bun $(PINNED_BUN) (https://bun.sh, or mise/asdf via .tool-versions)" >&2; exit 2; }
endef

.PHONY: help check-bun check-deps check-vnu fetch-vnu install run check verify test test-one test-browser typecheck validate demo shellcheck

check-bun:
	$(check_bun_recipe)

check-deps:
	@test -d node_modules/typescript || { echo "check-deps: node_modules missing; run 'make install' first" >&2; exit 2; }

# Fail fast in verify/validate: name a missing jar or java before the test run,
# instead of after it (validate recipe itself checks again under `bun run validate`).
# A present jar is still hash-checked here: fetch-vnu pins it, but a hand-fetched
# or stale $VNU_JAR must not silently validate under a different checker.
# The JRE major is pinned to 21 like CI (temurin 21.0.5+11): vnu.jar output/exit
# can differ across JVM majors, so any other major validates under a different
# checker than CI. `java -version` writes to stderr on every JDK line.
check-vnu:
	@test -n "$$VNU_JAR" && test -f "$$VNU_JAR" || { echo "check-vnu: $$VNU_JAR not found (make fetch-vnu installs the pinned jar; see README Develop)" >&2; exit 2; }
	@if command -v sha256sum >/dev/null 2>&1; then echo "$(VNU_SHA256)  $$VNU_JAR" | sha256sum -c - >/dev/null; elif command -v shasum >/dev/null 2>&1; then echo "$(VNU_SHA256)  $$VNU_JAR" | shasum -a 256 -c - >/dev/null; else echo "check-vnu: sha256sum or shasum required to verify VNU_JAR" >&2; exit 2; fi || { echo "check-vnu: $$VNU_JAR does not match the pinned vnu.jar sha256 ($(VNU_SHA256)); refetch with make fetch-vnu" >&2; exit 2; }
	@command -v java >/dev/null 2>&1 || { echo "check-vnu: java not found on PATH; install a JRE 21 (see README Develop)" >&2; exit 2; }
	@java -version 2>&1 | head -n 1 | grep -Eq 'version "21(\.|")' || { echo "check-vnu: java is not version 21 (CI pins temurin 21.0.5+11); install a JRE 21 (see README Develop)" >&2; exit 2; }

# The one vnu.jar fetch: CI and local runs fetch through this target only, so
# the download URL, retries and sha256 check exist once. The OS-specific
# verifier split stays (GNU sha256sum vs BSD shasum). A hash mismatch fails
# closed: `latest` moved under the pin, so re-pinning is a deliberate edit
# to VNU_SHA256 above. VNU_JAR overrides the destination (CI sets it under
# $RUNNER_TEMP); default is .scratch/vnu.jar (git-ignored). No java is
# fetched: validate/check-vnu name it separately so a missing JRE fails fast
# without a download.
fetch-vnu:
	@command -v curl >/dev/null 2>&1 || { echo "fetch-vnu: curl not found on PATH; install curl (or fetch $(VNU_URL) to $${VNU_JAR:-.scratch/vnu.jar} and verify sha256 $(VNU_SHA256))" >&2; exit 2; }
	@command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 || { echo "fetch-vnu: sha256sum or shasum required to verify downloaded vnu.jar" >&2; exit 2; }
	@mkdir -p "$$(dirname "$${VNU_JAR:-.scratch/vnu.jar}")"
	@curl -fsSL --retry 3 --retry-delay 5 --retry-all-errors "$(VNU_URL)" -o "$${VNU_JAR:-.scratch/vnu.jar}"
	@if command -v sha256sum >/dev/null 2>&1; then echo "$(VNU_SHA256)  $${VNU_JAR:-.scratch/vnu.jar}" | sha256sum -c -; elif command -v shasum >/dev/null 2>&1; then echo "$(VNU_SHA256)  $${VNU_JAR:-.scratch/vnu.jar}" | shasum -a 256 -c -; else echo "fetch-vnu: sha256sum or shasum required" >&2; exit 2; fi
	@echo "fetch-vnu: $${VNU_JAR:-.scratch/vnu.jar} verified; now: make validate"

help:
	@printf '%s\n' \
	  'make install     bun install --frozen-lockfile (bun pinned in .bun-version)' \
	  'make run         bun start (needs sortie on PATH; see README Run it)' \
	  'make demo        bun start against scripts/demo-sortie (no sortie needed)' \
	  'make test        bun test (all tests; TEST_ARGS=-t <name-regex> runs matching tests only)' \
	  'make test-one FILE=tests/text.test.ts   one test file (patterns pass through: make test-one FILE=text)' \
	  'make test-browser  Chromium E2E against local fixtures (see docs/browser-e2e.md)' \
	  'make typecheck   tsc --noEmit' \
	  'make check       tsc --noEmit, bun test, bash -n on the shell scripts' \
	  'make verify      make check + make validate (full pre-commit gate; .scratch/vnu.jar unless VNU_JAR set)' \
	  'make validate    VNU on web/index.html + web/style.css (.scratch/vnu.jar unless VNU_JAR set; needs JRE 21)' \
	  'make fetch-vnu   download the pinned vnu.jar (sha256-checked) for validate' \
	  'make shellcheck  bash -n plus shellcheck when installed'

install: check-bun
	bun install --frozen-lockfile

run: check-bun check-deps
	bun start

check: check-bun check-deps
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
	@case "$(FILE)" in */*) test -f "$(FILE)" || { echo "test-one: no such test file: $(FILE) (patterns without / match by name, e.g. FILE=text)" >&2; exit 2; } ;; esac
	NODE_ENV=test BUN_ENV=test bun test $(FILE)

test-browser: check-bun check-deps
	uv run --no-project tests/browser/run.py

typecheck: check-bun check-deps
	NODE_ENV=test BUN_ENV=test bun run typecheck

validate: check-bun check-deps check-vnu
	bun run validate

demo: check-bun check-deps
	SORTIE_MANAGER_SORTIE="$(CURDIR)/scripts/demo-sortie" bun start

shellcheck:
	bash -n scripts/demo-sortie && bash -n tests/fixtures/fake-sortie && { if command -v shellcheck >/dev/null 2>&1; then shellcheck scripts/demo-sortie tests/fixtures/fake-sortie; else echo "make shellcheck: shellcheck not installed, skipping shell lint (CI installs pinned 0.10.0 and runs it blocking)" >&2; fi; }

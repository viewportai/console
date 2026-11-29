# One task interface: `make check` runs everything CI runs, in order (see CONTRIBUTING.md).
# Console needs Node >= 22.13 (unflagged node:sqlite). `.nvmrc` names the version CI and local runs use.
# pnpm through corepack when it is there, else pnpm on PATH (Node 25 and later ship without corepack).
PNPM := $(shell if command -v corepack >/dev/null 2>&1; then echo corepack pnpm; elif command -v pnpm >/dev/null 2>&1; then echo pnpm; fi)
ifeq ($(PNPM),)
PNPM = sh -c 'echo "Install pnpm, or run \`npm install -g corepack\` first." >&2; exit 1' --
endif
PKG := packages/console
WEB := packages/web
# Maintainers only: the Viewport website checkout whose src/ui the web UI vendors (DESIGN 10), read with
# `git show`, never checked out. `make ui-sync LANDING_REF=<branch or commit>` names the site revision to compare.
LANDING ?= ../landing
LANDING_REF ?=
UI_FILES := button-variants.ts button.tsx cn.ts code-theme.ts eyebrow.tsx index.ts panel.tsx tailwind-preset.js tokens.css
# The web UI's output. A running Console serves packages/console/dist/web; `make check` builds into the e2e copy
# instead (see check below), so tests never replace files under a live Console.
WEB_OUT ?= packages/console/dist/web
E2E_WEB_OUT := $(abspath $(WEB))/.e2e-web
.PHONY: setup fix lint types test build examples docs check node-version web-build e2e e2e-web ui-sync smoke

node-version:
	@node -e 'const [a,b]=process.versions.node.split(".").map(Number); if (a<22||(a===22&&b<13)) { console.error("Node "+process.versions.node+" is too old: Console needs >= 22.13 (node:sqlite). Use the version in .nvmrc."); process.exit(1) }'

setup: node-version
	$(PNPM) install --frozen-lockfile

fix:
	$(PNPM) exec biome check --write .

lint:
	$(PNPM) exec biome check --error-on-warnings .
	node $(WEB)/scripts/check-safety.mjs

types: node-version
	cd $(PKG) && $(PNPM) exec tsc --noEmit
	cd $(WEB) && $(PNPM) exec tsc --noEmit
	cd $(PKG) && $(PNPM) exec tsc --noEmit -p ../../examples/ts/tsconfig.json

test: node-version
	cd $(PKG) && $(PNPM) exec vitest run --coverage
	cd $(WEB) && $(PNPM) exec vitest run --coverage

build: node-version
	cd $(PKG) && $(PNPM) exec tsup
	node $(WEB)/scripts/check-viewer.mjs
	cd $(WEB) && node scripts/build.mjs $(abspath $(WEB_OUT))
	cd $(PKG) && $(PNPM) exec publint --pack npm
	cd $(PKG) && $(PNPM) exec attw --pack . --profile esm-only

examples: node-version
	cd $(PKG) && $(PNPM) exec tsup
	node scripts/run-examples.mjs
	node scripts/check-web-served.mjs

docs:
	node scripts/check-docs.mjs

# The web UI into packages/console/dist/web, swapped in by rename (scripts/build.mjs): a running Console never sees
# a half-built or missing directory.
web-build: node-version
	node $(WEB)/scripts/check-viewer.mjs
	cd $(WEB) && node scripts/build.mjs $(abspath $(WEB_OUT))

# The e2e copy of the web UI, which only the e2e fixture serves.
e2e-web: node-version
	node $(WEB)/scripts/check-viewer.mjs
	cd $(WEB) && node scripts/build.mjs $(E2E_WEB_OUT)

# End to end against the real built server with in-process daemons (keyless), serving the e2e copy. Uses a Chromium
# already installed in the shared Playwright cache (or PLAYWRIGHT_CHROMIUM_PATH); never downloads browsers.
e2e: e2e-web
	cd $(WEB) && E2E_WEB_ROOT=$(E2E_WEB_OUT) $(PNPM) exec playwright test

# A real start of the built Console (scripts/smoke-start.mjs): serve with a temporary --home, sign in, load the app.
smoke: build
	node scripts/smoke-start.mjs

# Maintainers only, not part of `make check`: fails when packages/web/src/ui drifts from the website's src/ui.
ui-sync:
	@if [ ! -d "$(LANDING)/.git" ] && [ ! -f "$(LANDING)/.git" ]; then echo "ui-sync: no website checkout at $(LANDING) (set LANDING=<path>); skipped"; exit 0; fi; \
	if [ -z "$(LANDING_REF)" ]; then echo "ui-sync: set LANDING_REF=<branch or commit> of the website to compare against"; exit 2; fi; \
	status=0; for f in $(UI_FILES); do \
	  if ! git -C "$(LANDING)" show "$(LANDING_REF):src/ui/$$f" | diff -q - "$(WEB)/src/ui/$$f" >/dev/null; then \
	    echo "ui-sync: $(WEB)/src/ui/$$f differs from $(LANDING_REF):src/ui/$$f"; status=1; fi; \
	done; \
	extra=$$(git -C "$(LANDING)" ls-tree --name-only "$(LANDING_REF)" src/ui/ | sed 's#src/ui/##' | sort | tr '\n' ' '); \
	if [ "$$extra" != "$$(echo $(UI_FILES) | tr ' ' '\n' | sort | tr '\n' ' ')" ]; then echo "ui-sync: the landing's src/ui file list changed: $$extra"; status=1; fi; \
	if [ $$status -eq 0 ]; then echo "ui-sync: src/ui matches $(LANDING_REF)"; fi; exit $$status

# Inside check, the build's web step writes the e2e copy, never the live packages/console/dist/web.
check: WEB_OUT = $(E2E_WEB_OUT)
check: lint build types test examples docs e2e

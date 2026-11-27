# One task interface: `make check` runs everything CI runs, in order (see CONTRIBUTING.md).
# Console needs Node >= 22.13 (unflagged node:sqlite). `.nvmrc` names the version CI and local runs use.
PNPM := corepack pnpm
PKG := packages/console
WEB := packages/web
# The landing checkout whose src/ui the web UI copies (DESIGN 10), read with `git show`, never checked out.
LANDING ?= ../landing
LANDING_REF ?= revamp/2026-11
UI_FILES := button-variants.ts button.tsx cn.ts code-theme.ts eyebrow.tsx index.ts panel.tsx tailwind-preset.js tokens.css
.PHONY: setup fix lint types test build examples docs check node-version web-build e2e ui-sync

node-version:
	@node -e 'const [a,b]=process.versions.node.split(".").map(Number); if (a<22||(a===22&&b<13)) { console.error("Node "+process.versions.node+" is too old: Console needs >= 22.13 (node:sqlite). Use the version in .nvmrc."); process.exit(1) }'

setup: node-version
	$(PNPM) install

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
	cd $(WEB) && $(PNPM) exec vite build
	cd $(PKG) && $(PNPM) exec publint --pack npm
	cd $(PKG) && $(PNPM) exec attw --pack . --profile esm-only

examples: node-version
	cd $(PKG) && $(PNPM) exec tsup
	node scripts/run-examples.mjs
	node scripts/check-web-served.mjs

docs:
	node scripts/check-docs.mjs

# The web UI builds into packages/console/dist/web; tsup cleans dist, so it builds after every tsup run.
web-build: node-version
	node $(WEB)/scripts/check-viewer.mjs
	cd $(WEB) && $(PNPM) exec vite build

# End to end against the real built server with in-process daemons (keyless). Uses a Chromium already installed
# in the shared Playwright cache (or PLAYWRIGHT_CHROMIUM_PATH); never downloads browsers.
e2e: web-build
	cd $(WEB) && $(PNPM) exec playwright test

# Fails when packages/web/src/ui drifts from the landing's src/ui (skipped when the landing checkout is absent).
ui-sync:
	@if [ ! -d "$(LANDING)/.git" ] && [ ! -f "$(LANDING)/.git" ]; then echo "ui-sync: no landing checkout at $(LANDING); skipped"; exit 0; fi; \
	status=0; for f in $(UI_FILES); do \
	  if ! git -C "$(LANDING)" show "$(LANDING_REF):src/ui/$$f" | diff -q - "$(WEB)/src/ui/$$f" >/dev/null; then \
	    echo "ui-sync: $(WEB)/src/ui/$$f differs from $(LANDING_REF):src/ui/$$f"; status=1; fi; \
	done; \
	extra=$$(git -C "$(LANDING)" ls-tree --name-only "$(LANDING_REF)" src/ui/ | sed 's#src/ui/##' | sort | tr '\n' ' '); \
	if [ "$$extra" != "$$(echo $(UI_FILES) | tr ' ' '\n' | sort | tr '\n' ' ')" ]; then echo "ui-sync: the landing's src/ui file list changed: $$extra"; status=1; fi; \
	if [ $$status -eq 0 ]; then echo "ui-sync: src/ui matches $(LANDING_REF)"; fi; exit $$status

check: lint build types test examples docs web-build e2e ui-sync

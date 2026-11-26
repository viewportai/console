# One task interface (FOUNDATIONS 10.2). `make check` runs everything in order.
# Console needs Node >= 22.13 (unflagged node:sqlite). `.nvmrc` names the version CI and local runs use.
PNPM := corepack pnpm
PKG := packages/console
.PHONY: setup fix lint types test build examples docs check node-version

node-version:
	@node -e 'const [a,b]=process.versions.node.split(".").map(Number); if (a<22||(a===22&&b<13)) { console.error("Node "+process.versions.node+" is too old: Console needs >= 22.13 (node:sqlite). Use the version in .nvmrc."); process.exit(1) }'

setup: node-version
	$(PNPM) install

fix:
	$(PNPM) exec biome check --write .

lint:
	$(PNPM) exec biome check .

types: node-version
	cd $(PKG) && $(PNPM) exec tsc --noEmit

test: node-version
	cd $(PKG) && $(PNPM) exec vitest run --coverage

build: node-version
	cd $(PKG) && $(PNPM) exec tsup
	cd $(PKG) && $(PNPM) exec publint --pack npm
	cd $(PKG) && $(PNPM) exec attw --pack . --profile esm-only

examples:
	@echo "examples: the examples slice lands later (DESIGN.md Build status); nothing to run"

docs:
	@echo "docs: the docs slice lands later (DESIGN.md Build status); nothing to run"

check: lint types test build examples docs

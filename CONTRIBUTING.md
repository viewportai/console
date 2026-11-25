# Contributing to Viewport Console

Thanks for helping. This repo holds one npm package, `packages/console` (`@viewportai/console`: server, CLI, client
and test helpers), and the web UI in `packages/web` (private, built into the package).

## Setup

Requirements: Node 22.13+ (unflagged `node:sqlite`; `.nvmrc` names the version we use), pnpm through corepack.

```sh
make setup     # installs dependencies
make check     # lint, types, tests with coverage, build (publint, attw), examples, docs
```

Until `@viewportai/daemon`, `@viewportai/hitl` and `@viewportai/core` are published, this repo expects their checkouts
where `packages/console/package.json` links them by path.

## Rules

- Conventional commits (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`).
- Every behavior change has a test. Security paths fail closed (an answer that cannot be delivered is never assumed
  approved, a request without proof of identity is 401) and every such path has a deny test.
- Strict types, lint clean, coverage stays above 90%.
- Everything Console reads from a daemon, a gate or a results directory is untrusted input: validate it with the
  owning package's schemas and never render it as HTML.
- Writing style: direct, specific, no em dashes.

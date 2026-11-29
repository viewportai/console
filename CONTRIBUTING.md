# Contributing to Viewport Console

Thanks for helping. This repo holds one npm package and its web UI:

- `packages/console` (`@viewportai/console`): the server, the `viewport-console` CLI, the typed client
  (`@viewportai/console/client`) and test helpers (`@viewportai/console/testing`).
- `packages/web`: the React web UI, private, built into `packages/console/dist/web`.
- `examples/ts` and `examples/python`: keyless end-to-end examples, run by `make examples`.
- `docs/`: the documentation pages; code in them comes from `examples/` by reference, never by copy.

Read [DESIGN.md](DESIGN.md) before a change of behavior: it explains how Console works and why, and code comments
cite its sections (`DESIGN 4.2`). A change of behavior updates the section it touches.

## Setup

Requirements: Node 22.18 or later (`.nvmrc` names the version we use), pnpm through corepack, and
[uv](https://docs.astral.sh/uv/) for the Python example. Console runs on 22.13 or later (the `node:sqlite` floor, which
`engines` and the CLI check enforce, and CI tests), but building from source needs 22.18 or later, which the build
tools (tsup) require. Node 25 and later don't include corepack: run `npm install -g corepack` first, or install pnpm
directly. tsup accepts Node 22.18+, 24.11+ and 26+, not 25; CI tests 22.13, 24 and 26.

Console builds against its sibling packages' checkouts side by side. The README's
[Install](README.md#install) section lists the layout and the build commands; `.github/workflows/ci.yml` runs the
same steps. Then:

```sh
make setup   # pnpm install
make build   # the package (tsup), the web UI (vite), publint and attw
make check   # everything CI runs, in order
```

## What `make check` runs

| Target | What it checks |
|---|---|
| `make lint` | biome, plus the web UI's safety checks (no raw HTML from untrusted input) |
| `make types` | strict TypeScript for the package, the web UI and the examples |
| `make test` | vitest with coverage (lines 90%, branches 85%) for the package and the web UI's state logic |
| `make build` | the package and web UI builds, publint and attw |
| `make examples` | every TS example with node and every Python example with uv (ruff first) |
| `make docs` | the docs and README checker (`scripts/check-docs.mjs`) |
| `make e2e` | Playwright against the built server with in-process daemons |
| `make smoke` | (CI, after `make check`) a real start: `serve` with a temporary home, sign-in, the app's page and assets |

A scheduled workflow (`.github/workflows/cross-repo.yml`) also builds and tests Console against core's and hitl's
main branches, so a sibling moving ahead shows up without blocking Console's own pull requests.

Maintainers also run `make ui-sync LANDING=<website checkout> LANDING_REF=<branch or commit>`, outside `make check`:
it fails when the design tokens and base components vendored in `packages/web/src/ui` drift from the website's.

To run one example by hand after `make build`:

```sh
node examples/ts/answer-daemon-approval/main.ts
uv run --project examples/python python examples/python/gate-in-console/main.py
node scripts/run-examples.mjs relay                       # only the examples whose name contains "relay"
```

## Rules

- Conventional commits (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `build:`, `ci:`, `chore:`), one coherent
  change per commit.
- Every behavior change has a test. Security paths fail closed (an answer that cannot be delivered is never assumed
  approved, a request without proof of identity is 401), and every such path has a deny test.
- Everything Console reads from a daemon, a gate or a results directory is untrusted: validate it with the owning
  package's schemas, redact it before storing or returning it, and never render it as HTML.
- An example is the source of truth for any code in the docs or the README: change the example, then the region
  markers carry it over, and `make docs` fails if the README copy drifts.
- Strict types, lint clean. Writing style: direct, specific, no em dashes.

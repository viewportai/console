# Viewport Console

A local, self-hostable control plane for agents you run yourself. Pair your daemons, watch their sessions live,
and answer every pending approval from one inbox, for daemon tool calls and Viewport HITL gates alike. Each answer
gets a receipt. Browse eval runs and receipt chains too. No account, no hosted service, no telemetry.

Status: **In development**. Nothing is published to npm or a container registry yet: run it from source.
[DESIGN.md](./DESIGN.md) is the design; the docs live in [docs/](./docs/index.mdx).

## Run it from source

Console builds against its sibling packages from source. Node 22.13 or
newer (`.nvmrc` names the version we use), pnpm through corepack. Check out these side by side, the same layout CI
uses:

| Path | Repository | Ref |
|---|---|---|
| `console/` | viewportai/console | main |
| `core/` | viewportai/core | default branch |
| `hitl/` | viewportai/hitl | default branch |
| `_work/m5/daemon/` | viewportai/daemon-ci | `main` (mirror of the daemon's `m5/refactor`) |
| `evals/` | viewportai/evals | `main` (the web UI links `evals/viewer`) |

Build each sibling first (`.github/workflows/ci.yml` has the exact commands: `pnpm run build` in `core/ts` and
`hitl/ts`, `pnpm exec tsup` in the daemon, `pnpm --dir viewer run build` in `evals`). Then:

```bash
cd console
make setup && make build
node packages/console/dist/cli/bin.js
#  Viewport Console  http://127.0.0.1:7071
#  Paired this machine's daemon  build-box  vpd_k3x9 qm2a 7fpd hw4c n8ee tb5r zq  controller
#  Sign in: http://127.0.0.1:7071/login#t=...
```

It pairs the [Viewport Daemon](https://docs.getviewport.com/daemon) running as the same OS user, if there is one.
It also registers `./.viewport/evals/runs` and `./.viewport/receipts.jsonl` when they exist. `--no-pair` and
`--no-sources` turn those off. Then:

```bash
viewport-daemon start claude-code "fix the failing test"
#  Live in Sessions. When the agent asks to run a tool, it lands in the Inbox.
```

Once published this will be `npx @viewportai/console`.

## Embed it, script it

`createConsole()` is what the CLI runs; `connect()` from `@viewportai/console/client` is the typed client. Seven
end-to-end examples in [examples/ts](./examples/ts) show both, with no API keys. `make examples` runs them (to run
one by hand after `make build`: `node examples/ts/<name>/main.ts` on Node 22.18 or newer, or
`node --experimental-strip-types examples/ts/<name>/main.ts` on 22.13 to 22.17):

| Example | Shows |
|---|---|
| `pair-local-daemon` | Pairing this machine's daemon, a session streamed through the live API |
| `pair-through-relay` | Fingerprints in groups of 4, a pairing link redeemed over a relay |
| `answer-daemon-approval` | An agent's tool call approved through `connect()`, the receipt chain verified |
| `answer-hitl-approval` | A HITL gate routed to Console with one environment variable, both chains verified |
| `browse-eval-run` | A failing case's invariants and world diff read from an Evals results directory |
| `browse-durable-run` | A run of two episodes in two processes, read back stitched |
| `verify-receipts` | One tampered byte found at the right entry |

## Security

Console's security boundary is the OS account it runs as. Until the daemon enforces child isolation, agents running
as the same user can read Console's key. Read [docs/concepts/security.mdx](./docs/concepts/security.mdx) before
exposing Console beyond loopback, and [SECURITY.md](./SECURITY.md) to report a vulnerability.

## Develop

```bash
make check   # lint, types, tests with coverage, build (publint, attw), examples, docs
```

## License

Apache-2.0

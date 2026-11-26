# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows semantic versioning.

Nothing has been published yet.

## [Unreleased]

### Added

- `@viewportai/console` package scaffold: pnpm workspace, strict TypeScript, biome, vitest, tsup with one entry per
  subpath (`.`, `./client`, `./testing`, `./testing/vitest`), CLI `viewport-console`.
- `createConsole()`: SQLite home (WAL, migrations, exclusive lock, refused inside the cwd or temp dir), sealed
  secrets, identity in the OS keychain or `identity.json`, `console.yaml` provisioning.
- Daemons: `DaemonTransport` over the daemon's client (Direct, Relay, local socket) and `inProcessDaemon` for
  tests; pairing by link or the local daemon with fingerprint previews and an SSRF guard; `DaemonHub` with a
  presence-based event cache, on-demand subscriptions, lag and hole filling, reconnect with backoff.
- Inbox: daemon and HITL approvals in one item model, digest-bound answers through a durable outbox, receipts for
  every answer and control action on per-tenant chains.
- Sources: Evals results served read-only, HITL receipt files verified on read, JSONL trajectory stores stitched
  across episodes, signed HITL webhooks.
- HTTP API, live WebSocket, `@viewportai/console/client`, the `viewport-console` CLI, `createTestConsole()`,
  vitest matchers and the `describeDaemonTransport` contract suite.


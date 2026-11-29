# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows semantic versioning.

## [0.1.1] - 2026-11-30

Docs and packaging: registry-first install instructions, the Node 22.13 requirement up front and a corrected daemon dependency (`^0.32.0`).

## [0.1.0] - 2026-11-29

The first version of Viewport Console, released on npm as a preview.

### Added

- **Server and home.** `createConsole()` and `viewport-console serve`: a SQLite home (WAL, migrations, an
  OS-released exclusive lock, refused inside the working directory or any temp dir agents can write), secrets
  sealed under `VIEWPORT_CONSOLE_ENCRYPTION_KEY`, the identity and review key in the OS keychain when there is one,
  `console.yaml` provisioning, `viewport-console doctor`.
- **Daemons.** Pairing by link over Direct or Relay and with the daemon on this machine, with fingerprints compared
  in groups of four, an SSRF guard on every dial, and ambiguous outcomes verified rather than assumed. A hub with a
  presence-based event cache, on-demand subscriptions, lag and hole filling, a priority lane for answers and control,
  and reconnect with backoff. Live sessions, input, resize, interrupt and stop, with request ids recorded before
  sending.
- **Inbox.** Daemon and HITL approvals in one item model. Answers carry the digest of what was shown and go out
  through a durable outbox. Large actions are fetched in full and checked against their digest. Every answer and
  control action gets a receipt on a per-tenant hash chain.
- **HITL.** The console channel: signed deliveries in, Ed25519-signed reviews out, status pulled both ways, read-only
  HITL stores, signed webhooks for gates on the webhook protocol.
- **Sources.** Evals results directories served read-only, receipt files and HITL stores verified on every read,
  JSONL trajectory stores stitched across episodes.
- **Access.** Local sign-in links, bearer sessions, named tokens with scopes that never exceed their creator's,
  roles and tenant scopes, and proxy sign-in through Tailscale, Cloudflare Access or a header with a shared secret
  (tested against local fakes, not live proxies).
  Every daemon payload passes a redactor before Console stores or returns it.
- **Interfaces.** The HTTP API, a live WebSocket with backpressure, `@viewportai/console/client`, the
  `viewport-console` CLI, `createTestConsole()`, vitest matchers and the `describeDaemonTransport` contract suite.
- **Web UI.** Inbox, sessions (conversation, terminal, timeline, events), runs, evals with the embedded Evals viewer,
  receipts, daemons, pairing and settings, under a strict CSP with Trusted Types.
- **Examples and docs.** Seven keyless TypeScript examples and one Python example (a HITL gate answered in Console),
  all run by `make examples`; fourteen documentation pages under `docs/`.


### Known limits in 0.1.0

- **Preview.** The API, the HTTP routes and the home layout may change in 0.1.x.
- **No container image yet.** `ghcr.io/viewportai/console` is planned. Run Console from source, on the host or in
  a container you build ([self-host guide](docs/guides/self-host-docker.mdx)).
- **No Postgres trajectory store.** Point Console at a JSONL trajectory store directory instead.
- **Identity rotation is manual.** Rotating Console's key means pairing every daemon again; `viewport-console
  identity rotate` explains this rather than doing it.
- **Passkeys are planned.** Sign in with a local link, or through a proxy mode, for now.
- **Running the TypeScript examples by hand on Node 22.13 to 22.17** needs `node --experimental-strip-types`;
  Node 22.18 or later runs them as is, and `make examples` adds the flag itself.
- **Interrupt depends on the program in the terminal.** Interrupt sends Ctrl-C through the session's PTY, so what
  stops depends on the shell and program running there (macOS's bundled bash 3.2 behaves differently from newer
  shells). Use stop to end a session for certain.
- **Some tests make throwaway homes in your home directory.** Console refuses a home under the temp directory, so
  tests that exercise real homes create `~/.vpc-*` and `~/.vpd-*` directories and delete them when
  they finish. An interrupted run can leave one behind; it holds only test keys and is safe to delete. Some tests
  also leave empty `vpc-session-*` folders in the OS temp folder.
- Security-relevant limits are listed in [SECURITY.md](SECURITY.md#known-limits-in-010).
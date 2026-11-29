# Viewport Console: design

Console is a self-hosted control plane for the agents you run: one inbox for every approval they ask for, live
sessions, stored runs and eval results, and receipts you can verify. This document explains how it works and why.
Section numbers are stable: code comments cite them (`DESIGN 4.2`). The docs in [docs/](docs/index.mdx) are the
user-facing reference; this is the design behind them.

## 1. What and why

### 1.1 What

One Node process with a web UI and a home directory. It pairs Viewport Daemons and watches their sessions, receives
approval requests from daemons and from Viewport HITL gates, lets a person (or a scoped token) answer them, records
every answer in a hash-chained receipt log, and serves eval results and stored agent runs. No account, no hosted
service, no telemetry.

### 1.2 Why

Agents that act need a person in front of their riskiest steps, and that person should not have to watch five
terminals. An agent on a laptop, a coding agent on a build box and a refund bot behind a HITL gate all ask the same
question ("may I?"); Console gives them one answer path with the same guarantees: the answer binds to exactly what
was shown, it is delivered at least once and applied at most once, and it leaves a receipt.

### 1.3 Embedding

`createConsole(options)` is what the CLI runs. It returns an app with `fetch` (mount it in any Fetch host),
`listen`, and typed services (`daemons`, `sources`, `tokens`, `inbox`). The library and CLI share every code path.

### 1.4 Scripting and scopes

`connect({ url, token })` from `@viewportai/console/client` is the typed client the web UI, the CLI and the
examples use. Tokens are named (`vct_<name>_<secret>`), carry scopes (`read`, `control`, `approve`, `admin`) and
optional tenants, and are shown once. A token can answer approvals only when it holds `approve`, and nobody can
grant a scope or a role they do not hold themselves.

## 2. Concepts

| Concept | Meaning |
|---|---|
| Console identity | The server's X25519 key pair. To every daemon, one Console install is one paired peer (`vpp_...`) |
| Paired daemon | A daemon Console holds a pairing with: id, public key, role, reachable targets (direct and/or relay) |
| Source | Something Console reads besides daemons: `hitl` (a gate's channel), `hitl_store` (a HITL store, read-only), `evals` (a results directory), `receipts` (a receipt file or store), `trajectories` (stored runs) |
| Inbox item | One pending approval from any source, in one model (6.2) |
| Answer | `approve` or `deny` on an item, delivered to its source and recorded as receipts |
| Tenant | The customer or workspace a record belongs to (`string \| null`) (3.6) |
| User, role | A person signed in, as `viewer`, `controller` or `admin` |

Humans approve or deny; policies allow or deny. Console says `approve` and maps it to the daemon wire's
`decision: "allow"` at the edge.

## 3. Architecture

### 3.1 Shape: the channel terminates in the server

```
 browser (React SPA) ── HTTP + one WebSocket (/api/v1/live) ──► Console server (Node >= 22.13, SQLite home)
                                                                  │
      ┌───────────────────────────────┬────────────────────────────┼──────────────────────────┐
      ▼                               ▼                            ▼                          ▼
 daemon channels (Noise, L3)     HITL gates                  evals results dirs         receipt chains
 Direct / Relay / local socket   signed webhooks in/out      served read-only           verified on read
```

The encrypted daemon channel ends in the Console server, not in the browser. That means one pairing per daemon per
install (not per browser), one durable inbox across daemons and HITL gates, history that survives a daemon going
offline, and no browser crypto requirements. The cost is that the server holds a controller key, so protecting the
server's OS account is the security boundary (11).

### 3.2 Components

One process; each long-lived component sits behind an interface so tests swap it:

- `DaemonHub`: one connection per paired daemon over a `DaemonTransport`. Owns reconnect, subscriptions, the event
  cache, request lanes and the `session.updated` feed (5). Two transports implement the same contract suite: the
  daemon's own client (Direct, Relay, local socket) and an in-process daemon for tests and examples.
- `Inbox`: merges approvals from daemons and HITL sources and answers them through a durable outbox (6).
- `SourceRegistry`: one registry for every source kind (6.1, 7, 8.2, 5.5).
- `Auth`: sign-in, sessions, tokens, roles, tenant scopes (3.5, 3.6).
- `LiveConnection`: one per browser WebSocket, with per-socket backpressure (5.2).
- `createApp()`: the Hono routes, Fetch-native (12).

### 3.3 Storage, secrets and config

One SQLite file through `node:sqlite` in WAL mode, a busy timeout set before anything else, and one writer: the home
is locked by a SQLite exclusive transaction that the OS releases if the process dies, so a crash never blocks the
next start. The home defaults to `~/.viewport/console` (mode 0700; `--home`, `VIEWPORT_CONSOLE_HOME`). Console
refuses a home inside the working directory or the OS temp directory, because agents can write to both.

Tables: daemons, sessions (the latest `SessionInfo`, applied only when its `last_seq` is not lower), events (the
cache, 5.1), inbox and outbox, sources, receipts, users, tokens, sessions for sign-in, seen webhook ids. Per-daemon
quotas (10,000 sessions, 200 pending items, 500 MB of events, a write rate) keep one bad daemon from hurting the
rest; over a quota Console stops caching for that daemon and says so.

Everything a daemon sends passes a redactor before Console stores or returns it: the built-in one masks obvious
secrets (API keys, bearer tokens, private keys), and a `redact` hook can replace or extend it. `cache.output: false`
keeps no terminal output at all; it is then read live from the daemon.

Secrets at rest (relay tokens, HITL secrets, store connection strings, the review key) are sealed with AES-256-GCM
under `VIEWPORT_CONSOLE_ENCRYPTION_KEY` when set; plaintext from before a key was set is re-sealed on the next start.
The identity and review keys go to the OS keychain for the default home when one is available; any other home keeps
them in files inside it, so a throwaway home leaves nothing behind. `viewport-console doctor` lists every
protection that is active and every secret still in plaintext.

Config precedence: flags, then `VIEWPORT_CONSOLE_*`, then `home/console.yaml`, then defaults (`127.0.0.1:7071`,
local auth). `console.yaml` also provisions users and sources for containers; users removed from it are removed.

### 3.4 Deployment modes

| Mode | Binds | Auth | For |
|---|---|---|---|
| Local (default) | Loopback only | Single-use sign-in link, one admin | A developer's machine |
| Proxy | Any | Identity proven by a proxy (3.5) | Teams, phones, a home server |

Console refuses a non-loopback bind in local mode. Passkeys are planned (17).

### 3.5 Auth

Local mode uses no cookies, because cookies are not scoped by port and a dev server an agent starts on another port
would receive them. The CLI mints a 256-bit, single-use, 10-minute sign-in token and opens `/login#t=<token>` (a
fragment: never logged, never in a Referer). The page exchanges it for a bearer session in `localStorage`. Sessions
end after 7 days idle or 30 days after sign-in, and an admin can revoke them. The live WebSocket takes a single-use
ticket. Every request checks `Origin`, `Host` (DNS rebinding) and `Sec-Fetch-Site`. Failed sign-ins are limited per
peer, but a valid link always works.

Proxy mode requires proof, never a bare header: Tailscale (`whois` of the connection's `ip:port`; never for a
connection from this machine itself; Serve's `Tailscale-User-Login` only on loopback and only with the opt-in
`trust_serve_headers`), Cloudflare Access (an
RS256 JWT with `aud`, `exp` and `email`), or a shared-secret header from trusted proxy addresses. No proof is 401.

Roles: `viewer` reads, `controller` also answers and controls sessions, `admin` also pairs, manages sources, users
and tokens. On a daemon, the effective permission is the lower of the Console role and Console's peer role there,
so a daemon that paired Console as a viewer cannot be controlled through it. Live sockets re-check their principal
every 30 seconds and on every credential change.

### 3.6 Tenancy

Every record has a `tenant`: daemon sessions from `session.start`, HITL approvals from the action, runs from the
trajectory, eval runs from `run.json`, receipts from their chain. Users and tokens may be tenant-scoped; a scoped
principal sees and acts on only its tenants, never `null`-tenant records, and cannot administer Console. Scoping is
enforced in the server, in SQL where lists are paged, so a page is never short of visible items. Console stays
single-install: tenant scoping shows each team its slice; it is not for mutually hostile organizations.

### 3.7 At-least-once behaviour

| Operation | Key | A repeat |
|---|---|---|
| Answer an approval | Outbox message id per (item, principal, digest) | Returns the first result; the source dedupes by message id |
| Start a session | `idempotency_key` per submit | The same session |
| Input, resize, interrupt, stop | Request id, recorded as pending before sending | Returns the first result. A daemon error frees the id. After a lost channel the outcome is unknown, so a retry is refused (`console.conflict`) until the caller checks the session's events |
| Pair a daemon | The single-use offer | An ambiguous outcome is checked with a session-mode connect (4.2) |
| HITL delivery | Inbound message id | 200, no change |
| Append a receipt | `op_id` on every Console entry | Skipped when already in the chain |
| Cache an event | `(daemon_id, session_id, seq)` | Insert if absent (5.1) |

Nothing that must survive a restart lives only in memory: the outbox, cache cursors and pending pairings resume.

### 3.8 Shared state across tenants

No cache or index is shared across tenants unless keyed by content digest; each tenant's receipt chain verifies on
its own; one noisy source or daemon cannot starve the others (quotas, per-source limits, request lanes).

## 4. Pairing

Console is a viewer under the daemon's wire contract; it implements none of the crypto itself.

### 4.1 Identity

On first start Console creates its X25519 key pair, in the keychain or in `identity.json` (0600, never replaced,
refused when others can read it). Its `peer_id` is shown on every pairing screen. Rotating it means pairing every
daemon again; in v0.1 that is manual (17).

### 4.2 Pairing by link

`viewport-daemon pair` prints a link whose fragment carries the daemon's key, a single-use offer and its targets.
The link grants the role it was made with: `--role controller` for a Console that controls, viewer (watch only)
without it.
The browser strips the fragment from history at once and shows a confirmation (4.4); the admin's Pair posts the link
to the server, which runs the daemon client's `pair()`:

- **Targets.** Direct first, then the relay. The direct budget (3 s) covers reaching the daemon; the handshake has
  its own (10 s); the first message, which the daemon may hold for its operator under `--confirm`, has none, so a
  slow person never fails a pairing. A silent target is reported as unreachable.
- **SSRF guard.** Every dial, stored or probed, goes only to `ws:`/`wss:` URLs and never to link-local, cloud
  metadata (including NAT64, 6to4 and IPv4-compatible forms) or unspecified addresses. Loopback and private ranges
  stay allowed, because LAN pairing is the point. The dialer resolves the name again after the check, so DNS
  rebinding between the two is a documented residual risk; pairing stays admin-only and fingerprint-confirmed.
- **Ambiguous outcomes.** If the channel drops after the first message, the offer may be burned with Console stored.
  Console then tries a session-mode connect with the link's targets; success means the pairing worked. A re-pair of
  an already paired daemon never replaces or deletes the working record unless that check proves the new one.
- The link's name is an untrusted label, validated and always shown next to the fingerprint. The offer secret is
  never logged or stored.

### 4.3 Pasting a link

`viewport-console pair "<link>"` and the Daemons page's paste field use the same endpoint.

### 4.4 Confirmation

Before the handshake the screen shows the daemon's fingerprint, Console's own, the targets and the label, all
derived locally. Fingerprints are shown in full in groups of four with a checkbox per group when the daemon uses
`--confirm`: a prefix match proves nothing, because whoever substituted a link can grind a key that matches the
first characters. There is no short code. While the daemon's operator decides, Console shows that it is waiting.

### 4.5 The daemon on this machine

Unless `--no-pair`, Console reads the local daemon's owner token (0600, same owner, else refused), asks it over the
local socket for a single-use controller offer, checks that the offer's key matches the daemon's `hello`, redeems
it over Direct, and forgets the token. Console then holds an ordinary controller pairing, never the owner token, and
prints what it paired and how to undo it.

### 4.6 Staying connected

Last working target first, then the other, with jittered backoff from 1 s to 60 s. Relay connections wait for the
daemon's hub to be online. `reject` frames and close reasons are unauthenticated, so they are advisory: Console uses
them only for wording, marks them unverified, and never deletes a pairing because of one. A request that gets no
answer in 30 seconds closes the channel, which reconnects with a fresh handshake. Clock skew is measured with `ping`
and corrects approval countdowns.

### 4.7 Unpairing

Remove sends `peer.leave` when the daemon is reachable, then deletes the record and its relay token. For an offline
daemon the UI shows the exact `viewport-daemon peers revoke` command. A link someone else redeemed first fails with
advice to audit the daemon's peers.

## 5. Streaming

### 5.1 The presence-based cache

After `hello`, Console pages `sessions.list` and keeps sessions and pending approvals current from
`session.updated` pushes, without subscribing to any stream. Event streams are subscribed on demand: when a browser
views a session, Console subscribes once, however many browsers watch, and unsubscribes 60 seconds after the last
viewer leaves.

The cache is keyed by seq, not by a high-water mark. Per session Console keeps `contiguous_through` and a list of
holes; an event is inserted when its seq is absent. That gives the wire's exactly-once rule without discarding gap
fills. `session.lagged` turns a range into a hole that Console fetches and fills; a compacted range is recorded as
permanent and shown as such; after a reconnect every subscription resumes from `contiguous_through` and holes are
refetched. Reads the cache does not hold go through to the daemon and through the same redactor.

### 5.2 Browser side

One WebSocket per tab, topic-based (`session`, `inbox`, `daemons`) and resumable, carrying the daemon's event objects
validated with its schemas. The browser keeps the same presence-based cache, so ordering and dedupe match the
server. Backpressure per socket: above 4 MiB queued Console stops sending output and later sends `session.lagged`
for the browser to refetch over HTTP; above 16 MiB it closes and the client resumes.

### 5.3 Rendering a session

Conversation (messages, tool calls, approvals inline), Terminal (a real emulator; input only for controllers, and
the emulator's own query replies are never forwarded), Timeline (the session as a trajectory, in the same component
as eval runs) and Events (raw). Truncated events are labeled with their size and digest, never shown as complete.

### 5.4 Controlling a session

Start (with an idempotency key per submit), input, resize, interrupt and stop. Answers and control use a priority
lane per daemon, so a burst of reads never delays an approval. Every control action appends a receipt (8.1). A
session interrupted by a daemon restart has an unknown outcome and is never re-run by itself; for runners that can
resume, Continue starts a new session with a key derived from the old one.

### 5.5 Stored runs

Agents that do not run under a daemon reach Console through a trajectory store, read-only. Console reads core's
JSONL trajectory store: segments are stitched by trajectory id, ordered by time and deduplicated by event id, so a
replayed step appears once; episodes show as bands and suspend/resume pairs as collapsed gaps, with active and
elapsed time apart. A Postgres reader is planned (17).

## 6. The inbox

### 6.1 Sources

**Daemons.** Items come from `SessionInfo.pending_approvals`, which is a summary: it lists the eight oldest, so when
more are open Console rebuilds the rest from the session's events, and args over the inline limit are fetched with
`approval.get`, joined and checked against the daemon's `action_digest` before the item can be answered. Answers go
out as `approval.respond` with the digest of what was shown, so the daemon itself refuses an answer about a
different action.

**HITL gates.** The console channel (`hitl.console(...)` in Python, `consoleChannel()` in TypeScript) needs one
setting, `VIEWPORT_HITL_CONSOLE_URL`. Deliveries are HMAC-signed with a delivery secret; Console's reviews are
Ed25519-signed with a key that never leaves Console, so anything that reads the app's environment can deliver
requests but cannot forge answers. Every message has a checked type, reviews are attributed `console:<user>`, and
status is pulled both ways so a lost callback never leaves an item wrong. Gates on HITL's plain webhook channel work
too, with one shared secret for both directions, which the docs call out. Signed approve/deny links are bearer
credentials and are dropped on ingest. A `hitl_store` source reads a HITL store read-only, with its approvals and
per-tenant receipt chains; answering stays with the gate's channel.

### 6.2 One item model

Every item has a source, an approval id, the action (tool name, args, call id), the `digest` the answer binds to,
`redacted` (args went through a redactor, so editing is not offered), a reason marked as policy text or agent text,
the tenant, session context, expiry, `can_edit`, the allowed answers, a status (`pending`, `approved`, `denied`,
`expired`, `cancelled`) and a separate delivery state. A failed send never looks like a decision.

### 6.3 Answering: digest binding and the outbox

The server re-reads the item, checks that the submitted digest equals the current one (a stale tab cannot answer a
changed action), appends an `approval_response` receipt and writes the exact bytes and one message id to the outbox
before the first send. The outbox retries with the same bytes and id and resumes after a restart. Outcomes: decided
(with an `approval_decided` receipt), accepted but waiting for a quorum, conflict (someone else decided first; the
winner is shown), rejected with the source's code, or undelivered before expiry. Undelivered is recorded, and the
source's own timeout denies: nothing is ever assumed approved.

### 6.4 The screen

Grouped by source and sorted by expiry, so one noisy daemon cannot push everything else away. Full args always, with
control, bidi and zero-width characters made visible. Policy reasons look different from agent text, and agent text
never renders as links. The session's recent steps sit beside the action. Keyboard: `j`/`k`, `a`, `d`, `e`, Enter.
It works at phone width.

## 7. The evals viewer split

### 7.1 Data contract

Viewport Evals owns its results directory format: per run a `run.json`, per case a verdict, per attempt a
trajectory, world diff and invariant results, all versioned JSON with schemas in the evals repo.

### 7.2 The directory is the API

There is no read API: writers maintain index files and the viewer fetches static files relative to a base URL, with
HTTP `Range` to follow a live trajectory. Console serves a registered directory read-only at
`/api/v1/sources/:id/files/<path>` behind its auth: allowlisted names only (`*.json`, `*.jsonl`), JSON content types
with `nosniff`, never HTML, no dotfiles, every path resolved with `realpath` and refused outside the directory.

### 7.3 One viewer, two hosts

`@viewportai/evals-viewer` lives in the evals repo and renders the same screens standalone (`viewport-evals ui`) and
inside Console. Its timeline component takes a trajectory value, so Console reuses it for daemon sessions and stored
runs.

### 7.4 In Console

An admin registers a directory (`viewport-console sources add evals <dir>`); Console mounts the viewer at
`/evals/<source>` over the files route. Console adds nothing evals-specific beyond registration.

## 8. Receipts

### 8.1 Console's own chain

Every answer and every control action through Console appends `hitl/receipt/v1` entries, sealed and verified with
`@viewportai/hitl`'s `ReceiptLog` over a SQLite store with compare-and-set on each chain's head, one chain per tenant.
Kinds: `approval_response` (who answered what, with the args digest), `approval_decided` (who actually won),
`operator_action` (session control, pairing, sources, roles, tokens, undelivered answers). Raw args never enter
receipts, only their digests. Session input is recorded as a byte count only, never a digest: a digest of a few
keystrokes is easy to reverse, so a password typed into a terminal would leak.

What a chain proves: it detects edited and reordered entries. It cannot detect a full rewrite by someone who
controls Console's database, because the head lives there too; `viewport-console receipts anchor` prints the head
for storage elsewhere, and the UI says "verified against anchor" only when an anchor was checked.

### 8.2 Browsing and verification

Console's chains and registered ones (HITL JSONL files and stores, opened read-only through HITL's store APIs) are
listed one chain per tenant, verified on every read ("Verified 1,204 entries" or "Broken at seq 731"), paged across
chains with a stable cursor, and shown with the exact command to verify independently.

## 9. The web UI

### 9.1 Navigation

Inbox, Sessions, Runs, Evals, Receipts, Daemons, Settings, with a tenant switcher. Left rail on desktop, bottom bar
on phones.

### 9.2 Screens

Each screen answers one question: what needs me (Inbox), what is running (Sessions), what happened (Runs, Evals),
can I trust the history (Receipts), what is connected (Daemons).

### 9.3 Visual language

The same visual language as getviewport.com: warm paper background, ink as the primary color, Inter for UI and
JetBrains Mono for ids, args and digests, light and dark themes, dense tables, every screen usable at 390 px.

## 10. Stack

| Layer | Choice |
|---|---|
| Runtime | Node 22.13 or later, TypeScript strict |
| Server | Hono on `@hono/node-server`, `ws` for WebSockets |
| Storage and validation | `node:sqlite`; zod plus the daemon's protocol schemas |
| Siblings | `@viewportai/daemon/client` for channels; `@viewportai/hitl` for receipts, stores and webhook signatures; `@viewportai/evals-viewer` |
| Web UI | React 19, Vite, TanStack Router, Query and Virtual, Tailwind, xterm.js |
| Tests, lint | vitest, Playwright, biome |

The web UI is a static SPA served by Console itself, so agent output is never rendered on the server. Its design
tokens and a few base components (`packages/web/src/ui`) are vendored from the Viewport website, so Console looks
like the rest of Viewport. Maintainers check them against the site's repository with `make ui-sync`.

## 11. Security model

**The trust boundary is the OS user.** Anything running as the OS account Console runs as can read its home and act
as Console. Console cannot fix that from inside the account; it says so, shrinks what is on disk, and makes the safe
deployment easy.

| # | Threat | Mitigation |
|---|---|---|
| 1 | A same-user agent takes over Console (reads its key or tokens) | Stated in docs and by `doctor`; keys in the keychain or sealed; the CLI token can mint sign-in links, so it is treated as approve-equivalent, and outside the default home (the only one every daemon on the machine hides) the token and its links can only read over the network; the 0.32.0 daemon sandboxes its agents away from Console's home (`child_isolation: "home"`) and fails closed where no sandbox works (runners unavailable); a daemon reporting `"none"` is flagged by `doctor`, the Daemons screen and local pairing, and its agents belong under another OS user, in a container, or on another machine |
| 2 | Script injection through agent output | React text rendering only, no HTML sinks (lint and a source check), strict CSP with Trusted Types, results served as JSON with `nosniff` |
| 3 | Approvals crafted to look benign | Full args reachable, invisible characters made visible, large actions fetched in full and digest-checked |
| 4 | Stale or mismatched answers | Digest checked on submit and by the source; one outbox message id per answer |
| 5 | Cookie leakage to other loopback ports, CSRF | No cookies in local mode, `Origin` and `Sec-Fetch-Site` checks, JSON bodies only, WebSocket tickets |
| 6 | DNS rebinding | `Host` must be the configured host |
| 7 | Clickjacking | `frame-ancestors 'none'`, `X-Frame-Options: DENY` |
| 8 | Spoofed identity behind a proxy | Proof required (3.5); 401 without it |
| 9 | Forged or replayed HITL messages | Signatures over the raw body, a 5 minute window, message id dedupe, rate limits, a 1,000,000 byte cap, Ed25519 reviews on the console channel |
| 10 | Leaked HITL approve links | Dropped on ingest |
| 11 | A malicious relay | Cannot read or forge messages; its rejects are advisory and never delete pairings |
| 12 | A malicious paired daemon | Its data is untrusted and redacted, quotas per daemon, inbox grouped by source, its approvals affect only itself |
| 13 | A stolen pair link | Fragment only, stripped at once, never logged; offers are single use and expire |
| 14 | A phishing pair link | Admin-only pairing behind a full-fingerprint confirmation |
| 15 | SSRF through link targets | The guard in 4.2 on every dial |
| 16 | Privilege confusion | Effective permission is the lower of role and peer role; scopes and roles never exceed their grantor's |
| 17 | Tampering with history | Chains verified on read; external anchors (8.1) |
| 18 | Secrets in logs, receipts and cache | Silent logs, digests in receipts, every daemon payload redacted before it is stored or returned (events, session summaries, approval args and reasons), secrets sealed at rest |
| 19 | Path traversal through sources | Admin-only registration, `realpath` confinement, allowlisted names, no dotfiles |
| 20 | Resource exhaustion | Bounded queues, quotas, request lanes, per-principal read limits, body limits, rate limits |

Fail closed: when Console cannot deliver an answer, nothing is assumed approved; the source's timeout denies.

## 12. HTTP API

JSON with snake_case keys under `/api/v1`, errors `{ code, message, details? }` with codes `console.<reason>`, each
mapped to one HTTP status. Every list takes `tenant`; scoped principals get only their tenants. The full list is in
[docs/reference/http-api.mdx](docs/reference/http-api.mdx); the typed client in `@viewportai/console/client` covers
all of it.

## 13. Repo layout

```
packages/console/   @viewportai/console: server, CLI (viewport-console), client, testing helpers
  src/{server,auth,config,daemons,pairing,cache,inbox,sources,receipts,trajectories,store,cli,client,testing,util}/
packages/web/       the React web UI, built into packages/console/dist/web
examples/ts/        keyless TypeScript examples          examples/python/   keyless Python examples (uv)
docs/               documentation pages; code comes from examples/ by reference
```

## 14. Examples and docs

Every example runs in `make examples` with no API keys and asserts its own outcome. Docs and the README never copy
code: docs pull regions from examples with `<include>`, and the README's code blocks are checked against the regions
they name, so nothing shown can drift from what runs.

## 15. Sibling packages

Console depends on `@viewportai/daemon` (client, protocol, testing), `@viewportai/hitl`, `@viewportai/core` and
`@viewportai/evals-viewer`, and imports only their public exports. They resolve from sibling
checkouts pinned to exact commits (see the README).

## 16. Testing

Unit tests for every module; a contract suite run against every daemon transport; tenancy as one table-driven test
over every read route and live topic; adversarial tests (forged and replayed webhooks, forged reviews, `Origin` and
`Host` mismatches, proxy headers without proof, injected relay rejects, double answers, lagged streams, slow
consumers, SSRF targets, symlinks and dotfiles in sources, terminal query replies); and Playwright end to end
against the built server with XSS payloads in every rendered field. `@viewportai/console/testing` gives users the
same tools: `createTestConsole()` (in-memory SQLite, a fake clock, in-process daemons and gates) and vitest matchers.

## 17. Planned and out of scope

Planned: a container image, a Postgres trajectory reader, `viewport-console identity rotate`, passkey users, and
fetching the full value of a truncated event. Out of scope for v0.1: uploading eval results over HTTP, federation
between Consoles, mobile apps, starting eval runs, editing HITL policies, sending environment variables from the UI,
hosting anything.

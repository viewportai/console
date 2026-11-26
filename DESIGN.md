# Viewport Console: design

Status: **Design** (milestone M5b), revised after one api-designer pass and one adversarial review (review log at
the end). Nothing is built. Build starts only after the daemon wire contract (`viewport.daemon/v1`) passes its
adversarial review.

Binding inputs: `../CLAUDE.md`, `../FOUNDATIONS.md` v2.2, `../ROADMAP.md` M5b, the daemon wire contract
(`viewportai/daemon` branch `m5/refactor` closed at `47c6695` (Console's requests W1 to W12 adopted at `557c845`, security review closed at `47c6695`); `docs/reference/wire-protocol.mdx`, read-only here), `../hitl/DESIGN.md`
(Gate, channels, receipts), `../evals/DESIGN.md` sections 20.7 and 20.10 (the results viewer agreement), and the
landing's visual language (`../landing`, branch `revamp/2026-11`).

---

## 0. What it is, in one sentence

A local, self-hostable control plane for agents you run yourself: pair your daemons, watch their sessions live,
answer every pending approval (daemon tool calls and Viewport HITL gates) from one inbox with a receipt for each
answer, and browse eval runs and receipt chains. No account, no hosted service, no telemetry.

The daemon stays lean (supervise, stream, control). Console is the viewer and the place humans act.

## 1. README quickstart (written first)

### 1.1 Run it

```bash
npx @viewportai/console
#  Viewport Console  http://127.0.0.1:7071  (opened in your browser)
#  Paired this machine's daemon  mehr-mbp  vpd_k3x9 qm2a 7fpd hw4c n8ee tb5r zq  controller
#  Showing ./.viewport/evals/runs and ./.viewport/receipts.jsonl

viewport-daemon start claude-code "fix the failing test"
#  Live in Sessions. When the agent asks to run a tool, it lands in the Inbox: a approves, d denies.
```

What that one command did, each step skippable:
- Started the server on loopback and opened the browser with a one-time sign-in link (`--no-open`).
- Paired the daemon running as the same OS user, if there is one (`--no-pair`, section 4.5).
- Registered the default Evals results dir and HITL receipts file of the current directory, if they exist
  (`--no-sources`).

Another machine, through a relay:

```bash
# on the other machine
viewport-daemon pair --relay wss://relay.example.com
#  prints a link and a QR code; open it in the browser where Console is signed in
```

Route a Viewport HITL gate's approvals to the Inbox (one env var, section 6.1):

```bash
viewport-console sources add hitl --name refunds --reply-url http://127.0.0.1:3000/hitl
#  VIEWPORT_HITL_CONSOLE_URL=http://hsrc_01JDQ...:whsec_...@127.0.0.1:7071   (shown once)
```

```ts
import { Gate } from "@viewportai/hitl";
import { consoleChannel } from "@viewportai/hitl/console";      // HITL request H4

const gate = new Gate({ channels: [consoleChannel()] });          // reads VIEWPORT_HITL_CONSOLE_URL
```

Exact HITL shapes follow `hitl/README.md` at build time. Docs include every snippet from `examples/` (section 14).

### 1.2 Self-host

```bash
docker run -p 127.0.0.1:7071:7071 -v console-data:/data \
  -e VIEWPORT_CONSOLE_AUTH=tailscale ghcr.io/viewportai/console
```

Remote access goes through an identity-aware proxy that proves who the user is (Tailscale Serve, Cloudflare
Access, or a proxy with a shared secret), section 3.5. Sources and users can be provisioned declaratively in
`console.yaml` (section 3.3).

### 1.3 Embed it (library)

```ts
import { createConsole } from "@viewportai/console";

const app = await createConsole();                                     // ~/.viewport/console by default
await app.sources.add({ kind: "evals", dir: ".viewport/evals/runs" });
await app.listen();                                                    // 127.0.0.1:7071; or mount app.fetch
```

`createConsole` is what the CLI runs, what tests and examples use, and what Harrison can mount.

### 1.4 Script it

```ts
import { connect } from "@viewportai/console/client";

const vc = await connect();          // VIEWPORT_CONSOLE_URL + VIEWPORT_CONSOLE_TOKEN (a named, scoped token)
for await (const item of vc.inbox.watch())
  console.log(item.source.name, item.action.tool_name, item.expires_at);
```

Scripts read and control sessions with named tokens. A token may answer approvals only when an admin created it
with the `approve` scope, and its answers are recorded as `console:token:<name>`, never as a person. For approvals
decided by code, use HITL code approvers (`auto(fn)`), not Console.

## 2. Concepts

| Concept | Meaning |
|---|---|
| **Console** | One server process plus its web UI and its home directory (SQLite database, identity). One install, any number of users |
| **Console identity** | The Console server's X25519 static key pair. To every daemon, a Console install is one paired peer (`vpp_...`) |
| **Paired daemon** | A daemon this Console holds a peer pairing with: `daemon_id`, public key, role, reachable targets (relay and/or direct) |
| **Connection** | The live Noise channel from Console to one paired daemon over Direct or Relay, carrying L3. States `connecting`, `online`, `offline`, `refused` |
| **Source** | Something Console reads besides daemons, one model for all: `kind: hitl` (a gate's approvals through its channel), `hitl_store` (a HITL approval and receipt store, read-only), `trajectories` (a trajectory store, read-only), `evals` (a results dir), `receipts` (a receipt chain) |
| **Tenant** | The customer or workspace a record belongs to (`tenant: string \| null`), carried by sessions, approvals, runs, eval runs and receipts (3.6) |
| **Run** | One logical agent run read from a trajectory store. A durable run spans processes and episodes; Console stitches its segments into one view (5.5) |
| **Inbox item** | One pending approval request from any source |
| **Answer** | A user's `approve` or `deny` on an inbox item, sent to the source and recorded as receipts |
| **Console receipts** | Console's own hash-chained audit log (`hitl/receipt/v1` entries) of every answer and control action taken through it |
| **User** | A person signed in to Console, with a role: `viewer`, `controller`, `admin` |
| **Token** | A named, scoped credential for scripts and the CLI |

Vocabulary from FOUNDATIONS 2 and wire 3 is used unchanged: Session, SessionEvent, Approval, Receipt, Trajectory,
Run, Verdict. Humans **approve** or **deny**; policies **allow** or **deny**. Console says `approve` everywhere and
maps it to the wire's `decision: "allow"` inside the daemon adapter.

## 3. Architecture

### 3.1 Shape

```
 browser (React SPA)  ── HTTP(S) + one WebSocket (/api/v1/live) ──►  Console server (Node >= 22.13)
                                                                        │  SQLite: ~/.viewport/console/console.db
                                                                        │  identity (keychain, or identity.json 0600)
            ┌───────────────────────────────────────────────────────────┼────────────────────────────────┐
            ▼                                    ▼                       ▼                                ▼
   Daemon connections (L2 Noise + L3)  HITL sources               Evals sources                   Receipt sources
   Direct ws://host:7070/v1/connect    inbound  POST /hooks/hitl/…  results dirs served as         JSONL files or HITL
   Relay  wss://relay/v1/viewer?hub=   outbound POST reply_url      static files, read-only,       stores, read-only,
   (one channel per daemon)            (signed, section 6.1)        allowlisted (7.2)              verified on read
```

**Decision: the Noise channel terminates in the Console server, not in the browser.**

| | Server-terminated (chosen) | Browser-terminated |
|---|---|---|
| Pairing | Once per daemon per Console install | Once per browser per device |
| Inbox across daemons and HITL | One aggregated, durable inbox | Only while a tab is open, no HITL |
| History after a daemon goes offline | Cached in Console | Gone |
| Browser requirements | Any modern browser | X25519 in WebCrypto (Chrome 133+, Safari 17+, Firefox 130+) |
| Direct path from an HTTPS page | No mixed-content limits (the server dials) | Only loopback or `wss://` |
| Trust | Console server holds a controller key; protect it (section 11) | Keys stay on the device |

The browser-terminated mode remains possible for others to build on `@viewportai/daemon/client` (a phone viewer
paired straight to a daemon). It is not Console.

### 3.2 Processes and modules

One Node process. Long-lived components, each behind an interface so tests swap them:

- `DaemonHub`: one `DaemonConnection` per paired daemon. Owns reconnect, target selection, subscriptions, the event
  cache and the `session.updated` firehose (section 5).
- `Inbox`: merges pending approvals from `DaemonHub` and HITL sources into one store, answers them through a
  durable outbox (section 6).
- `Sources`: one registry for `hitl`, `evals` and `receipts` sources.
- `Auth`: sign-in, tokens, roles (section 3.5).
- `LiveGateway`: the browser WebSocket, fan-out with per-socket backpressure.
- `Api`: Hono routes, Fetch-native, so `app.fetch` mounts anywhere.

### 3.3 Storage and config

**Home location is a security property.** When the daemon enforces child isolation (`hello.child_isolation:
"home"`; not implemented yet, owner decision: ships in v1 on macOS and Linux), its sandbox denies children reads of viewer key stores,
including Console's home, `~/.viewport/viewer` and browser profile roots, and lets children write only to their
`cwd`, temp and their runner's state dir (wire 7). Console's home therefore defaults to `~/.viewport/console`, the
path on that deny list. A `--home` elsewhere is allowed (containers use `/data`), but `doctor` and the first-run
notice warn on a host that also runs a daemon, and Console refuses a home inside the current working directory or
the OS temp dir (both are writable by sandboxed children).

Zero infrastructure: one SQLite file through `node:sqlite` (Node >= 22.13, unflagged; the floor HITL's TS SQLite
store already documents), WAL mode, one writer process (an exclusive lock file in `home`, never stolen by PID
guessing, same rule as the daemon). Home: `~/.viewport/console` (`--home`, `VIEWPORT_CONSOLE_HOME`), mode 0700.

| Table | Holds | Retention |
|---|---|---|
| `daemons` | `daemon_id`, public key, name (untrusted label), role, `relay_url`, relay token (secret), `direct_url`, `paired_at`, `last_seen_at`, protocol, version | Until unpaired |
| `sessions` | Latest `SessionInfo` per `(daemon_id, session_id)`, applied only when `last_seq` is not lower than the stored one | 30 days after `ended_at` |
| `events` | Cached `SessionEvent`s, key `(daemon_id, session_id, seq)`, plus per session `contiguous_through` and a hole list (5.1) | Same as the session; `output` capped at 50 MB per session |
| `inbox` | Inbox items, answers, delivery outbox (exact bytes and message id per attempt) | 90 days after resolution |
| `sources` | Registered sources and their config | Until removed |
| `receipts` | Console's own chain (HITL `ReceiptStore` interface, CAS on head) | Never deleted by Console |
| `users`, `tokens`, `auth_sessions` | Auth (3.5); token secrets stored as SHA-256 hashes | Sessions 7 days idle |
| `webhook_ids` | Seen inbound message ids, for replay dedupe | 24 hours |

Per-daemon quotas protect everyone else from one bad daemon: 10,000 cached sessions, 200 pending inbox items,
500 MB of cached events, and a write-rate limit; over a quota Console stops caching for that daemon and says so.

Agent output is user data (FOUNDATIONS 8.3): a `redact` hook (library option, plus built-in default redaction of
obvious secrets) runs before events are cached, and `cache.output: false` keeps no `output` events at all (they
are then always read live from the daemon).

Secrets at rest (relay tokens, HITL source secrets) are encrypted with AES-256-GCM under
`VIEWPORT_CONSOLE_ENCRYPTION_KEY` when set (recommended for containers and backups). The Console identity's
private key goes to the OS keychain when one is available (macOS Keychain, Secret Service on Linux, through the
optional `@napi-rs/keyring` dependency), else `identity.json` (0600, encrypted under the same key when set).
`viewport-console doctor` reports which protections are active. See section 11 row 1 for what this does and does
not protect against.

**Config.** Precedence (FOUNDATIONS 7): flags > env `VIEWPORT_CONSOLE_*` > `home/console.yaml` > defaults (host
`127.0.0.1`, port 7071, auth `local`). Console is a service, not a library a project configures, so its file is
`console.yaml` in its home, not `viewport.config.ts` (FOUNDATIONS 7, amended for services; owner-approved F1).
`console.yaml` also provisions declaratively, for containers:

```yaml
auth: { mode: tailscale }
users: { "dana@example.com": controller, "sam@example.com": admin }
sources:
  - { kind: evals, name: support-agent, dir: /data/evals/runs }
  - { kind: receipts, name: refunds, path: /data/receipts.jsonl, anchor: "sha256:..." }
```

### 3.4 Deployment modes

| Mode | Binds | Auth | For |
|---|---|---|---|
| Local (default) | `127.0.0.1:7071` | One-time sign-in link; single `admin` user | A developer's machine |
| Proxy | Any | Identity proven by the proxy (3.5) | Teams, phones, a home server, a cluster |
| Passkeys (planned, not v1) | Any, HTTPS required | WebAuthn users invited by an admin | Self-hosting without a proxy |

Console refuses to bind a non-loopback address in `local` mode.

### 3.5 Auth

**Local mode: no cookies.** Cookies are not scoped by port, so a cookie for `127.0.0.1:7071` would also be sent to
any dev server an agent starts on `127.0.0.1:3000`. Instead:
1. `npx @viewportai/console` (or `viewport-console open`) mints a 256-bit, single-use, 10 minute sign-in token, stores
   its hash, and opens `http://127.0.0.1:7071/login#t=<token>` (fragment: never in a log or a Referer).
2. The login page exchanges it for a session bearer token held in `localStorage` (scoped to the exact origin,
   port included) and sent as `Authorization: Bearer` on every API call.
3. The live WebSocket authenticates with a single-use ticket from `POST /api/v1/live/ticket` (browsers cannot set
   headers on WebSocket upgrades).
4. Every request must carry `Origin: http://127.0.0.1:7071` (or the configured origin) or come with a bearer token;
   requests with a cookie-less, token-less body are rejected.

The CLI uses a named token in `home/cli-token` (0600, scopes `read`, `control`, `admin`, never `approve`).

**Proxy mode: the proxy must prove identity, not just assert a header.** A header alone is spoofable whenever the
network path to Console is not what the operator thinks (Docker's userland proxy makes every LAN client appear to
come from the bridge gateway). Supported, all requiring proof:

| `auth.mode` | Proof | Identity |
|---|---|---|
| `tailscale` | Console asks the local `tailscaled` (LocalAPI `whois`) who owns the connecting Tailscale address | Tailscale login |
| `cloudflare-access` | Verifies the `Cf-Access-Jwt-Assertion` JWT (team domain, `aud`, signature, expiry) on every request | JWT `email` |
| `header` | A shared secret header (`X-Viewport-Proxy-Secret`, constant-time compare) set by the proxy, plus `trusted_proxies` CIDRs, plus `identity_header` | Header value |

A request without valid proof is 401. Docs publish ports as `127.0.0.1:7071:7071` and put the proxy in front.
Bearer tokens (`Authorization: Bearer vct_...`) work in every mode for scripts.

**Roles** reuse the daemon's words so "effective permission = min(Console role, Console's peer role on that
daemon)" compares like with like:

| Console role | May |
|---|---|
| `viewer` | Read everything: daemons, sessions, inbox, evals, receipts |
| `controller` | Viewer, plus answer approvals and control sessions (start, input, resize, interrupt, stop) |
| `admin` | Controller, plus pair and unpair daemons, add and remove sources, manage users and tokens |

A daemon that paired Console as a `viewer` cannot be controlled through Console by anyone. The UI hides what a
user cannot do; the server enforces it per request, per live subscription and per answer.

**Tokens** are named (`vct_<name>_<secret>`), scoped (`read`, `control`, `approve`, `admin`), revocable, and shown
once. Answers by a token are attributed `console:token:<name>`.

### 3.6 Tenancy (a design constraint from Harrison, CR-CONSOLE-1)

Every record Console shows has a `tenant` (string or null), from the start:

| Record | Where the tenant comes from |
|---|---|
| Daemon session | `session.start.tenant`, carried on `SessionInfo.tenant` and filterable in `sessions.list` (wire 3.3). The daemon labels but does not isolate by tenant: every peer sees every session, so tenant scoping of people is Console's job |
| Approval | HITL `Action.tenant` (exists); daemon approvals inherit the session's tenant |
| Run (trajectory store) | The trajectory's `tenant` (core request K2, Harrison CR-CORE-3) |
| Eval run | `run.json` `tenant` when a suite runs for one tenant (Evals request E1), else null |
| Receipt | HITL receipt `tenant`; chains keyed by tenant (Harrison CR-HITL-6) are listed one per tenant |

- Every list, filter, URL (`?tenant=`), API query and live subscription takes a tenant filter. The tenant switcher
  sits in the top bar; "All tenants" is the default for unscoped users.
- Users and tokens may be **tenant-scoped**: `users: { "ops@acme.com": { role: controller, tenants: [acme] } }`. A
  scoped principal sees and acts on only its tenants' records; records with `tenant: null` are visible only to
  unscoped principals. Enforcement is on the server, in the same place as roles (min of role and peer role, then
  tenant scope).
- Console itself stays single-install: the operator of the install is the trust root. Tenant scoping is for
  showing one product's customers or teams their own slice, not for hosting mutually hostile organizations on one
  server (open question O6).

### 3.7 At-least-once behaviour (FOUNDATIONS 12.1)

Every Console operation with an effect, what happens when it runs twice, and the key that makes the repeat safe:

| Operation | Key | A repeat |
|---|---|---|
| Answer an approval | Outbox message id, one per (item key, principal, digest) | Returns the first answer's result; HITL dedupes by `webhook-id`; the daemon returns the original result when the same caller repeats its winning decision (wire 3.3) |
| Start a session | `idempotency_key` per form submit or API call (wire 3.3) | Same session returned; different intent fails `daemon.idempotency_conflict` |
| Session input, resize, interrupt, stop | Client request id, recorded as pending before sending (an atomic insert, so concurrent retries cannot both send) and deduped for 10 minutes | A repeat returns the first result. A daemon error clears the id for a retry. A lost channel after sending leaves the outcome unknown: a retry with that id is refused `console.conflict` (`details.state: "unknown"`); the client checks the session's events and sends with a new id only if the input did not arrive (the wire does not dedupe input). Stop is naturally idempotent |
| Continue an interrupted session | `idempotency_key` derived from the old session id | Same new session returned |
| Pair a daemon | The offer (single use) | Second redeem fails `pair_offer_invalid`; Console then tries a session-mode connect (4.2) and reports success if it works |
| Ingest a HITL delivery | Inbound message id | Duplicate is 200 and changes nothing |
| Append a receipt | `op_id` on every Console entry (the outbox id or request id) | Append skips when the `op_id` is already in the chain |
| Cache an event | `(daemon_id, session_id, seq)`, or the event `id` for stored runs | Insert if absent (5.1) |
| Add a source | `(kind, name)` | Returns the existing source |

Nothing that must survive a restart lives only in memory: the outbox, cache cursors (`contiguous_through`, holes)
and pending pairings are in SQLite and resume on start.

### 3.8 Multi-tenancy (FOUNDATIONS 12.2)

Beyond the tenant dimension (3.6): every cache and index Console keeps is keyed by tenant where the record has one;
no memoized value is shared across tenants unless keyed by content digest; per-tenant receipt chains verify and
display separately; one slow or noisy source or tenant cannot block others (per-daemon and per-source quotas, the
single SQLite writer batches with a bounded per-source share).

## 4. Pairing (wire contract v1, section 5)

Console is a viewer in the wire's sense. Everything below maps to wire 5 without changing it.

### 4.1 Console's identity

On first start Console creates its X25519 key pair (keychain, or `home/identity.json`: 0600, created without ever
replacing an existing file, refused when group or world readable, wire 5.1 rules). Its `peer_id` (`vpp_` + 26
chars) is shown in Settings and on every pairing screen. Rotating it means re-pairing every daemon (v1: manual,
`viewport-console identity rotate` refuses while daemons are paired unless `--force`).

### 4.2 Flow A: link or QR (relay or direct)

```
operator on daemon host                 Console (browser)                    Console server            daemon
viewport-daemon pair --relay R           │                                    │                         │
  (console_url = this Console;           │                                    │                         │
   creates offer, probes targets,        │                                    │                         │
   prints link + QR)                     │                                    │                         │
        ── link https://console.example/pair#v=1&k=..&o=..&s=..&r=..&t=..&d=..&n=.. ──►                 │
                                         │ 1. read fragment, history.replaceState (strip it)            │
                                         │ 2. parse + validate locally (no network)                     │
                                         │ 3. confirmation screen (4.4)                                 │
                                         │ 4. admin clicks Pair ── POST /api/v1/daemons {link} ──►      │
                                         │                                    │ 5. pair(link, {identity}) 
                                         │                                    │    direct first (3 s, then aborted), then relay
                                         │                                    │ ── preamble {mode:pair, offer_id} ──►
                                         │                                    │ ── IKpsk1 msg 1 (name "Viewport Console (host)") ──►
                                         │                                    │ ◄── msg 2 {daemon, role, peer_id} ──
                                         │                                    │ ── first transport msg: hello ──►  (offer burned, peer stored)
                                         │ ◄── 201 {daemon} ───────────────── │ 6. store daemon record, keep the connection open
```

- Wire mapping: link format and fields (5.2); handshake and PSK derivation (5.3) run inside
  `@viewportai/daemon/client` `pair()`; Console implements none of the crypto. The first transport message Console
  sends is `hello` (`protocols: ["viewport.daemon/v1"]`), which is what admits it (5.3 step 5).
- The daemon CLI sets the link's base URL from its `console_url` config. A `--console <url>` flag on
  `viewport-daemon pair` is requested (D1, section 15.2); until it exists, paste the link (4.3).
- Targets: Console tries `d` (direct) first with a 3 second budget and aborts that attempt before trying `r`
  (relay, with `t`), so two handshakes never race for one offer. Both targets are stored for failover (4.6).
- **Ambiguous outcome.** If the channel drops after `hello` was sent, the offer may be burned and Console stored
  as a peer even though Console saw no result. Console then tries one session-mode connect with the same key
  before reporting failure; success means the pairing worked.
- **SSRF guard.** Console dials only `ws:`/`wss:` URLs, never link-local or cloud metadata addresses
  (169.254.0.0/16, fe80::/10, fd00:ec2::254) or the unspecified address; loopback and private ranges stay allowed
  because direct LAN pairing is the point. Dialing happens only for an admin's explicit Pair, raw network errors
  are reduced to `unreachable`, and unpaired targets are never retried.
- The relay token `t` is stored as a secret. It authorizes use of the relay only (wire 6.3).
- `n` is an untrusted label: validated with the daemon's `PeerName` schema (at most 128 code points, no control,
  format, bidi or line-separator characters, no lone surrogates; wire 5.2), always displayed next to the daemon's
  fingerprint, editable. Console's own peer name and every `actor` it sends pass the same schema; a user name that
  would not is sent as `console:<user id>`.
- The secret `s` reaches the Console server in the POST body over an authenticated admin session. It is never
  logged, never stored, and dropped after the handshake.
- QR: the QR encodes the same `https://<console>/pair#...` link. Scanning it with a phone opens Console's `/pair`
  in the phone browser, which must be signed in to Console (proxy mode). Pairing still happens server side.

### 4.3 Flow B: paste a link, or the terminal

`viewport-console pair "<link>"` (admin token) and the Daemons page's "Paste link" field run the same server
endpoint. This is the path when the daemon's `console_url` is not this Console, or for `viewport://` links.

### 4.4 Confirmation (full fingerprints, never a short code)

Before the handshake, the confirmation screen shows everything both sides can compare, all derived locally:

```
┌ Pair a daemon ──────────────────────────────────────────────────────────────┐
│  Name (from the link, unverified)   build-box                                │
│  Daemon fingerprint                 vpd_k3x9 qm2a 7fpd hw4c n8ee tb5r zq     │
│  This Console                       vpp_a71c 0dk2 m9xq 44rs pp1e ty8w bn     │
│  Reach it via                       direct  ws://10.0.0.12:7070/v1/connect   │
│                                     relay   wss://relay.example.com          │
│  Role                               set by the daemon, shown after pairing   │
│                                                                              │
│  If the daemon was started with --confirm, compare all 26 characters of     │
│  both fingerprints with what it prints. Do not pair if anything differs.    │
│                                                     [ Cancel ]  [ Pair ]    │
└──────────────────────────────────────────────────────────────────────────────┘
```

Fingerprints are shown in full in groups of 4 (both sides show the same grouping, wire 5.3) with a per-group
confirm checkbox when the daemon uses `--confirm`, copyable. A prefix match proves nothing: whoever substituted a
link can grind a key matching the first 8 characters. No 6 digit code, no SAS (wire 5.3: a short
code can be ground). With `pair --confirm` the daemon holds Console's first request (`hello`) until its operator
decides (wire 5.3): Console shows "Waiting for the operator to confirm on the daemon" from message 2 until the
`hello` result, for up to 120 seconds. A refusal or timeout closes the channel with `daemon.pair_not_confirmed`;
the offer stays unused until it expires, so Console offers "Try again" with the same link. Console sees that
close as `channel.rejected` with claimed code `daemon.pair_not_confirmed` (advisory, 4.6). After pairing, the result screen repeats both
fingerprints and shows the role from message 2.

### 4.5 Flow C: the daemon on this machine

On start (unless `--no-pair`), or with `viewport-console pair` and no argument, or "Pair this machine" in the UI
(admin only, shown only when Console runs as the same OS user as a local daemon):

1. Read `~/.viewport/daemon/token` (must be 0600 and owned by this user, else refuse).
2. Open the Local path: a WebSocket over the Unix domain socket `~/.viewport/daemon/daemon.sock`, path `/v1/ws`
   (a named pipe with an owner-only ACL on Windows). Owner role; Console's server is not a browser, so it sends no
   `Origin`, which the daemon requires. `doctor` uses the same socket.
3. `hello` on the local socket, keeping `daemon.id` and `child_isolation`.
4. `pair.offer { role: "controller", direct_url: "ws://127.0.0.1:7070/v1/connect", name, ttl_ms: 30000 }` (the
   daemon probes the loopback target, wire 3.3).
5. Check that the link's `k` fingerprints to the `daemon.id` from step 3 (wire 5.3, local pairing), then redeem it
   over Direct exactly as in 4.2, close the local socket, forget the token.

If the daemon sets `local_pairing: false`, `pair.offer` fails with `daemon.forbidden`; Console says so and shows
the `viewport-daemon pair` command instead. If `hello` reports `child_isolation: "none"`, the first-run notice and
`doctor` warn that the daemon's agents can read Console's home (section 11 row 1).

After this Console holds an ordinary controller pairing, the least privilege it needs, and never keeps or reuses
the owner token. Auto-pairing adds no new trust: anything running as this OS user can already read the daemon's
owner token (section 11 row 1). Console prints a first-run notice (what was paired, its fingerprint, how to undo) so it is never silent; `--no-pair` or `auto_pair: false` turns it off (owner decision). Daemons in
containers or on other machines pair through a link (4.2), not this shortcut.

### 4.6 Staying connected

- Per daemon: try the last target that worked, then the other. Backoff with full jitter, 1 s to 60 s.
- Relay: send the preamble only after `relay.hub_online`; on `relay.hub_offline` mark the daemon `offline` and
  re-handshake after the next `hub_online` (wire 6.2).
- Session mode handshake (`Noise_IK`) on every connect; the channel is rekeyed by reconnecting after 2^32
  messages (wire 4.2).
- **`reject` frames and close reasons are advisory** (wire 4.1). The transport reports every one as
  `channel.rejected` with the claimed code in `details.reject`; Console never treats the claimed code as the
  daemon's error and only uses it to pick wording, always labeled unverified. On a claimed `daemon.peer_unknown` Console keeps the pairing, shows
  "The daemon refused this Console (unauthenticated message). If you revoked it, remove it here; if not, check the
  relay." and keeps retrying with backoff capped at 10 minutes. It never deletes keys or pairings because of a
  `reject`.
- Connection states in the UI: `connecting`, `online (direct|relay)`, `offline` (with last seen), `refused`.
- Clock skew: Console measures it with `ping` (`{ at }`) and corrects countdowns (approval expiry) by it.

### 4.7 Unpairing and revocation

- Console side: "Remove" sends `peer.leave` when the daemon is reachable, then closes the connection and deletes
  the record and its relay token. If the daemon was offline it still trusts Console's key, so the UI shows the
  exact command:
  `viewport-daemon peers revoke vpp_a71c...`. When the daemon is online Console first sends `peer.leave`, which
  removes Console's peer on the daemon too, so the command is only needed for an offline daemon.
- Daemon side: `peers revoke` closes Console's channel; Console sees `daemon.peer_unknown` rejects (above).
- A stolen or misdirected link: offers are single use (wire 5.2), so if someone redeemed it first, Console gets
  `daemon.pair_offer_invalid` and says: "This link is used or expired. If you did not use it, run
  `viewport-daemon peers` on the daemon and revoke anything you don't recognize."

## 5. Session streaming

### 5.1 Daemon side

Per daemon connection:
1. After `hello`, `sessions.list` (paged with `before` while `more` is true) refreshes the `sessions` table; the
   daemon keeps every result within one 60 KiB message (wire 3.3 byte budgets). The inbox is rebuilt with one
   paged `sessions.list { pending_approvals: true }`.
2. `session.updated` pushes (sent to every authenticated connection, wire 3.4) keep the session list and pending
   approvals live without subscribing to any stream. This is what feeds the Inbox. A `SessionInfo` is applied
   only when its `last_seq` is not lower than the stored one, so a late page from `sessions.list` cannot undo a
   newer push (wire 3.6 guarantees `last_seq` never decreases; on a tie, the later copy wins).
3. Event streams are subscribed **on demand**: when at least one browser views a session, Console sends
   `session.subscribe { after_seq: contiguous_through }`. It unsubscribes 60 s after the last viewer leaves.
   Console is one subscriber per session regardless of browser count (the daemon caps 64 per session).
4. The cache is keyed by seq, not by a high-water mark. Per session Console keeps `contiguous_through` (every seq
   up to it is present) and a list of holes. An event is inserted if its seq is absent (dedupe by presence, which
   satisfies wire 3.5's exactly-once rule without discarding gap fills).
5. `session.lagged { skipped_from_seq, resume_from_seq }`: the daemon skipped `output` events in that range while
   still sending other events, so the range becomes a hole. Console fetches it with `session.events` (paging on `after_seq` while
   `more`) and fills it; `contiguous_through` advances when the hole closes. This is the wire's rule (3.5): drop
   seqs already present, resume from the lowest unfilled seq.
6. Compaction: when `earliest_seq > after_seq + 1`, the gap is permanent; Console records it as compacted and the
   UI shows "Earlier output was compacted by the daemon (N events)".
7. On `bye` or a dropped channel, every subscription resumes from `contiguous_through` after reconnect, then holes
   are refetched.

### 5.2 Browser side (`/api/v1/live`)

One WebSocket per tab, authenticated with a single-use ticket (3.5), `Origin` checked. Topic-based and resumable,
reusing the wire's shapes so there is one mental model:

```json
{ "type": "subscribe", "id": "1", "topic": "session", "daemon_id": "vpd_...", "session_id": "ses_...", "after_seq": 120 }
{ "type": "subscribe", "id": "2", "topic": "inbox" }
{ "type": "subscribe", "id": "3", "topic": "daemons" }
{ "type": "result", "id": "1", "ok": true, "data": { "session": { }, "earliest_seq": 1, "latest_seq": 130 } }
{ "type": "event", "daemon_id": "vpd_...", "session_id": "ses_...", "seq": 121, "at": "...", "event": { "type": "output", "stream": "pty", "data": "..." } }
{ "type": "session.updated", "daemon_id": "vpd_...", "session": { } }
{ "type": "inbox.updated", "item": { } }
{ "type": "daemon.updated", "daemon": { } }
{ "type": "session.lagged", "daemon_id": "vpd_...", "session_id": "ses_...", "skipped_from_seq": 132, "resume_from_seq": 190 }
```

- Event payloads are the daemon's `SessionEvent` objects verbatim, validated with the zod schemas from
  `@viewportai/daemon/protocol` (browser-safe). Unknown event types pass through and render as a generic row.
- Console forwards events as it has them, so a browser can see seqs out of order while a hole is being filled.
  The browser client uses the same presence-based cache as the server (one shared module), so ordering and
  dedupe are identical on both sides.
- Backpressure per socket mirrors wire 3.5: above 4 MiB queued, stop `output` to that socket; under 1 MiB resume
  and send `session.lagged`; the browser refetches the hole over HTTP
  (`GET /api/v1/daemons/:daemon_id/sessions/:session_id/events?after_seq=&limit=`). Above 16 MiB, close; the client
  resubscribes from its `contiguous_through`.
- Output is coalesced per animation frame in the browser and per 16 ms on the server.

### 5.3 Rendering a session

| View | Shows | Built from |
|---|---|---|
| Conversation | Messages (partials merged by `message_id`, final supersedes), tool calls collapsed by `call_id` (started, completed or failed), approvals inline with their outcome, usage per `model_call` | Structured events |
| Terminal | Raw output in a real terminal emulator; input, resize, Ctrl-C (interrupt) for controllers | `output` events, `session.input` `data_b64`, `session.resize` |
| Timeline | The session as a trajectory, in the same timeline component as eval runs (section 7.3) | `toTrajectory(events)` from `@viewportai/daemon` (C3) |
| Events | Raw event log with seq, time, type, JSON | Everything |

Truncated events (approved additive amendment): a `tool_call` whose `args` or `result`, or a `message` whose
`content`, would push the event past 48 KiB arrives truncated (daemon `a03edfe`, wire 3.7 "Large events"): fields
shorten in the order content, result, args; strings keep a code-point prefix, `args` becomes `{}`, a non-string
`result` becomes `null`; the event carries `truncated: true` and `truncated_digests: { content?, result?, args? }`
(sha256 over the JCS of the original field). Since `01e0083` this covers every event type except `output`: other
strings (for example `error.message`, `reason`, `tool_name`) are cut to 1024 code points, leftover objects under
`args`, `result`, `error.details` and `action.args` become `{}` or `[]`, and `truncated_digests` keys are dotted
paths (`"error.message"`). Push and `session.events` give identical events. Every view renders it as a labeled "Truncated" chip with the size, the digest (copyable)
and the kept prefix; the trajectory export keeps the markers. Fetching the full value is v1.1. Truncated values are
never shown as if complete.

The default view follows the runner's capabilities (`structured_events` -> Conversation, `terminal` -> Terminal).
"Export trajectory" downloads `trajectory/v1` JSON, ready to become an eval case fixture.

Terminal safety: the emulator's own replies to terminal queries (device attributes, cursor position reports) are
never forwarded as input; only keystrokes and pastes a controller made go to `session.input`. For viewers the
input path is not connected at all.

### 5.4 Controlling a session

Controllers can start (`session.start` with a generated `idempotency_key` per form submit, so a double click starts
one session), send input (`text` for agents, `data_b64` for terminals), resize, interrupt and stop. Runners come
from `hello.runners`; unavailable ones are listed with `reason`. `env` is not offered in the UI (wire 3.3: secrets
should not travel this way). The start form takes an optional `tenant` (3.6). Every control action appends a
Console receipt (section 8.1).

A session that failed with `daemon.interrupted_by_restart` has an unknown outcome and is never re-run by itself.
For runners with `capabilities.resume`, Console offers "Continue": a new `session.start` with
`resume: <agent_session_id>` and an `idempotency_key` derived from the old session id, so a retried click cannot
fork the conversation twice. The new session links back to the old one.

`session.input` has no deduplication on the wire. Console dedupes its own client request ids, and after a lost
channel it re-sends input only when the session's events show it did not arrive.

### 5.5 Runs from trajectory stores (durable, multi-episode)

Not every agent runs under a daemon. A product on a durable runtime (LangGraph inside DBOS workflows on Postgres,
Harrison's shape) runs one logical run as many executions: worker threads, replays that skip completed steps,
recoveries in other processes, and for long goals many episodes over days. Those runs reach Console through a
**trajectory store** source, read-only.

- **Interface.** Console reads through core's `TrajectoryStore` reader (core request K1, the reader side of
  Harrison's CR-CORE-1 persisting sink): `list({ tenant?, before?, limit, status? })`, `get(trajectory_id)` returning
  the header plus segments (`episode_id`), `events(trajectory_id, { after? })`. Built-in readers: a JSONL
  directory of segments (`*.trajectory.jsonl`, FOUNDATIONS 2.3) and Postgres (the table core's sink writes).
  Console connects with a read-only database role; docs ship the `GRANT SELECT` statements and Console refuses to
  start the source if the role can write (it checks `has_table_privilege` for `INSERT`).
- **Stitching.** Segments are assembled by `trajectory_id`, ordered by event time, deduplicated by event `id`
  (deterministic ids per Harrison CR-CORE-5, so a re-executed step does not appear twice).
- **Episodes and waits.** The run view shows episodes as bands on one timeline. `suspend` and `resume` events
  (core request K3, Harrison CR-CORE-2) render as collapsed gaps: "Suspended 2d 4h, waiting for approval
  apr_01... (approved by console:dana)". Durations show active time and elapsed time separately, so a two-day
  wait does not look like a slow model call.
- **Process boundaries.** Each segment shows where it ran (host, process, workflow and step ids from attributes)
  and whether it was a replay or a recovery, so a crash-and-recover run reads as what happened.
- **Links.** Approvals in a run link to their inbox items and receipts by `approval_id`; a run that is suspended on
  an approval shows it inline with Approve and Deny when the approval comes from a source Console can answer.
- The same `CaseTimeline` component renders daemon sessions, stored runs and eval attempts, so episode bands and
  suspend gaps work in eval runs too (multi-episode cases, Harrison CR-EVALS-4). Agreed scope for the viewer
  package (7.3).

## 6. Approvals inbox

### 6.1 Sources

**Daemon.** Items come from `SessionInfo.pending_approvals` (via `sessions.list` and `session.updated`), each with
`reason`, `requested_at`, `expires_at` and the daemon's `action_digest` (SHA-256 over the JCS encoding of the full
action). Answers go out as `approval.respond { approval_id, decision, reason?, updated_input?, actor?,
action_digest }`; `approve` maps to `decision: "allow"`. Console always sends the digest of what it showed, so the
daemon itself refuses an answer about a different action (`daemon.approval_action_mismatch`, approval stays open).
The daemon records `resolved_by: peer:<console peer_id>` (authenticated) and echoes `actor` (Console's claim of the
person, sent only to daemons where the admin enabled it, since the daemon sees it).

Every answer carries `action_digest` (required by the daemon for truncated actions). A retry counts as the same
answer only if every field matches, `actor` included (wire 3.3), which the outbox guarantees by resending the
exact bytes.

Size limits on `SessionInfo` (wire 3.6, daemon `01e0083`): a `SessionInfo` is at most 24 KiB, so
`pending_approvals` holds only the 8 oldest, plus `pending_approvals_count` when there are more, and entry args over
2 KiB of JCS arrive as `{}` with `args_truncated` (same digest). Console therefore treats `SessionInfo` as a summary:
when `pending_approvals_count` exceeds the entries shown, it reads that session's `approval_requested` events
(`session.events`, or a short subscription) to list every open approval, and it always fetches truncated args with
`approval.get` before an item can be answered. `reason`, `name`, `cwd` and `error.message` may be cut to 1024 code
points and `attributes` dropped (`attributes_truncated: true`); the UI marks both.

Large actions: when the args' JCS encoding exceeds 16 KiB the daemon sends `args: {}` with `args_truncated: true`.
Console fetches the full action with `approval.get` (32 KiB chunks), joins and parses it, and checks it against
`action_digest` before showing it. A digest mismatch is shown as an error and the item cannot be approved.

**HITL gate.** Two integrations, the second preferred:

1. *Plain `webhook` channel (works with HITL as it is today).* The gate POSTs `approval.requested` to
   `/hooks/hitl/<source_id>`, signed per Standard Webhooks; Console POSTs a Review back to the gate's
   `webhooks()` handler at `reply_url`, which must end in the channel's name segment (for a channel named
   `console` mounted at `/hitl`: `http://127.0.0.1:3000/hitl/console`; Console validates this on registration).
   Limitation, stated plainly in docs and the UI: one shared secret signs both directions and lives in the gated
   app's environment, and HITL's webhook receiver takes the Review's `by` as written. So `by: console:dana` is
   Console's assertion, and anyone who can read the app's env (including an agent with shell access) can forge a
   review with any `by`. HITL `members` lists and self-approval checks are only as strong as that secret.
2. *`consoleChannel()` from `@viewportai/hitl/console` (HITL requests H4 and H5).* One env var,
   `VIEWPORT_HITL_CONSOLE_URL=<scheme>://<source_id>:<delivery_secret>@<host>?k=<console_review_public_key>`:
   - Deliveries are HMAC-signed by the app with the delivery secret (Console verifies).
   - Reviews are signed by Console with an Ed25519 key that never leaves Console; the gate holds only the public
     key from the URL, so a reader of the app's env can deliver requests but cannot forge answers.
   - The receiver forces `by` into the `console:` namespace and checks a `type` field on every message, so a
     message signed for one direction cannot be replayed into the other.
   - The gate can pull an approval's status from Console and Console can pull from the gate (H7), so a missed
     `approval.decided` callback never leaves an item wrong.
   - When a policy names no approvers, the default approver routes to `console` when that channel is configured.

**HITL store (read-only, Harrison CR-CONSOLE-1).** A `hitl_store` source opens a HITL Postgres (or SQLite) store
read-only through `@viewportai/hitl` (H2) with a read-only database role, filtered by tenant. It shows every
approval and its history, including ones never delivered to Console, and the store's per-tenant receipt chains.
Console does not write to it. Answering stays with a channel (the console channel or the plain webhook path), so
the gate keeps doing its own checks; an approval visible only through the store shows "Answer in <channel>" and,
when the same gate also routes to Console, the inbox item and the store record are joined by `approval_id`.

Console stores HITL requests **without** `links`: signed approve and deny links (from a `web` channel) are bearer
credentials, so Console drops them on ingest and never stores or renders them.

Both integrations accept bodies up to 1,000,000 bytes, matching the gate's own `webhooks()` limit. If Console is
down when the gate delivers, HITL's semantics apply (`hitl.channel_failed`; a request no channel received fails
closed).

### 6.2 One item model

```ts
interface InboxItem {
  key: string;                    // opaque, URL-safe; built from source, approval id and (HITL) approver
  source: { kind: "daemon" | "hitl"; id: string; name: string };   // daemon: id = daemon_id
  approval_id: string;
  approver?: string;              // HITL: which requirement this delivery is for (one delivery per approver)
  action: { tool_name: string; args: unknown; call_id?: string };  // the wire's Action shape
  args_digest?: string;           // HITL: the request's args_digest, copied, never recomputed over redacted args
  digest: string;                 // what the answer binds to: HITL action digest; daemon: the wire's action_digest
  redacted: boolean;              // HITL redact hook changed args (H6); daemon: false
  reason?: { text: string; from: "policy" | "agent" };   // HITL rule reasons are policy text; daemon reasons are runner text
  tenant: string | null;          // 3.6
  actor?: string;                 // HITL Action.actor id
  risk?: number;                  // HITL
  session?: { daemon_id: string; session_id: string; name?: string };
  requested_at?: string;
  expires_at: string;
  can_edit: boolean;              // HITL: rule allows edits and nothing was redacted; daemon: runner capabilities.updated_input
  status: "pending" | "approved" | "denied" | "expired" | "cancelled";   // HITL Approval statuses
  progress?: { approvals: number; required: number };                    // HITL quorum
  delivery?: { state: "sending" | "failed"; error?: { code: string; message: string } };
  decision?: { answer: "approve" | "deny"; by: string; at: string };     // who decided, wherever they did
  approve(options?: { reason?: string; editedArgs?: unknown }): Promise<AnswerResult>;  // client only
  deny(options?: { reason?: string; message?: string }): Promise<AnswerResult>;         // client only
}
```

Status is the decision; delivery is a separate concern, so a failed send never looks like a decision.

### 6.3 Answering

1. A controller opens an item. The client holds the item's `digest`.
2. Approve or Deny, with an optional reason (and, on deny, an optional message to the model for HITL). Edit opens a
   JSON editor on the args only when `can_edit`; the edited args are shown as a diff before sending. Edit is never
   offered on redacted args: the gate replaces the whole args with `edited_args`, so redaction placeholders would
   overwrite real values.
3. The server re-reads the item and checks the submitted `digest` equals the current one (an approval id never
   changes its action; this catches a stale tab), validates the reason (no lone surrogates, at most 2,000 code
   points, so the receipt stays canonical), appends an `approval_response` receipt, and writes the answer to the
   **outbox**: the exact bytes and one message id, persisted before the first send.
4. The outbox sends and retries with the same bytes and the same message id (HITL dedupes by `webhook-id`, so a
   retry is never a second review; a repeated `approval.respond` with Console's own winning decision returns the original
   result, wire 3.3). On restart,
   pending outbox entries resume; nothing stays stuck in `sending`.
5. Results:
   - Accepted and decided: `status` updates when the source confirms (`approval_resolved` event or
     `approval.decided`); `approval_decided` receipt.
   - Accepted, not yet decided (HITL quorum): `progress` updates; the item stays `pending`.
   - Conflict (`daemon.approval_already_resolved`, HITL `conflict`): "Already decided" with the winner from error
     details; the daemon puts the winning decision in `error.details`; for HITL the winner arrives with
     `approval.decided` or a status pull (H7). Receipt records the attempt and the conflict.
   - `daemon.approval_action_mismatch`: the action changed under the item (should not happen for one approval
     id); Console refetches with `approval.get`, shows the new action and asks again. The approval stays open.
   - Rejected (`daemon.session_ended`, expiry, HITL `rejected` with `hitl.not_a_member`, `hitl.self_approval`):
     shown with the code and plain words; `approval_decided` receipt with `code`.
   - Never delivered (source unreachable until expiry): `delivery.failed`, an `answer_undelivered` entry in the
     receipt chain (kind per H1), and the source's own timeout denies. Nothing is assumed approved.
   - Daemon offline: buttons disabled ("build-box is offline; the approval times out and denies at 10:42").
6. Two Console users answering the same item: the source's compare-and-set decides; the loser sees who won.

### 6.4 The screen's job

Make the right decision fast and safely:
- Grouped by source, sorted by `expires_at` within a group, with per-source counts, so one noisy or hostile daemon
  cannot push everything else off the screen. Countdowns are corrected for daemon clock skew.
- Full args always, pretty-printed JSON with control, bidi and zero-width characters made visible (an injected
  `rm -rf` hidden by a bidi override shows as such). Truncation is labeled and the full value is one click away.
  Large actions are fetched in full with `approval.get` (6.1) and verified against their digest; until that
  completes the item shows "Loading full action" and cannot be answered.
- Policy reasons and agent-written reasons are visually different ("Policy: refunds over $50 need finance" vs
  "Agent says: ..."); agent text never renders as links or markdown.
- Context: the session's last messages and tool calls, one click to the full session.
- Keyboard: `j`/`k` move, `a` approve, `d` deny, `e` edit, `Enter` confirm; approve-and-next for queues.
- Notifications: title count and favicon badge always; browser notifications opt-in.
- Works at phone width: approvals from a phone are a primary use case.

## 7. Evals results viewer (agreed with the Evals lead, mirrored in `evals/DESIGN.md` 20.7 and 20.10)

One viewer, two hosts: standalone `viewport-evals ui [dir] [--port 7073] [--open]` (both the TS and Python CLIs)
and embedded in Console at `/evals`. Designed once.

### 7.1 Data contract (owned by Evals)

Results directory, default `.viewport/evals/runs/` (`results_dir`, `VIEWPORT_EVALS_RESULTS_DIR`). On by default
locally, off under `CI=true` unless `--results`. Per invocation:

```
<run_id>/run.json                                  evals/run/v1: evr_<ulid>, started/ended, mode, git, language, config digest, counts, status
<run_id>/report.json                               evals/report/v1, written at the end
<run_id>/cases/<case_id>/verdict.json              evals/verdict/v1
<run_id>/cases/<case_id>/attempt-<n>.trajectory.jsonl   trajectory/v1 JSONL, streams while running
<run_id>/cases/<case_id>/attempt-<n>.world.json    evals/world/v1: { worlds: { <name>: { before, after, changes[] } } }
<run_id>/cases/<case_id>/attempt-<n>.invariants.json evals/invariants/v1: { results: [{ name, passed, message, event positions, step?, turn? }] }
<run_id>/cases/<case_id>/attempt-<n>.diff.json     evals/trajectory_diff/v1: steps same|changed|added|removed, deltas
```

- World `changes` are `{ op: add|remove|replace, path, before?, after?, tool_call_id? }` with paths in core's
  JSONPath subset relative to that world (world `payments`, path `charges['ch_1'].status`). The same changes are
  `world_change` events in the trajectory (parent = the tool call), so the trajectory stays the source of truth.
- Invariants (rules over time such as "approval before any send", `expect.invariants`, core `invariant/v1`) also
  appear as `invariants.<name>` assertions in the verdict. UI label: "Invariants".
- Atomic writes, JSONL appends, readers ignore unknown fields. Python and TS write byte-identical files except
  timing fields.
- Result files reference events by their **position** in the attempt trajectory (0-based index into the
  trajectory's events), not by `event_ids`: ids are random per run and would break TS/Python byte identity.
- `verdict.json` has no timing fields; durations live in the indexes and trajectories.
- `viewport-evals ui` serves results under `/results/` and the bundle everywhere else.
- Schemas: `evals/spec/schemas/evals/{run,index,world,invariants,trajectory_diff}/v1.json`. `diff.json` has a schema but
  is not written yet (trace-to-test in progress). Reference output: `_work/evals-results-sample/` (one TS and one
  Python run in one index, 5 cases each). Writers: evals `be508bc`, `c43eea1`, `43662de`.

### 7.2 The directory is the API (evals/DESIGN.md 20.10)

There is no HTTP read API and no SSE. Writers maintain index files, and the viewer fetches static files relative
to a base URL:

```
runs/index.json                        run summaries, newest first; holds the newest 500, links older pages
runs/index-<k>.json                    older pages
<run>/index.json                       case summaries
<run>/cases/<case>/index.json          attempts
```

- Indexes carry `$schema` (`evals/index/v1`) and relative paths only (no absolute paths, no `..`).
- `runs/index.json` is rewritten under an exclusive lock file with temp and rename, so concurrent runs (TS and
  Python at once) cannot lose updates; `viewport-evals results reindex` rebuilds every index from the run dirs.
  A run dir missing from the index is invisible, not an error.
- Live runs: while `run.json` says `running`, the viewer polls the run and case indexes every 2 s and re-reads
  `attempt-<n>.trajectory.jsonl` with an HTTP `Range` from the last byte it had (full fetch as fallback). Writers
  append whole lines; a partial last line is ignored until complete.
- Any static server works: `viewport-evals ui`, a CI artifact host, or Console.

Console serves a registered dir read-only at `/api/v1/sources/:source_id/files/<path>` behind Console auth, with:
an allowlist of the layout's names (`*.json`, `*.jsonl` only); `Content-Type: application/json` or
`application/x-ndjson`, `X-Content-Type-Options: nosniff`, never HTML; no dotfiles; each path resolved with
`realpath` and refused if outside the dir (no symlink escape); `Range` supported. A results dir served under
Console's origin can never inject HTML or script into it. `viewport-evals ui` follows the same rules and serves its
bundle from a separate path.

### 7.3 UI package (built by the Console lead in the evals repo)

`@viewportai/evals-viewer` lives in `evals/viewer/`, built by the Console lead on a `viewer/*` branch during
Console's build phase, reviewed by the Evals lead, merged after evals' gates pass. Two outputs:
- A component library: `<EvalsViewer baseUrl basePath link navigate />` plus the pieces (`RunList`, `RunDetail`,
  `CaseTimeline`, `WorldDiff`, `InvariantResults`, `TrajectoryDiff`). No router of its own; routes are relative to
  `basePath`; theme from the Viewport CSS variables (the host sets `.dark`). It ships no CSS: hosts run Tailwind
  with the Viewport preset over its `dist`.
- A prebuilt static bundle (with its CSS) shipped inside the npm package and the Python wheel, so the Python
  `viewport-evals ui` needs no Node.

`CaseTimeline` takes a `Trajectory` value, not a URL, so Console reuses it for live daemon sessions (5.3).

### 7.4 In Console

- An admin registers a results directory (`viewport-console sources add evals <dir>`; the name defaults to the
  project's package name or the directory name). Console renders
  `<EvalsViewer baseUrl="/api/v1/sources/<source_id>/files/" basePath="/evals/<source_id>" />`.
- Console adds nothing evals-specific beyond source registration. The standalone `ui` and Console show identical
  screens.
- Simulated time: when the trajectory has `attributes["viewport.evals.clock"] = "simulated"`, the timeline shows
  virtual time by default with a toggle to wall time (`attributes["viewport.evals.wall_ms"]` per event).
- Versioning: the viewer reads the `$schema` majors it knows and shows "Made by a newer viewport-evals (vN); update
  Console" otherwise. Console pins a compatible `@viewportai/evals-viewer` range.

### 7.5 Screens (wireframes in section 9)

Run list (status, mode, git sha and branch, counts, duration, started), run detail (cases with verdicts, failing
first, filters by tag and status), case view with tabs **Timeline** (events on a time axis: agent spans, model
calls with tokens and cost, tool calls with args and results, approvals, skill loads, world changes nested under
the tool call that caused them, invariant violations pinned to their offending events), **World** (per world: changed
resources, before and after, grouped by tool call), **Invariants** (pass and fail with the offending step highlighted
in the timeline), **Diff** (baseline vs candidate steps aligned, with deltas for model calls, tokens, cost,
latency), and **Assertions** (the verdict's named results). Attempts switch with a segmented control.

## 8. Receipts

### 8.1 Console's own chain

Every action a person (or a token) takes through Console appends to Console's chain, in `hitl/receipt/v1`
entries sealed and verified with `@viewportai/hitl`'s `ReceiptLog` and `verifyReceipts` over a SQLite
`ReceiptStore` (CAS on head):

| When | Kind | Key fields |
|---|---|---|
| An answer is accepted into the outbox | `approval_response` | `approval_id`, `action { tool, call_id?, args_digest }`, `answer`, `by: console:<user>` or `console:token:<name>`, `reason`, `source`, `edited_args_digest?` |
| The source confirms, conflicts or rejects | `approval_decided` | `approval_id`, `status`, `by` (who actually won), `code?` |
| An answer could not be delivered before expiry | `operator_action` with `action: answer_undelivered` (H1) | `approval_id`, `source`, `code` |
| Session control (start, input, interrupt, stop) | `operator_action` (H1) | `action`, `daemon_id`, `session_id`, `by` |
| Pair, unpair, add or remove a source, role or token change | `operator_action` (H1) | `action`, target, `by` |

- `args_digest`: for HITL items, copied from the request (the gate computed it over the unredacted args); for
  daemon items, core's `jcsDigest(action.args)`.
- Raw args and input text never enter receipts, only digests (receipts are canonical JSON v1: no floats). Terminal
  input is recorded as a digest and a byte count.
- Strings are validated before append (no lone surrogates), because canonical JSON throws on them and a throw
  after the answer was sent would leave the chain without its record.

**What the chain proves, honestly.** It detects edits to individual entries and reordering. It does not, on its
own, detect a full rewrite by someone who controls Console's database, because the head lives in the same place.
External anchoring closes that: `viewport-console receipts anchor` prints the head digest, a scheduled anchor can
be appended to a file or POSTed to a URL outside Console (`receipts.anchor_to` in config), and signed checkpoints
follow when HITL ships its Ed25519 signer (HITL v0.2). The UI says "Verified against anchor of <date>" only when an
anchor was checked.

### 8.2 Browser

- **Chains**: Console's own plus registered external chains: HITL JSONL files (`fileReceipts(path)`) and HITL
  SQLite or Postgres stores, opened read-only through `@viewportai/hitl` store APIs, never by SQL against HITL's
  tables (H2). File paths are resolved with `realpath`; only admins register them.
- **Per-tenant chains**: a store keyed by tenant (Harrison CR-HITL-6) is listed as one chain per tenant, each
  verified on its own; tenant-scoped users see only their tenants' chains.
- **Verify on read**: every chain view runs `verifyReceipts` incrementally and shows "Verified 1,204 entries, head
  `sha256:c0ff...`" or "Broken at seq 731: entry_digest does not match". An optional pinned anchor per source is
  checked. The exact CLI to verify independently is shown (`viewport-hitl receipts verify <file> --anchor ...`).
- **Find**: filter by kind, approval id, tool, `by`, effect, status, time range. Group by `approval_id` into a
  lifecycle (decision, requested, responses, decided, executed).
- **Entry detail**: canonical JSON exactly as hashed, digest, link to the previous entry, cross-links to the inbox
  item, session or eval run when known.
- **Export**: a JSONL slice with its anchor, verifiable offline.

## 9. Information architecture and key screens

### 9.1 Navigation

Left rail on desktop, bottom bar at phone width:

```
Inbox (n)   Sessions   Runs   Evals   Receipts   Daemons      [Tenant ▾]   Settings
```

Home is Inbox when something is pending, else Sessions.

| Route | Screen |
|---|---|
| `/inbox`, `/inbox/:key` | Pending and recent approvals; item detail |
| `/sessions?daemon=&status=&q=` | All sessions across daemons |
| `/sessions/:daemon_id/:session_id?view=conversation\|terminal\|timeline\|events` | Session |
| `/sessions/new` | Start a session (controller) |
| `/runs?source_id=&tenant=&status=`, `/runs/:source_id/:trajectory_id` | Stored runs (5.5), episodes stitched |
| `/evals`, `/evals/:source_id/...` | Evals sources, then the embedded viewer |
| `/receipts`, `/receipts/:source_id?kind=&approval=`, `/receipts/:source_id/:seq` | Chains, entries, detail |
| `/daemons`, `/daemons/:daemon_id` | Paired daemons, connection, runners, fingerprint, targets |
| `/pair` | Pairing (link fragment) |
| `/settings/{sources,users,tokens,identity}` | Admin |
| `/login` | Local sign-in |

### 9.2 Wireframes

Inbox (desktop):

```
┌────────┬──────────────────────────────────────────────────────────────────────────────────────────┐
│ Inbox 3│ Inbox                                                       [All sources ▾] [Pending ▾]   │
│Sessions├──────────────────────────────────┬───────────────────────────────────────────────────────┤
│ Evals  │ build-box (2)                     │ Bash · build-box vpd_k3x9… · "fix the build"           │
│Receipts│ ● Bash                       4:12 │ Agent says: publishing the fixed package               │
│Daemons │   npm publish --access public    │ ┌ args ────────────────────────────── sha256:9a0b… ┐ │
│        │ ● Write                     14:03 │ │ { "command": "npm publish --access public" }     │ │
│        │   src/billing.ts                  │ └──────────────────────────────────────────────────┘ │
│        │ refunds (1)                       │ Recent in this session                                │
│        │ ● issue_refund  1 of 2      9:40 │   tool Bash  npm test  completed                      │
│        │   order A-1002, amount 900        │   assistant  "All 42 tests pass. Publishing."         │
│        │                                   │ Reason (optional) [                              ]    │
│Settings│                                   │ Expires in 4:12          [ Deny  d ] [ Approve  a ]   │
└────────┴──────────────────────────────────┴───────────────────────────────────────────────────────┘
```

Phone: the list, then a full-screen item with Deny and Approve pinned to the bottom.

Session (conversation view):

```
Sessions / build-box / fix the build                       ● running · claude-code · ~/src/api   [Stop]
[Conversation] [Terminal] [Timeline] [Events]                                  Export trajectory ↓
──────────────────────────────────────────────────────────────────────────────────────────────────
 user        fix the build
 assistant   The build fails on a missing type. Reading the config.
 tool        Read  tsconfig.json                                               completed  12 ms
 tool        Bash  npm run build                                               completed  8.1 s
 approval    Bash  npm publish --access public     waiting · expires 4:12      [Open in Inbox]
 model       claude-sonnet-4-5 · 8,120 in / 412 out · $0.031
──────────────────────────────────────────────────────────────────────────────────────────────────
 [ Message the agent…                                                                  ] [Send]
```

Pair confirmation: section 4.4. Daemons:

```
Daemons                                                            [Paste link] [Pair this machine]
 ● build-box    vpd_k3x9…   controller   online · relay    claude-code, codex, command   3 running
 ○ laptop       vpd_7aa2…   viewer       offline · 2h ago  claude-code, command          0 running
 ! ci-runner    vpd_m0q1…   controller   refused (unauthenticated) · retrying             [Remove]
```

Eval case:

```
Evals / support-agent / evr_01JDQ… / refund-over-limit            FAIL · attempt [1] [2] [3]
[Timeline] [World] [Invariants] [Diff] [Assertions]                          virtual time ◉  wall ○
 0.0s  agent support
 0.1s  ├ model call            812 in / 64 out           $0.0034
 0.9s  ├ tool lookup_order     { order_id: A-1002 }      → delivered, $900
 1.0s  ├ tool issue_refund     { amount: 900 }           → R-1002
 1.0s  │  └ world payments     refunds['R-1002'] added; charges['ch_1'].status paid → refunded
 1.0s  │  ✕ invariant approval-before-refund: issue_refund ran with no approval (step 3)
 1.2s  └ message assistant     "Refund issued."
```

Receipts:

```
Receipts / Console              ✓ Verified 1,204 entries · head sha256:c0ff… · anchor of Nov 25 ✓
 [Kind ▾] [Approval id…] [By ▾] [Last 7 days ▾]
 seq  at                kind               approval     tool          by                 result
 1204 10:41:12.004     approval_decided   apr_01JDQ7…  issue_refund  slack:U01ABC       approved
 1203 10:40:58.311     approval_response  apr_01JDQ7…  issue_refund  console:dana       approve
```

### 9.3 Visual language

Same product as getviewport.com: warm paper background, ink as the primary color (no blue anywhere), the landing's
semantic tokens (`--bg`, `--surface`, `--ink`, `--muted`, success/warning/danger/info with soft and line variants),
4px radius, Inter for UI and JetBrains Mono for ids, args, digests and terminals, Remix icons, one dot-plus-text
status treatment (`● running`, `● waiting`, `○ offline`), the landing's warm monochrome code theme for JSON, ruled
tables with the docs' density. Light, dark and system themes with the same 3-way control. The landing's hero
illustration is a Console run; the real Console must look like it.

Density is higher than the site: 13px base in tables and logs, 14px in prose. Every screen works at 390 px.

## 10. Tech stack

Versions are checked against npm on the day the build starts (`npm view`), never guessed.

| Layer | Choice | Why |
|---|---|---|
| Runtime | Node >= 22.13, ESM, TypeScript strict | FOUNDATIONS floor; `node:sqlite` unflagged |
| Server | Hono on `@hono/node-server`, `ws` for WebSockets | Fetch-native, so `app.fetch` mounts in any host; HITL's `webhooks()` is a Fetch handler too |
| Validation | zod; the daemon's zod schemas from `@viewportai/daemon/protocol` | One source for wire shapes |
| Storage | `node:sqlite`, WAL | Zero infrastructure |
| Secrets | `@napi-rs/keyring` (optional) for the identity key; AES-256-GCM via WebCrypto | Keychain when available |
| Daemon connections | `@viewportai/daemon/client` (`pair`, `connect`, RemoteSession) | Console implements no crypto |
| HITL | `@viewportai/hitl` (receipt chain, verify, stores, webhook signing) | Same formats, same verification |
| Evals | `@viewportai/evals-viewer` (and Evals' schemas for validation) | Section 7 |
| Web | React 19, Vite, TanStack Router (typed routes and search params for filters), TanStack Query, TanStack Virtual | Typed URLs for every filter; long lists |
| UI | Tailwind 3.4 with the landing's preset and `tokens.css`, Radix primitives, class-variance-authority, clsx, tailwind-merge, `@remixicon/react` | Identical to the landing |
| Terminal | `@xterm/xterm` with the fit addon; OSC 52 off; links need a click and show the full URL; verified to render under the CSP (`style-src 'self'`) | Real terminal rendering |
| Fonts | Inter and JetBrains Mono, self-hosted woff2 | Offline and private: no font CDN |
| Tests | vitest + coverage-v8; Playwright for end to end | FOUNDATIONS 10.3 |
| Lint/format | biome | FOUNDATIONS 10.3 |
| Packaging | npm `@viewportai/console` (server, CLI `viewport-console`, built web assets inside); container image | One install |

Why not Next (the landing's framework): Console is a local app served by its own server with a WebSocket and a
SQLite file; a static SPA plus Hono is smaller, has no server-rendering surface for agent output, and runs
anywhere Node runs. The visual layer is shared; the framework is not.

Shared UI: until a public `@viewportai/ui` exists (ROADMAP M0 mentions one), Console copies the landing's
`src/ui` (tokens, preset, button, panel, eyebrow, cn, code theme) into `packages/web/src/ui` and a
`make ui-sync` check diffs it against the landing. Owner decision: extracted after Console's first build (section 18).

## 11. Security model

Assets: control of agents on paired daemons (Console holds a controller key), the decisions it records, secrets
(relay tokens, HITL source secrets, the review signing key), and agent output (may contain user data).

**Trust boundary: the OS user.** Console's security boundary is the OS account it runs as. Anything running as
that account (including an agent the daemon supervises, if it runs as the same user) can read Console's home and
act as Console. Console cannot fix that from inside the same account; it can only say so, shrink what is on disk,
and make the safe deployment easy. Row 1 is therefore first.

| # | Threat | Mitigation |
|---|---|---|
| 1 | **A same-user agent takes over Console.** A prompt-injected agent with shell access, running as the same OS user, reads Console's identity and connects to every paired daemon as a controller (approving its own tool calls), or reads a token, or reads the daemon's owner token | Stated in docs and printed by `doctor` when Console and a daemon share a user. Identity key in the OS keychain when available, else encrypted under `VIEWPORT_CONSOLE_ENCRYPTION_KEY` when set. The CLI token has no `approve` scope, but it can mint a sign-in link (the local admin), so it is approve-equivalent and is not claimed as a protection (build amendment, review B1). Docs recommend agents under a separate OS user or in a container, or Console on another machine. The local token does not answer approvals unless `local_approvals: true` (wire 3.2). When the daemon enforces child isolation (`child_isolation: "home"`), children cannot read `~/.viewport` at all (wire 7); that sandbox is not implemented yet, so daemons report `"none"` today. Console never claims sandbox protection it did not observe: on `"none"`, `doctor`, the Daemons screen and the first-run notice say plainly that agents on that machine running as the same user can read the daemon's home and Console's key |
| 2 | **XSS through agent output.** Output, messages, tool args, names and eval trajectories are attacker-influenced. Script in the Console origin holds controller power | React only, no `dangerouslySetInnerHTML` (lint rule); markdown in messages rendered with raw HTML disabled; images never auto-load (shown as links); strict CSP: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`; `require-trusted-types-for 'script'`; results-dir files never served as HTML (7.2); terminal per 5.3 |
| 3 | **Approval spoofing in the UI.** Args crafted to look benign (bidi overrides, zero-width, look-alike names, huge payloads) | Full args always reachable; invisible characters rendered visibly; truncation labeled with the digest; large actions fetched in full and verified before they can be answered; policy reasons separated from agent text; daemon names always next to their fingerprint |
| 4 | **Stale or mismatched answers** | Digest check on submit; the digest travels to the source and the source re-checks it (HITL review `digest`, daemon `action_digest`); outbox with one message id per answer |
| 5 | **Cookie leakage to other loopback ports; CSRF** | No cookies in local mode (bearer token in `localStorage`, scoped to the exact origin); `Origin` and `Sec-Fetch-Site` checked; WebSocket by single-use ticket; JSON-only bodies |
| 6 | **DNS rebinding** against a loopback Console | `Host` must equal the configured host (`127.0.0.1:7071`, `localhost:7071` or `public_url`) |
| 7 | **Clickjacking** | `frame-ancestors 'none'` and `X-Frame-Options: DENY` |
| 8 | **Spoofed identity in proxy mode** | Proof required (Tailscale whois, Cloudflare Access JWT, or a proxy secret plus trusted CIDRs); 401 without it; docs bind `127.0.0.1` |
| 9 | **Forged or replayed HITL messages** | Signature over the raw body, 5 minute window, constant-time compare, message id dedupe (24 h), per-source rate limit, 1,000,000 byte cap; with `consoleChannel()`, reviews are Ed25519-signed by Console and `type`-checked (6.1). Unknown source id is 404 without a timing difference |
| 10 | **Leaked HITL approval links** | `links` dropped on ingest, never stored or rendered |
| 11 | **Malicious relay** | Cannot read or forge L3 (Noise, daemon key from the link); can drop or delay (shown as offline); `reject` frames are advisory and never destroy pairings |
| 12 | **Malicious or compromised paired daemon** | Its events are untrusted (rows 2, 3); per-daemon quotas (3.3); inbox grouped by source (6.4); its approvals affect only itself; its name is a label; Console never executes anything a daemon sends; `actor` sent to a daemon only when enabled for that daemon (W1) |
| 13 | **Stolen pair link** | Fragment only, stripped from history at once, `Referrer-Policy: no-referrer`, never logged; offers are single use and expire; failure message tells the operator to audit `viewport-daemon peers` |
| 14 | **Phishing pair link** (attacker's daemon) | Admin-only pairing behind a confirmation screen with fingerprint and targets; the attacker's daemon only gets to show Console sessions and approvals, which are untrusted (rows 2, 3) |
| 15 | **SSRF through link targets** | 4.2 guard: no link-local or metadata addresses, admin-initiated only, errors reduced, unpaired targets never retried |
| 16 | **Privilege confusion between users** | Effective permission = min(Console role, peer role); enforced per request, per subscription and per answer; token scopes |
| 17 | **Tampering with history** | Hash chain verified on every read; external anchors (8.1); claims in the UI match what was actually checked |
| 18 | **Secrets in logs, receipts and cache** | Silent logs by default; never args, input or tokens at info level; receipts store digests only; `redact` hook and `cache.output: false` for the event cache. The redactor covers every daemon payload Console stores or returns: events on every read path, and `SessionInfo` pending approval args (as their `approval_requested` event), attributes and errors, so inbox items, trajectories and live updates match the events (amendment 36) |
| 19 | **Path traversal through sources** | Only admins register paths; `realpath` confinement, allowlisted names, no dotfiles, no symlink escape (7.2, 8.2) |
| 20 | **Resource exhaustion** | Bounded queues (5.2), per-daemon quotas, small wire pages, request body limits, rate limits on login and hooks |

Fail closed: when Console cannot deliver an answer, nothing is assumed approved; the source's own timeout denies.

## 12. Console HTTP API (browser, CLI and `@viewportai/console/client`)

JSON, snake_case keys, errors `{ code, message, details? }` with codes `console.<reason>`. Versioned under
`/api/v1`. Full parameter names everywhere. Every list takes `tenant`; tenant-scoped principals get only their
tenants regardless of the parameter. Reads need `viewer` (token scope `read`); the bracket says what writes
need.

```
GET    /api/v1/me
POST   /api/v1/live/ticket                              -> { ticket } (single use, 30 s)
WS     /api/v1/live?ticket=                             (section 5.2)

GET    /api/v1/daemons
POST   /api/v1/daemons {link} | {local: true} [admin]   -> { daemon }   (pairing, section 4)
GET    /api/v1/daemons/:daemon_id
PATCH  /api/v1/daemons/:daemon_id {name} [admin]
DELETE /api/v1/daemons/:daemon_id [admin]

GET    /api/v1/sessions?daemon_id&status&before&limit
GET    /api/v1/daemons/:daemon_id/sessions/:session_id
GET    /api/v1/daemons/:daemon_id/sessions/:session_id/events?after_seq&limit
GET    /api/v1/daemons/:daemon_id/sessions/:session_id/trajectory
POST   /api/v1/daemons/:daemon_id/sessions [controller]  {runner, cwd, prompt?, command?, args?, name?, model?, terminal?, idempotency_key}
POST   /api/v1/daemons/:daemon_id/sessions/:session_id/{input,resize,interrupt,stop} [controller]

GET    /api/v1/inbox?status&source_id
GET    /api/v1/inbox/:key
POST   /api/v1/inbox/:key/answer [controller, scope approve]  {answer, digest, reason?, message?, edited_args?}

GET    /api/v1/sources?kind
POST   /api/v1/sources [admin]   {kind: "evals", dir, name?} | {kind: "receipts", path | store, name?, anchor?} | {kind: "hitl", name, reply_url?}
                                 | {kind: "hitl_store", dsn | path, name?} | {kind: "trajectories", dsn | dir, name?}
                                 -> { source, console_url? }   (hitl: VIEWPORT_HITL_CONSOLE_URL, shown once)
DELETE /api/v1/sources/:source_id [admin]
POST   /api/v1/sources/:source_id/rotate-secret [admin]
GET    /api/v1/sources/:source_id/files/<path>          (evals: static results files, 7.2)
GET    /api/v1/runs?source_id&tenant&status&before&limit
GET    /api/v1/runs/:source_id/:trajectory_id           (stitched trajectory, episodes, 5.5)
GET    /api/v1/sources/:source_id/approvals?tenant&status&before&limit   (hitl_store)
GET    /api/v1/sources/:source_id/receipts?kind&approval_id&by&after_seq&limit
GET    /api/v1/sources/:source_id/verify

GET    /api/v1/tokens            POST /api/v1/tokens {name, scopes} [admin]      DELETE /api/v1/tokens/:name [admin]
GET    /api/v1/users             PUT  /api/v1/users/:id {role} [admin]

POST   /hooks/hitl/:source_id                           (signed; no session auth)
GET    /hooks/hitl/:source_id/approvals/:approval_id    (signed; status pull for the gate, H7)
GET    /health
```

Console's own chain is the source id `console` in the receipts routes. The client fills `digest` from the item;
callers never pass it.

CLI, mirroring the daemon's verbs:

```
viewport-console                    # = serve: foreground, opens the browser, pairs the local daemon, adds default sources
viewport-console serve              # foreground (containers use this)
viewport-console up | down | logs   # background service, like viewport-daemon up/down (O5)
viewport-console open               # new sign-in link
viewport-console pair [<link>]      # no argument: the local daemon
viewport-console daemons [rm <id>]
viewport-console sources [add evals <dir> | add receipts <path> | add hitl --name <n> [--reply-url <u>] | rm <id>]
viewport-console tokens [add <name> --scopes read,control | rm <name>]
viewport-console receipts [verify | anchor]
viewport-console identity [rotate]
viewport-console doctor
```

## 13. Repo layout and module map

TypeScript-only layout (FOUNDATIONS 10.1), pnpm workspace, one published package:

```
console/
  README.md LICENSE CHANGELOG.md CONTRIBUTING.md SECURITY.md CODE_OF_CONDUCT.md DESIGN.md Makefile
  package.json (private root)  pnpm-workspace.yaml  biome.json  .github/
  packages/
    console/                  npm @viewportai/console (bin viewport-console)
      src/
        index.ts              createConsole, types
        client/               connect(): browser-safe typed client (web, CLI, examples, scripts)
        server/               Hono app, security headers, auth middleware, live gateway
        auth/                 local sign-in, proxy proofs (tailscale, cloudflare-access, header), tokens, roles
        daemons/              DaemonHub, DaemonConnection, pairing (link, local), SSRF guard
        cache/                presence-based event cache (shared with the web client)
        inbox/                Inbox, item model, outbox, daemon + hitl adapters
        sources/              registry; hitl hooks; evals static serving; receipt sources
        receipts/             Console chain (SQLite ReceiptStore), anchors, verify
        store/                node:sqlite schema, migrations, home lock, secret encryption, keychain
        cli/                  serve, up, down, logs, open, pair, daemons, sources, tokens, receipts, identity, doctor
        testing/              createTestConsole, vitest matchers (testing/vitest)
    web/                      private: React SPA, built into packages/console/dist/web
      src/ui/                 synced from landing (section 10)
      src/routes/ src/features/{inbox,sessions,evals,receipts,daemons,settings,pair}/
  examples/ts/<name>/main.ts
  docs/
  docker/Dockerfile
```

Depends on: `@viewportai/daemon` (client, protocol, testing), `@viewportai/hitl`, `@viewportai/evals-viewer`,
`@viewportai/core` (JCS digest). Linked by local path until published (FOUNDATIONS 10.1). Package metadata and
SECURITY.md use the shared template and `hello@getviewport.com`.

## 14. Examples and docs (the workspace convention in `_work/leads-brief.md`)

Every example is end to end, keyless, runs in `make examples` and CI, and asserts its outcome (exit non-zero on
failure). In-process daemons use `@viewportai/daemon/testing` (`createTestSupervisor`, `fakeRunner`, the
in-process relay stand-in); HITL uses its memory store and fakes; clocks are fake where waiting matters. Regions
are marked `// #region <name>` for docs includes.

| Example (`examples/ts/<name>/main.ts`) | What it proves |
|---|---|
| `pair-local-daemon` | A self-hosted Console in process, a local daemon on an ephemeral port, the local pairing flow, a `fakeRunner` session streamed through Console's live API |
| `pair-through-relay` | A daemon registered on the in-process relay (`createTestRelay`, daemon `2a5bbad`), a pairing link redeemed by Console, fingerprints printed, a session streamed over the relay |
| `answer-daemon-approval` | A `fakeRunner` step that asks for approval; it appears in the inbox; approved through the client; the session continues; Console's chain verifies |
| `answer-hitl-approval` | A HITL Gate with a channel pointed at Console; a gated tool call waits; answered in Console; the gate executes with the bound args; both chains verify |
| `browse-eval-run` | `runCases` with a scripted fake agent writes a results dir; registered as a source; the run, a failing case's invariants and world diff read through Console's API |
| `browse-durable-run` | A run written as two episodes in two processes to a JSONL trajectory store, with a suspend on an approval between them; read back stitched through Console's API |
| `verify-receipts` | Register a HITL receipts file, verify, tamper one byte in a copy, see the break at the right seq |

Docs MDX (`docs/`) pulls regions from those files with `<include>`; no fenced ts blocks (`make docs` enforces it):

```
docs/meta.json
docs/index.mdx                 what it is, status label, 30-second run
docs/quickstart.mdx            run, pair, see a session, answer an approval
docs/concepts/architecture.mdx docs/concepts/pairing.mdx docs/concepts/inbox.mdx docs/concepts/security.mdx
docs/guides/relay.mdx          docs/guides/hitl.mdx       docs/guides/evals.mdx
docs/guides/self-host-docker.mdx  docs/guides/proxy-auth.mdx (Tailscale Serve, Cloudflare Access, a header proxy)
docs/reference/cli.mdx         docs/reference/config.mdx  docs/reference/http-api.mdx
```

`docs/concepts/security.mdx` leads with the OS-user trust boundary (section 11 row 1).

## 15. Requests

### 15.1 Wire contract (`viewport.daemon/v1`): adopted at `557c845`

All requests were adopted by the daemon lead; Console is designed against the result. The contract is not closed
until its crypto review passes.

| # | Request | Outcome in the wire |
|---|---|---|
| W1 | `actor` on `approval.respond`, echoed on `approval_resolved` | Adopted (3.8 item 8): recorded, not verified; `resolved_by` stays the authenticated identity |
| W1b | Dedupe by presence; resume from the lowest unfilled seq | Adopted (3.5) |
| W2 | `reason`, `requested_at` on `pending_approvals` | Adopted (`PendingApproval`, 3.6) |
| W2b | Byte budgets and large approvals | Adapted: `more` on `sessions.list` and `session.events`; only `action.args` over 16 KiB is truncated (`args: {}`, `args_truncated`); `approval.get` returns the JCS action in 32 KiB `chunk_b64` pieces |
| W3 | `capabilities.updated_input` | Adopted |
| W4 | `peer.leave` | Adopted (viewer and up) |
| W5 | Pending iff `waiting_approval`, plus a filter | Adopted: invariant stated, `sessions.list { pending_approvals: true }` |
| W6 | `pair --confirm` timing | Adopted: first request held, 120 s, `daemon.pair_not_confirmed` |
| W7 | `action_digest` on `approval.respond` | Adapted: one digest, `"sha256:" + hex(SHA-256(JCS(action)))`, required on `approval_requested` and `pending_approvals`; mismatch is `daemon.approval_action_mismatch`, approval stays open |
| W8 | `last_seq` monotone | Adopted (3.6) |
| W9 | Children cannot read `~/.viewport` | Adopted and fail closed: `child_isolation: "home"` by default, runners unavailable without a sandbox unless `"none"`; `hello` reports it |
| W10 | Local token does not answer approvals | Adopted: `local_approvals: false` by default |
| W11 | `pair.offer` probes over the local socket | Adopted: same probes, 3 s budget; `local_pairing: false` switch |
| W12 | `tenant` on sessions | Adopted, plus `session.start.resume` for continuing interrupted sessions |

### 15.2 Daemon CLI and client library (`@viewportai/daemon`, not wire): accepted at `557c845`

All accepted by the daemon lead (daemon DESIGN.md 3.3). C2 shipped as `parsePairLink`; C1, C3, C4 and D1 are open
build items in the daemon, scheduled after direct pairing and the relay. Console's build does not wait for them:

| # | Item | Until it lands, Console uses |
|---|---|---|
| C1 | `pair()` and `connect()` take an explicit `identity` and a `PairedDaemonStore`, Node-safe without `~/.viewport/viewer/` | `daemons/client-adapter.ts`: one `DaemonClientAdapter` interface (`pair`, `connect`, `parsePairLink`, `state$`) implemented over the daemon client as it is; the adapter supplies Console's identity and store. Swapped for the native options when C1 lands, no caller changes |
| C2 | `parsePairLink(link)` and `fingerprint()` exported | Shipped |
| C3 | `toTrajectory` from a browser-safe subpath | `trajectory/to-trajectory.ts`: a copy behind a `TrajectoryBuilder` interface, pinned by a test that compares it with the daemon's `toTrajectory` on the daemon's fixtures in Node; deleted when C3 lands |
| C4 | Connection-state hooks and an abortable per-target pairing attempt | The same adapter derives states from socket events and `reject` codes, and aborts by closing the socket; replaced by the hooks when C4 lands |
| D1 | `viewport-daemon pair --console <url>` | Landed (daemon d0bc8a6) |

### 15.3 HITL (for the HITL lead)

- H1: an additive receipt kind `operator_action` (`{ action, target, by }`) so Console's control actions and
  undelivered answers share the chain format. Fallback: a `console/audit/v1` chain with identical canonical rules.
- H2: read-only opening of `sqlite(path)` and `postgres(dsn)` receipt stores (no migrations, no writes), and a paged
  `read({ fromSeq, limit })`.
- H3: export the Standard Webhooks sign and verify helpers from a public subpath.
- H4: `@viewportai/hitl/console`: `consoleChannel()` configured by one env var (`VIEWPORT_HITL_CONSOLE_URL`), and
  the default approver routes to it when no approvers are named.
- H5: in that channel, reviews are verified with Console's Ed25519 public key (not the delivery secret), `by` is
  forced into the `console:` namespace, and every message carries a checked `type`. More generally, the `webhook`
  receiver should namespace `by` and support separate secrets per direction.
- H6: `ApprovalRequest.redacted: boolean`, so channels know args were redacted (or support edits as a patch).
- H7: status pull in both directions for the console channel (the gate asks Console, Console asks the gate), since
  `approval.decided` callbacks are sent once with no retry.

- H8: tenant filters on store reads (`list({ tenant })`, receipts per tenant chain) for the read-only store source.

### 15.4 Core and Evals (from Harrison's feedback)

- K1: a `TrajectoryStore` reader interface in core (list, get with segments, events), with JSONL-directory and
  Postgres readers matching the persisting sink of Harrison CR-CORE-1.
- K2: `tenant` on trajectories and events (Harrison CR-CORE-3).
- K3: `suspend` and `resume` event types (Harrison CR-CORE-2) and an `episode_id` attribute convention.
- E1: optional `tenant` in `evals/run/v1`.

### 15.5 FOUNDATIONS (for the packages lead)

- F2: endorse Harrison's proposal to make durable execution and multi-tenancy design constraints; Console is
  designed for both (3.6, 5.5).
- F1: section 7 allows a service-style config file (`console.yaml` in the service's home) for apps that are not
  configured per project.

## 16. Testing

- Unit: auth (each proxy proof), roles and scopes, item model, digest checks, outbox retries, presence-based cache
  (holes, compaction, reordering), backpressure, receipts and anchors.
- Tenancy: a tenant-scoped user never sees another tenant's sessions, approvals, runs, eval runs or receipts through
  any route, filter or live topic (one table-driven test over every endpoint).
- Stitching: a run written as segments by two processes with a crash and a replay renders as one run with no
  duplicate events and its suspend gap collapsed.
- Integration (no keys, no network): real `@viewportai/daemon` supervisor and server in process, the in-process
  relay stand-in, a real HITL Gate with memory store, a real results dir from Evals' fixtures.
- Adversarial tests: forged and replayed webhooks, a review signed with the delivery secret (refused with
  `consoleChannel`), `Origin` and `Host` mismatches, proxy header without proof, a `reject` frame injected by the
  relay stand-in, an approval answered twice by two users, a lagged stream with interleaved non-output events, a
  slow browser consumer, SSRF targets in links, symlinks and dotfiles in a results dir, XSS payloads in every
  rendered field (Playwright asserts no script runs and the CSP holds), terminal query replies never reaching
  `session.input`.
- End to end: Playwright against the built server, one final screenshot set at 1440, 1024 and 390, light and dark.

Test helpers, subpath `@viewportai/console/testing` (matchers in `/testing/vitest`, following the daemon):

```ts
await using tc = await createTestConsole();             // in-memory SQLite, FakeClock, no ports
const daemon = await tc.pairDaemon(createTestSupervisor({
  runners: [fakeRunner("agent", [callTool("Bash", { command: "ls" }, { approval: true }), exit(0)])],
}));
const gate = tc.gate({ policies: "policies/" });         // a real HITL Gate wired to tc in memory
const dana = tc.as("dana", "controller");                // a client signed in as a user
await daemon.start("agent", {});
await expect(tc.inbox).toHaveItem({ action: { tool_name: "Bash" } });
await (await dana.inbox.first()).approve();
await expect(tc.receipts).toHaveReceipt("approval_decided", { status: "approved" });
```

## 17. Out of scope for v1

Passkey users (planned), PAKE short codes (wire v1 has none), uploading eval results over HTTP (register a dir
instead), multi-Console federation, mobile apps, starting eval runs from Console, editing HITL policies, sending
`env` from the UI, Gateway and Plan screens (deferred by the owner), hosted anything.

## 18. Decided by the owner (2026-11-25)

- The same-OS-user trust boundary (section 11 row 1) is accepted as documented, with its mitigations (keychain or
  encrypted identity, a CLI token without `approve`, the `doctor` warning, separate-user guidance). Daemon W9 and
  W10 are in the wire review.
- F1 approved: FOUNDATIONS section 7 allows a service config file in the service's home (`console.yaml`).
- Remote access in v1 goes through identity-proving proxies only (3.5); passkeys later.
- The landing's `src/ui` is extracted into a public `@viewportai/ui` after Console's first build, with the site
  lead. Until then Console copies and diff-checks it (section 10).
- Auto-pairing the local daemon on first run is on by default, with a clear first-run notice (what was paired, the
  fingerprint, how to undo) and an off switch (`--no-pair`, `auto_pair: false`).
- FOUNDATIONS 12.1 (durable execution) and 12.2 (multi-tenancy) are binding: sections 3.7 and 3.8.

## 19. Open questions (for the owner or the packages lead)

- O3: Container image name and registry (`ghcr.io/viewportai/console`); publishing needs the owner's yes.
- O4: Default retention (sessions 30 days, inbox 90 days, receipts forever): fine?
- O5: Keep both `serve` (foreground, the default) and `up`/`down` (background service like the daemon), or only
  `serve` in v1?
- O6: Tenancy in v1 is tenant-scoped views and permissions inside one operator's install (3.6). Hosting mutually
  hostile organizations on one Console (Harrison as a SaaS showing each customer their slice) needs per-tenant
  isolation of secrets and connections: a later design, if wanted.

## Review log

**api-designer pass (2026-11-25).** Adopted: one-command first run (bare `npx @viewportai/console`, opens the
browser, pairs the local daemon, registers default sources; each skippable); one-env-var HITL setup through a
`consoleChannel()` preset (H4); `approve | deny` everywhere with HITL's Approval statuses plus a separate `delivery`
state; the item nests the wire's `action` and uses `actor`; roles `viewer | controller | admin` to match the
daemon; "Link" renamed Connection; HTTP API unified under `/api/v1/sources` with full parameter names, `POST
/daemons` for pairing, secret rotation, removable sources; `app` instead of a name that shadows `console`;
`createConsole()` with no arguments; `connect()` client with `item.approve()`; declarative provisioning in
`console.yaml` (F1); `VIEWPORT_CONSOLE_ENCRYPTION_KEY`; `serve` vs `up`/`down` mirrors the daemon; `pair --console`
filed as D1; specified test helpers and matchers. Not adopted: local auto-registration of a HITL source by reading
Console's home from the gated app (it would hand the gated app admin power over Console); the gate uses the one
env var instead.

**adversarial review (2026-11-25).** Blocker B1 (same-user agent takes over Console): stated as the trust boundary,
keychain or encrypted identity, CLI token without `approve`, `doctor` warning, deployment guidance, daemon requests
W9 and W10. High: H1 forgeable HITL `by` (limitation stated for the plain webhook path; Ed25519-signed reviews and
namespaced `by` in the console channel, H5); H2 approval links leaking to viewers (dropped on ingest); H3 cookies
leaking to other loopback ports (no cookies in local mode); H4 spoofable proxy header (proof required, docs bind
loopback); H5 cache losing lagged output (presence-based cache, W1b); H6 the 60 KiB limit (small pages, oversized
approvals fail closed, W2b); H7 stale evals section and traversal (Console's own serving rules, 7.2). Medium: M1
edits over redacted args (no edit when redacted, H6); M2 quorum, per-approver deliveries, missed callbacks, stuck
`answering` (approver in the key, `progress`, status pull H7, durable outbox); M3 retries reuse bytes and id, `type`
checks; M4 wrong reply URL and the missing `pair --console` flag (fixed, D1); M5 SSRF guard; M6 per-daemon quotas
and grouped inbox; M7 anchoring and honest verification claims, undelivered entries, surrogate validation, copied
`args_digest`; M8 ambiguous pairing outcome and target racing; M9 named, scoped tokens; M10 `redact` hook and
`cache.output: false`. Low: terminal query replies not forwarded; `last_seq` ordering (W8); `--token-file` removed;
hook body cap raised to the gate's 1,000,000 bytes; `actor` opt-in per daemon. Wire requests WR1 to WR6 merged into
15.1 (W1b, W2b, W7, W8, W9 and W10, W11).

**Harrison feedback (2026-11-25, CR-CONSOLE-1 and the FOUNDATIONS proposals).** Added: tenant dimension on every
record with tenant-scoped principals (3.6); read-only trajectory store and HITL store sources with read-only
database roles and tenant filters (5.5, 6.1); stitched multi-episode runs with suspend gaps and process boundaries
(5.5), rendered by the shared timeline; requests W12, H8, K1 to K3, E1, F2. Gateway and Plan stay out (deferred).

**Wire contract update (2026-11-25, daemon `557c845`).** The daemon adopted W1 to W12 (W2b and W7 adapted, C2 as
`parsePairLink`). Updated: local pairing checks `k` against the local `hello` and handles `local_pairing: false`
(4.5); `--confirm` waiting and `pair_not_confirmed` (4.4); paging on `more` and the pending filter (5.1); continue an
interrupted session with `resume` (5.4); daemon approvals use the wire's `action_digest`, send it back, fetch large
actions with `approval.get` and verify them (6.1 to 6.4); `peer.leave` on remove (4.7); `child_isolation` warnings
(11 row 1); tenant from `SessionInfo.tenant` (3.6).

**Owner decision (2026-11-25): child isolation not yet implemented.** The daemon refuses `childIsolation: "home"` and
reports `"none"` until the sandbox ships (v1, macOS and Linux). Docs phrase protection conditionally ("when the
daemon enforces child isolation"); `doctor` and the UI warn on `"none"`.

**Wire contract closed (2026-11-25, daemon `47c6695`).** Local path is a Unix socket (4.5); Console's home sits on
the daemon sandbox's deny list (3.3); answers always carry `action_digest` and retries resend identical fields
(6.1); rejects and close reasons arrive as `channel.rejected` and are never authoritative (4.6); names validated
with `PeerName`; fingerprints in groups of 4 (4.4).

**Build note: daemon network side not built yet.** At `47c6695` the daemon's `serve()`, viewer client, relay
client and in-process relay are open build items. Console reaches daemons through a `DaemonTransport` interface at
the L3 level (the 15.2 adapter, widened): `inProcessDaemon(supervisor)` now (the real Supervisor, every message
validated with the daemon's zod schemas), the daemon's own client over Direct and Relay when it lands. Network
pairing (the handshake) and the `pair-through-relay` example wait for it; everything else runs end to end.

## Build amendments

Shapes the backend build (packages/console) found better than, or needed beyond, the text above. Each has its
reason.

1. **Two `DaemonNetwork` implementations behind one `DaemonTransport`.** `clientNetwork()` is the daemon's own
   client (Direct and Relay through `defaultTransports` order, direct with a 3 s budget aborted before relay, the
   local Unix socket for 4.5) with Console's `daemons` table as its `PairedDaemonStore` (C1). `inProcessDaemon()`
   stays for tests and examples. `describeDaemonTransport` runs the same 14 cases against in-process, Direct and
   Relay. Reason: the daemon client landed during the build (`f439ac7` to `2a5bbad`), so the 15.2 adapter became a
   plain seam.
2. **Routes added to section 12:** `POST /api/v1/login {token}` (the local exchange of 3.5 needs a route; it
   requires Console's `Origin`), `POST /api/v1/logout`, `POST /api/v1/login/links` (admin; `viewport-console open`
   against a running server), `POST /api/v1/daemons/preview {link}` (the confirmation data of 4.4, computed on the
   server so the browser needs no key code), `POST /api/v1/receipts/anchor` (admin; 8.1), `GET /api/v1/identity`,
   `GET /api/v1/doctor` (admin). Reason: each is a step the design describes without naming its endpoint.
3. **HITL sources speak HITL's console channel by default** (H4, H5, H7 landed at hitl c89fa4b). `POST /sources
   {kind: hitl}` returns the single `VIEWPORT_HITL_CONSOLE_URL` (`<scheme>://<source_id>:<delivery_secret>@<host>?k=
   <whpk_ public key>`). Deliveries are HMAC-verified; reviews are `{ type: "approval.review" }` signed with
   Console's Ed25519 review key (sealed in the database under the encryption key, never shown); the gate's status
   pull is HMAC-checked and answered Ed25519-signed with the reviews Console holds; Console pulls each pending
   item's status from the gate every minute. `protocol: "webhook"` keeps HITL's plain webhook channel as the
   fallback and returns `webhook: { url, secret }` instead.
4. **Receipts are per-tenant chains.** Console's own store keeps one hash chain per tenant plus the default chain,
   on HITL's `ReceiptStore` interface (`head(chain)`, `read({ chain })`, `chains()`), and external JSONL files are
   read the same way. `GET .../verify` verifies every visible chain and returns `chains[]`; `?tenant=` narrows it.
   Control actions use HITL's `operatorAction` (H1 landed). Every Console entry carries `op_id` for 3.7. Reason:
   HITL shipped per-tenant chains (CR-HITL-6) during the build and 3.8 asks for separately verified chains.
5. **Live WebSocket: `Origin` is checked when present, not required.** The single-use ticket, minted with a bearer
   token, authenticates the upgrade. Reason: `connect()` from Node scripts (1.4 `inbox.watch()`) sends no `Origin`,
   and the ticket already defeats cross-site use.
6. **Proxy identities without a user record get 403** unless `auth.default_role` is set. Reason: the design names
   users explicitly (3.3 `users:`); silently admitting any proven identity would widen access by default.
7. **HITL edits use H6's `redacted`:** `can_edit` is `edits && redacted === false`; a gate that omits the flag gets
   no edits, because an edit replaces the whole args.
8. **HITL answer retries keep the body bytes and the message id; the signature is made per attempt.** Standard
   Webhooks signs the timestamp, which must sit inside the gate's 5 minute window, so a retry after 5 minutes with
   the first signature would be refused. The gate dedupes by `webhook-id`, which is unchanged.
9. **Inbox item extras:** `answerable` and `blocked { code: loading | digest_mismatch | no_reply_channel |
   action_changed }` make "cannot be answered now" explicit (6.4), `args_fetched` marks a verified full action,
   `decision.actor` keeps the daemon's echoed claim apart from `decision.by`.
10. **SessionInfo is a summary (wire 3.6 "Size", daemon `01e0083`).** When `pending_approvals_count` exceeds the
    entries shown, the inbox collects every open approval from `approval_requested` minus `approval_resolved`
    events; any `args_truncated` entry goes through `approval.get` before it can be answered.
11. **Outbox expiry uses the daemon's clock**, corrected by the skew measured with `ping` (4.6), so a skewed host
    neither drops a valid answer nor sends an expired one.
12. **SSRF guard per target, right before dialing it.** An unresolvable or forbidden relay URL no longer blocks a
    good direct target in the same link (4.2).
13. **Session control dedupes `request_id` per principal for 10 minutes** (3.7) and the API refuses `env` on start
    (5.4). `identity rotate` stays manual in v1: the CLI explains instead of rotating (4.1).
14. **Tests share one clock.** `createTestConsole()` exposes `tc.clock`; a test supervisor that must time out with
    it is created with `createTestSupervisor({ clock: tc.clock })`. Reason: two FakeClocks would never agree.
15. **Coverage gate:** lines, statements and functions 90%, branches 85%. The branch gate was lowered to 75% in
    the first backend pass and restored to 85% with tests for the remaining outcome paths (daemon and HITL answer
    outcomes, status pulls, owner and fault paths of `inProcessDaemon`, CLI output modes, live topic scoping).
16. **Dependencies:** `@viewportai/core`, `hitl` and `daemon` are declared by version with pnpm workspace overrides
    to the sibling checkouts, as HITL does, so `publint` passes and release tooling has nothing to rewrite.

17. **`console.not_supported` (HTTP 501) says what is unsupported and what to use instead,** in words the web UI
    shows verbatim. In v1 one source hits it: a `trajectories` source with a Postgres `dsn` ("Postgres trajectory
    stores are not supported in Console v1 (the Postgres store lives outside core). Point Console at a JSONL
    trajectory store directory instead"). A HITL Postgres store without the optional `pg` package says to install
    it or use the SQLite file. HITL SQLite and Postgres stores themselves are supported (H2, read-only, tenant
    filters H8), for `hitl_store` sources and for `receipts` sources registered with `store`.
18. **Runs read through core's store** (`@viewportai/core/store`, K1 to K3): `jsonl(dir)` and `readTrajectory`
    stitch segments and episodes; `GET /runs/:source/:id` returns the summary plus core's stitched `trajectory/v1`
    (episode bands, recovery labels and suspend gaps from its `attributes`). Console keeps no stitching of its own.
19. **One answer per person per HITL approval** (hitl 2dacaa5 counts a person once): after a principal answers one
    approver's delivery, the other deliveries of that approval show `blocked.code: "answered_by_you"` for that
    principal and refuse an answer. A gate rejection that says nothing about the decision
    (`hitl.identity_unavailable`) is shown in plain words and may be answered again.
20. **Daemon connections:** at most 8 requests in flight per daemon (the daemon stops reading at 32); a request
    with no result in 30 s closes the channel, which reconnects; a channel opened by pairing reopens in session mode.

21. **Future work: the daemon's pairing watch over the local socket** (wire 9, daemon 756d873: `pair.offer` with
    `watch` and `confirm`, and `pair.pending`, `pair.confirm`, `pair.paired`). Console's local flow already learns
    the role from the handshake and checks the key against `hello`, so it does not use them yet. They would let
    Console show the daemon's own "Paired with <name> (<role>)" line and drive `--confirm` from the Console UI.

22. **Client additions for the web UI** (`src/client`, tested in `test/client-web.test.ts`): `ConsoleClient.signIn(url,
    token)` and `logout()` (the 3.5 exchange had no client call), `inbox.query()` returning counts and per-daemon
    clock skew with the items, `inbox.bind(item)` for items that arrive over the live socket, `sources.approvals()`
    for `hitl_store` sources, typed `daemons.preview`, `runs`, `tokens`, `users` and `verify` (types re-exported from
    the server modules), and topic-aware routing in `live()` (a push reaches only subscriptions of its topic) with an
    `onClose` callback so the UI reconnects.
23. **xterm under `style-src 'self'`.** xterm 6 writes CSS into `<style>` elements it creates, and Chrome checks a
    connected `<style>` against the CSP even while it is empty. `lib/csp-styles.ts` keeps style elements created by
    the bundle detached and routes their text into constructable stylesheets (`adoptedStyleSheets`, CSSOM, allowed by
    the CSP). Playwright asserts no violation on the terminal view. Links in terminal output are plain text (no link
    provider is loaded), stricter than "links need a click".
24. **Terminal input has two guards** (5.3): a gesture gate (keydown, paste, beforeinput, input and compositionend,
    caught in the capture phase on the terminal's host so they run before xterm emits `onData`) and a reply filter
    (DA, CPR, DSR, DECRQM, window reports, focus reports, OSC and DCS replies). Mouse reports (`onBinary`) are never
    forwarded. The remote pty is resized only once a controller types, so a viewer's window never resizes it.
25. **Agent text uses a small in-house renderer**, not a markdown library: paragraphs, lists, headings, code fences,
    inline code and bold become React elements, so raw HTML cannot render by construction; link syntax stays text and
    image syntax shows as `[image: ...]`.
26. **Modals are native `<dialog>` and menus are Radix with `modal={false}`.** Radix's modal scroll lock writes a
    `<style>` tag, which the CSP refuses.
27. **Inbox keys:** `a` or `d` arms an answer and `Enter` sends it (a single key never answers); a click on Approve or
    Deny answers directly. Approve-and-next is on by default, remembered per browser.
28. **`--confirm` pairing:** the link says nothing about `--confirm`, so the admin turns on per-group checkboxes ("the
    daemon was started with --confirm"), and Pair stays disabled until every group is checked. The browser cannot
    see message 2, so "Waiting for the operator to confirm on the daemon" shows after 3 s of the pair request, with
    the 120 s budget.
29. **Pair links never enter the URL bar from Console:** "Paste link" hands the fragment to `/pair` in memory, and a
    fragment arriving by `hashchange` (a link opened in a tab already on `/pair` or `/login`) is captured and
    stripped like one present at load.
30. **Receipts:** Export downloads the whole selected chain (a chain verifies only whole), not the filtered view.
    Entry routes take `?chain=` because seqs restart per tenant chain.
31. **Tenant switcher:** no endpoint lists tenants, so it offers a scoped principal's tenants, or for unscoped users
    the tenants seen in the inbox and sessions plus free entry.
32. **Web coverage** measures the UI's state logic (lib, models, session stream, terminal gate, text rendering):
    lines 90%, branches 85%. Screens are covered end to end by Playwright against the built server.
33. **Session default view** is also Terminal when a session wrote output and no structured events, whatever the
    runner reports.
34. **Redacted values** (HITL's marker `[redacted <alg>:<hex>]`, currently `hmac`) render as they arrive, in a
    dashed "redacted" treatment only when the item says the gate redacted it (`redacted: true`), so an agent cannot
    make a real value look redacted; Edit says why it is not offered when the gate redacted anything.
35. **Paging and limits in the UI:** Inbox Recent and Receipts load further pages with the server's `next` cursor
    (`after`); an item restricted by the gate (`answers`, for example deny-only) shows only the allowed buttons and
    says why; a `console.rate_limited` 429 shows a calm "Console is busy" state and retries with backoff.

36. **Final adversarial review fixes** (each with a regression test in `test/review-*.test.ts` or the suite it
    touches):
    - B1: a token never gets a scope its creator lacks; sign-in links need `approve` or the CLI's own token, which
      is therefore approve-equivalent (11 row 1 no longer claims it as a protection).
    - H1: tenant-scoped principals cannot administer Console (users, tokens, sources, doctor, identity, pairing).
    - H2: a failed re-pair never deletes or replaces an existing pairing.
    - H3: every daemon event passes the redactor on every read path, cached or read through. `SessionInfo` too
      (re-review M-A): each pending approval's args go through the same redactor as its `approval_requested`
      event before Console stores them, so `/sessions`, live `session.updated`, trajectories and daemon inbox items
      never show a value the events redact; attributes and the error message take the built-in redaction. Approvers
      see the same redacted args (an item is `redacted: true`, without Edit); the digest stays the daemon's
      `action_digest` over the real action, so binding is unchanged. Showing an approver an unredacted value is the
      `redact` hook's policy, not a viewer leak.
    - M1: every route needs `read` except `/me` and `/logout`; tickets too.
    - M2: `DELETE /users/:id`, `POST /auth/revoke-sessions`, a 30-day absolute session lifetime, `console.yaml`
      users pruned on start, live sockets re-check their principal every 30 s and on every credential change.
    - M3: a priority lane (4) per daemon for answers and control beside the 8 for reads; one HTTP request pulls at
      most 20 daemon pages; at most 4 concurrent daemon reads per principal (429 `console.rate_limited`).
    - M4: control request ids recorded pending before sending (3.7). Only a definite "nothing happened" (the
      daemon's error answer, a request refused before sending) frees the id; any other failure after sending,
      `console.internal` included, records it unknown (re-review L-C).
    - M5: the review key lives in the keychain when there is one, else sealed; HITL store DSNs are sealed and shown
      without credentials; plaintext secrets are re-sealed on start once a key is set; `secrets_encrypted` is true
      only when nothing is plaintext, and `doctor` lists what is.
    - M6: inbox tenant scope, tenant filter, paging (`after`, `next`) and counts run in SQL.
    - M7: `console.lock` is a SQLite file held in an exclusive transaction: the OS releases it when the process
      dies, so a crash never blocks the next start.
    - LOW: SSRF also refuses `0.0.0.0/8`, `100.100.100.200` and NAT64 (`64:ff9b::/96`) forms; the dialer resolves
      again after the check, so DNS rebinding between the two is a documented residual risk (pairing stays
      admin-only with fingerprints). Status pulls sign `GET approvals/<id>` in both protocols. HITL's allowed
      `answers` are kept and enforced. Delivered tenants follow the tenant regex (never `""`). Receipts page across
      chains with a per-chain cursor. `up` never writes a sign-in link to `console.log`. Sign-in attempts are
      limited to 10 failures a minute per peer; past it failures answer 429, but a valid link always signs in, so
      a local process cannot lock the owner out (re-review L-D). `approval.get` is capped at 8 MiB and 512 chunks. Cloudflare Access tokens
      must be RS256 with `exp` and `email`. Docs warn against `default_role` in Tailscale mode.
    - Re-review: a role is granted only by someone holding all its scopes (H-A; `console.yaml` is the operator's
      own file and exempt). An ambiguous re-pair is verified in session mode against the link's targets and keeps
      the old record unless that proves the new one (L-A). Only unscoped admins see source config (L-B). A live
      proxy user with no user entry re-derives the default role on every re-check (L-E). SSRF also refuses
      IPv4-compatible `::a.b.c.d` and 6to4 `2002::/16` forms by their embedded address, and all of local-use NAT64
      `64:ff9b:1::/48` (L-F).

## Build status

- [x] Repository created (local, Apache-2.0, no remote), SECURITY.md from the shared template
- [x] DESIGN.md
- [x] Evals viewer split agreed with the Evals lead (section 7; mirrored in evals/DESIGN.md 20.7 and 20.10)
- [x] api-designer review, findings applied
- [x] Adversarial review, findings applied
- [x] Wire requests W1 to W12 adopted by the daemon (`557c845`); design updated against it
- [x] Client requests C1 to C4 and D1 accepted by the daemon (C2 shipped); Console builds on adapters until the rest land (15.2)
- [x] HITL requests H1 to H8 answered by the HITL lead and adopted (console channel, read-only stores, redacted,
      status pull both ways, per-tenant chains)
- [x] Build, backend slice (packages/console, `make check` green, 149 tests; lines 95.7%, branches 85.5%):
  - [x] Scaffold: pnpm workspace, strict tsconfig, biome, Makefile, tsup subpaths `.`, `./client`, `./testing`,
        `./testing/vitest`, bin `viewport-console`, hygiene files, CI workflows (CI layout)
  - [x] Store: node:sqlite WAL, migrations, home rules and lock, sealed secrets, identity (keychain or identity.json)
  - [x] Auth: local sign-in, bearer sessions, tickets, Origin/Host/Sec-Fetch-Site, tailscale, cloudflare-access,
        header proofs, named scoped tokens, roles, tenant scope
  - [x] DaemonTransport, inProcessDaemon, clientNetwork (Direct, Relay, local socket), contract suite on all three
  - [x] DaemonHub: presence cache, on-demand subscriptions with linger, lag and hole fill, compaction, quotas, redact
  - [x] Pairing flows A to C, SSRF guard, ambiguous outcome resume, unpair with peer.leave
  - [x] Inbox: daemon and HITL items, approval.get for truncated actions, SessionInfo summaries, durable outbox
  - [x] Sources: evals static serving (7.2), receipts (per-tenant chains, files and HITL stores), runs through
        core's trajectory store, HITL console channel and webhook hooks, hitl_store read-only; Postgres trajectory
        stores are `console.not_supported` in v1
  - [x] HTTP API (section 12 plus amendments), live gateway with backpressure, typed client, CLI, createTestConsole,
        vitest matchers
  - [x] At-least-once table (3.7) implemented and tested
- [x] Build, web UI slice (packages/web): React 19, Vite, TanStack Router/Query/Virtual, Tailwind 3.4 with the
      landing's `src/ui` (checked by `make ui-sync`), self-hosted Inter and JetBrains Mono, xterm 6; built into
      `packages/console/dist/web`. Screens: sign-in, Inbox, Sessions, Session (Conversation, Terminal, Timeline,
      Events), Start, Runs, Evals (embedded `@viewportai/evals-viewer`, `CaseTimeline` reused for sessions and runs),
      Receipts, Daemons, Pair, Settings (sources, users, tokens, identity, doctor). 83 vitest tests (state logic
      lines 96.8%, branches 87%), 15 Playwright tests against the built server with in-process daemons, strict CSP
      with Trusted Types and no violation, 390 px without horizontal overflow; screenshots in `screenshots/`
- [x] Build, examples and docs slice: seven keyless examples in `examples/ts` run by `make examples` (plus a check
      that the server still serves the built web UI); 14 docs pages under `docs/`, code only through `<include>`,
      checked by `make docs` (scripts/check-docs.mjs)
- [x] Adversarial review of the build, backend findings (B1, H1 to H3, M1 to M7, LOW, second review) fixed with
      regression tests (amendment 35); `make check` green on Node 22.22.2: 172 tests, branches 85.7%, 7 examples,
      14 docs pages, 16 e2e

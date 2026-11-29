# Security policy

`@viewportai/console` is a local, self-hostable control plane that holds a paired key for each of your daemons,
streams their sessions and answers agent approvals. We treat flaws in pairing, sign-in and roles, the approvals
inbox, webhook verification, receipts and the rendering of agent output as security issues.

## Reporting a vulnerability

Please do not open a public issue.

Report it privately through GitHub: open the **Security** tab of
[github.com/viewportai/console](https://github.com/viewportai/console/security) and choose **Report a vulnerability**.
If you can't use GitHub, email **hello@getviewport.com** with "security" in the subject.

Include what you can: the affected version or commit, a description, steps or a proof of concept, and the impact
you see. We acknowledge reports within 3 business days and keep you updated until a fix ships. We credit
reporters in the release notes unless you prefer otherwise.

## Supported versions

Security fixes land on the latest minor release.

## Scope

In scope: this package (server, web UI, CLI, client) and its use of the daemon wire protocol. The daemon, relay,
HITL and Evals have their own repositories and policies. Out of scope by design: hiding metadata (hub ids, sizes,
timing) from a relay operator.

## Known limits in 0.1.0

Console 0.1 is a preview. These are known and deliberate, or not fixed yet. Each says what to do about it.

- **The daemon's agent isolation is experimental and best-effort, not a security boundary.** Several protections
  below (hiding Console's home from agents, keeping agents out of the folders that hold Console's code) rely on the
  daemon's child isolation, which the daemon labels experimental and best-effort in 0.1. The hard boundaries are
  approvals, pairing and the encrypted channel. Run agents you do not trust as a separate OS user, in a container,
  or on another machine.

- **The trust boundary is your OS user.** Anything running as the same OS account as Console can read its home
  and act as Console, including approving tool calls. The daemon's sandbox is what keeps agents out. For agents you
  do not trust at all, run them as a separate OS user or in a container, or run Console on another machine.
- **Home protection depends on the daemon's sandbox.** Agents are kept out of Console's home only by the daemon's
  OS sandbox (`sandbox-exec` on macOS, bubblewrap on Linux; without a working one the daemon starts no session),
  and only for a home that daemon knows: `~/.viewport/console`, `$VIEWPORT_CONSOLE_HOME` in that daemon's
  environment, or a home Console named when pairing with it locally. Use the default home, or
  `export VIEWPORT_CONSOLE_HOME=<dir>` for the daemon and Console both, and check `viewport-console doctor`.
- **Console's code must not live where agents can write.** No daemon protects Console's code from agent writes in
  0.1.0 (only its home from reads); registering these folders with the daemon is planned for 0.1.x. Console runs code from its checkout (`dist/`, `node_modules`) and, from source, from
  the sibling checkouts it links, each whole with its own `node_modules` (`core/`, `hitl/`, `daemon/`), and `make
  build` bundles `evals/`'s viewer into the web UI. An agent whose session working directory is,
  contains or sits inside any of them, or that can otherwise write them, can change what Console runs on its next
  start (and what any CLI or Python environment you run from there does). Keep all of them outside every session's
  working directory: start sessions in a separate folder. Temp folders (the OS temp dir, `/tmp`, `/private/tmp`,
  `/var/folders`) count as agent-writable whatever the cwd, since the daemon lets every agent write them: never
  install or clone Console or its siblings there. Console refuses to start a session, on any daemon, whose cwd
  reaches one of those folders (`cwd_reaches_console_install`). It resolves the cwd to its real path once, checks
  that path by device and inode (so a case-insensitive volume and links present at the check are seen through), and
  sends the daemon exactly that path, never the one it was given. It checks every daemon because it cannot always
  tell one on this machine from one elsewhere (a daemon on another machine whose cwd also exists here and reaches
  them is refused too). The residual: an agent that can write an ancestor of a session's cwd can still swap a
  directory component for a link in the moment between Console's check and the daemon's spawn. The full fix is the
  daemon write-denying these folders and opening the cwd without following links, planned for 0.1.x together with
  the daemon; until then this window stays open. It reads its web UI into memory at start, so a write changes nothing served until a restart, and
  `doctor` lists every protected folder and flags one inside a temp folder. Console cannot see a session started
  on the daemon directly, or a coding agent you run yourself in `core/` or `console/`: keep those out of these
  folders too.
- **Control on a daemon is running commands as you.** A person or token with `control` can start a session that
  runs commands as your OS user, sandboxed by the daemon, in a working folder of their choosing; Console refuses a
  folder that is, contains or sits inside code Console runs. Everything else the daemon lets an agent write is
  theirs to change. Grant `control` only to people and bots you trust that far.
- **Only the default home is hidden from every daemon.** Each daemon hides the homes it knows; another daemon on
  the same machine, started without the export, hides only `~/.viewport/console`. Its agents can read a Console home
  anywhere else: the CLI token and Console's keys (identity, review key) unless `VIEWPORT_CONSOLE_ENCRYPTION_KEY`
  seals them. A verification by one daemon (`hello.isolation`) covers that daemon only. Console therefore calls a
  home from `$VIEWPORT_CONSOLE_HOME` unverified and caps the CLI token there, but it cannot keep those agents from
  reading the keys. When more than one daemon runs as your user, use the default home. A sandboxed agent can still
  list `~/.viewport` and see the names of the homes there, not their contents.
- **A daemon without `hello.isolation` cannot be checked.** With such a daemon, Console cannot tell whether a home in
  its own `VIEWPORT_CONSOLE_HOME` is also in the daemon's, and says so (`doctor`: unverified). Run a daemon that
  lists its deny roots, and start it from the same shell as Console.
- **The CLI token is approve-equivalent only in the default home.** `<home>/cli-token` can mint a sign-in link with
  every permission there. Treat that file like a password; it is 0600. In any other home an agent of some daemon may
  read it, so over the network the token itself can only read: no control (which would start sessions and type
  into terminals on every paired daemon, remote ones included), no approve, no admin (tokens, users, pairing,
  daemon labels, signing people out), and its sign-in links read only. The link `serve` prints to its terminal is
  never written to disk and keeps every permission: act from that session, or use the default home. With Console
  stopped, the CLI opens the home itself and keeps the token's full scopes; that takes write access to the home,
  which a sandboxed agent of another daemon does not have unless its working directory contains the home. `up`
  prints no link, so with `up` in another home nobody gets approve until someone signs in through `serve`.
- **A daemon names itself.** Unless you set a label on the Daemons screen, the name an inbox item shows for a
  daemon is the daemon's own choice, so a paired daemon can call itself anything, including another daemon's name.
  The inbox shows the daemon's full fingerprint next to the name: compare it with the Daemons screen before
  approving something that matters, or label your daemons. Pair only daemons whose fingerprint you checked.
- **A relay operator sees metadata.** Traffic through a relay is end-to-end encrypted, but the operator sees hub
  ids, message sizes and timing. Pair over Direct, or run your own relay, if that matters.
- **Proxy sign-in is tested against local fakes.** The Tailscale, Cloudflare Access and header modes are tested
  against local stand-ins (a fake tailscaled LocalAPI, a local JWKS), not live proxies; Tailscale Serve in
  particular has not been run live. Check sign-in, and that a request without the proxy is refused, in your own
  deployment before relying on it.
- **Tailscale mode does not prove callers on the same host.** Console refuses an identity to a connection from this
  machine's own addresses (whois would name the node's owner), so local agents cannot sign in by connecting to the
  tailnet address. With Tailscale Serve, requests arrive on loopback and carry `Tailscale-User-Login`, which Console
  trusts only with `auth.tailscale.trust_serve_headers: true`; any local process can send that header, so with it
  on, an agent on the host can sign in as any configured user. Bind Console to the tailnet address where agents run,
  and keep Serve for hosts that run nothing untrusted.
- **Tailscale tagged devices share one login.** Tagged devices (servers, CI runners) resolve to `tagged-devices`,
  so with `auth.default_role` every tagged machine gets that role. Do not set `default_role` in Tailscale mode;
  list users explicitly.
- **Receipts prove edits and reordering, not a full rewrite.** Console's hash chain shows any edited, removed or
  reordered entry, but someone with write access to the database could rebuild the whole chain. Run
  `viewport-console receipts anchor` regularly and keep the printed head somewhere Console cannot write.
- **Approval masking hides only whole credentials.** In an approval's args, Console (like HITL) masks a value only
  when the whole value is a credential (a bearer token, a known key format, a secret-shaped value under a secret
  key), so masking can never hide part of a command. A token written inside a command or free text is therefore
  shown to everyone who can read the inbox. Pass secrets to tools as separate arguments, not inline in commands.
  Approving an item with masked values needs an explicit acknowledgement.
- **A source in a folder agents can write can be forged.** An agent that can write a receipts file can replace it
  with a self-consistent chain, and an agent can rewrite Evals results. Console verifies the chain, not who wrote it.
  Register receipt and Evals sources only from folders agents cannot write, and anchor receipt chains externally.
  (Console never adds a source on its own, refuses a source root that is a symbolic link, and refuses one that
  overlaps a directory holding keys, at registration and on every read.)
- **Pairing targets are resolved twice.** Console checks a pairing link's host against link-local and metadata
  addresses, then the daemon client resolves it again to dial, so a name could be re-pointed in between. Pair with
  an IP address, or through the local socket, when you do not trust the DNS on the path. (HITL reply URLs are
  pinned: each send connects to the address it checked. A host app that passes its own `fetch` to `createConsole`
  gets the check just before each send, not the pinning.)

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

## Known limits

These are known and deliberate, or not fixed yet. Each says what to do about it.

- **The trust boundary is your OS user.** Anything running as the same OS account as Console can read its home
  and act as Console, including approving tool calls. The daemon's sandbox is what keeps agents out. For agents you
  do not trust at all, run them as a separate OS user or in a container, or run Console on another machine.
- **Home protection depends on the daemon's sandbox.** Agents are kept out of Console's home only by the daemon's
  OS sandbox (`sandbox-exec` on macOS, bubblewrap on Linux; without a working one the daemon starts no session),
  and only for a home the daemon knows: `~/.viewport/console`, `$VIEWPORT_CONSOLE_HOME` in the daemon's
  environment, or a home Console named when pairing locally. Use the default home, or
  `export VIEWPORT_CONSOLE_HOME=<dir>` for the daemon and Console both, and check `viewport-console doctor`.
- **A daemon without `hello.isolation` cannot be checked.** With such a daemon, Console assumes a home in its own
  `VIEWPORT_CONSOLE_HOME` is also in the daemon's, and says so. Run a daemon that lists its deny roots, and start
  it from the same shell as Console.
- **The CLI token is approve-equivalent.** `<home>/cli-token` can mint a sign-in link with every permission, in a
  home the daemon hides. Treat that file like a password; it is 0600. In a home the daemon does not hide, its links
  give read and control only.
- **A relay operator sees metadata.** Traffic through a relay is end-to-end encrypted, but the operator sees hub
  ids, message sizes and timing. Pair over Direct, or run your own relay, if that matters.
- **Proxy sign-in is tested against local fakes.** The Tailscale, Cloudflare Access and header modes are tested
  against local stand-ins, not live proxies. Check sign-in, and that a request without the proxy is refused, in
  your own deployment before relying on it.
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

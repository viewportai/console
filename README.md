# Viewport Console

[![ci](https://github.com/viewportai/console/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/viewportai/console/actions/workflows/ci.yml)

**Preview.** Console 0.1 is a preview: the API, the HTTP routes and the home layout may change in 0.1.x, and it has known limits, listed in [SECURITY.md](SECURITY.md#known-limits-in-010) and the [CHANGELOG](CHANGELOG.md#known-limits-in-010). Read them before you rely on it.

A self-hosted control plane for the agents you run on your own machines and servers. One inbox for every approval
they ask for, plus live sessions, eval runs and receipts you can verify.

**Requires Node 22.13 or later** (Console uses `node:sqlite`). On an older Node it stops at once and says so. Other Viewport
packages run on older Node 22 releases; Console is the one with the higher floor.

## What it does

An agent asks before it acts; the ask lands in Console's inbox; a person (or a scoped token) answers; the agent
continues and the answer is written to a hash-chained receipt log. The asking side can be a Viewport Daemon session
(TypeScript client below) or any Python or TypeScript app gated with Viewport HITL.

**TypeScript:** approve a daemon agent's tool call through Console's typed client. Excerpt from
[examples/ts/answer-daemon-approval/main.ts](examples/ts/answer-daemon-approval/main.ts): before it, the example
pairs a real daemon running a scripted agent (`paired`), starts Console on a free port (`listening`), and starts
the agent's session (`session`) with an operator token, in a throwaway working folder, never Console's checkout.
The bot's own token has only `read` and `approve`, and it answers only the call it exists for.

<!-- region: examples/ts/answer-daemon-approval/main.ts#answer -->
```ts
const vc = await connect({ url: listening.url, token });
for await (const item of vc.inbox.watch()) {
  // Answer only the call this bot exists for; any other item (another session, daemon or gate) waits for a person.
  if (item.session?.session_id !== session.id || item.action.tool_name !== "Bash") continue;
  console.log(`${item.source.name} asks: ${item.action.tool_name}`, JSON.stringify(item.action.args));
  const result = await item.approve({ reason: "Release checklist done" });
  console.log("Answer:", result.outcome, result.item.status, "by", result.item.decision?.by);
  break;
}
```

<!-- output: examples/ts/answer-daemon-approval/main.ts -->
```text
build-box asks: Bash {"command":"npm publish --access public"}
Answer: decided approved by peer:vpp_3trcypedgof7dlr7mwntwajhxv
Session exited | receipts: operator_action, approval_response, approval_decided
Verified 3 entries, head sha256:0640ef22dee6ac88bd609d768764c47dad3b4f601e8c12b6896a943a2f7fd9d5
```

The daemon records which peer answered (Console's `peer:vpp_...`); Console's own receipt records the person or token
behind it (here `console:token:release-bot`).

**Python:** a refund over $50 waits for a person in Console, then runs. Excerpt from
[examples/python/gate-in-console/main.py](examples/python/gate-in-console/main.py): before it, the example starts
Console, signs in with the link `serve` printed (`auth`) and registers the gate, which gives `console_url`
(`VIEWPORT_HITL_CONSOLE_URL` in a real app); `approve_in_console` approves from the inbox over Console's HTTP API,
which is what the web UI's Approve button sends.

<!-- region: examples/python/gate-in-console/main.py#gate,run -->
```python
gate = hitl.Gate(HERE / "policies" / "refunds.yaml", channels=[hitl.console(url=console_url)])

@gate
async def issue_refund(order_id: str, amount: float) -> str:
    return f"Refunded ${amount:g} on {order_id}"

# Console's signed answers arrive at gate.webhooks(), an ASGI app: mount it in your app under /hitl.
app = gate.webhooks(base_path="/hitl")
webhooks = uvicorn.Server(uvicorn.Config(app, port=gate_port, log_level="warning"))

print(await issue_refund("A-1001", 20))  # the policy allows it: runs now
large = asyncio.create_task(issue_refund("A-1002", 900))  # waits for a person in Console
await approve_in_console(base, auth)
print(await asyncio.wait_for(large, timeout=15))  # Console's signed review arrived: it runs
```

<!-- output: examples/python/gate-in-console/main.py -->
```text
Refunded $20 on A-1001
issue_refund {'amount': 900, 'order_id': 'A-1002'} Refunds over $50 need ops
Console receipts verified: True 3
Refunded $900 on A-1002
gate-in-console: ok
```

Both outputs come from real runs, and `make examples` checks them against the examples on every run. Console
itself is TypeScript: a Node server, a CLI and a React web UI. Python apps reach it through Viewport HITL's console
channel, or by writing Viewport Evals results it reads.

## Install

Install Console, and the daemon it pairs with, from npm (Node 22.13 or later):

```bash
npm install -g @viewportai/console @viewportai/daemon    # viewport-console and viewport-daemon (pnpm add -g works too)
viewport-console --help
```

The commands are `viewport-console` and `viewport-daemon` (short alias `vpd`). Without installing:
`npx -p @viewportai/console viewport-console --help` and `npx -p @viewportai/daemon viewport-daemon --help`.

Console refuses a home inside a temp directory (`/tmp`, `$TMPDIR`) with `console.home_invalid`, because agents the daemon
runs can write there. Use the default `~/.viewport/console` or a dedicated directory such as `~/vpc-try`.

Python apps reach Console through [Viewport HITL](https://github.com/viewportai/hitl)'s console channel
(`pip install viewport-hitl`).

### From source

To run the examples below or work on Console itself, build from clones. You need Node 22.18 or later (`.nvmrc` names the
version we use), pnpm through corepack, and [uv](https://docs.astral.sh/uv/) for the Python example. Console itself
runs on Node 22.13 or later (the `node:sqlite` floor; an older Node stops and says so), but building it from source
needs 22.18 or later, which the build tools require.
Node 25 and later don't include corepack: run `npm install -g corepack` first, or install pnpm directly. (The
build tools accept Node 22.18+, 24.11+ and 26+, not 25.)

Console builds against its sibling packages from source. Clone these side by side in one folder, each at the
commit Console is tested with (the same pins as CI). All of them are part of Console's runtime: keep the folder out
of every agent session's working directory, including a coding agent you run yourself, and out of temp folders.

| Path | Repository | Commit |
|---|---|---|
| `console/` | viewportai/console | this checkout |
| `core/` | viewportai/core | `ed0dabc85079` |
| `hitl/` | viewportai/hitl | `232182bb5ccd` |
| `daemon/` | viewportai/daemon (the daemon's 0.32.0 rebuild) | `32dc54a6e419` |
| `evals/` | viewportai/evals | `ce6b06334158` (the web UI links `evals/viewer`) |

To move a pin: build the sibling at the new commit, run `make check` here, then update this table and the `ref:`
lines in `.github/workflows/ci.yml` together.

Clone them into one folder, then build each sibling first (`.github/workflows/ci.yml` runs the same commands):

```bash
mkdir viewport && cd viewport
git clone git@github.com:viewportai/console.git
git clone git@github.com:viewportai/core.git && git -C core checkout ed0dabc85079
git clone git@github.com:viewportai/hitl.git && git -C hitl checkout 232182bb5ccd
git clone git@github.com:viewportai/daemon.git && git -C daemon checkout 32dc54a6e419
git clone git@github.com:viewportai/evals.git && git -C evals checkout ce6b06334158

(cd core && corepack pnpm install --frozen-lockfile && corepack pnpm --dir ts run build)
(cd hitl && corepack pnpm install --frozen-lockfile && corepack pnpm --dir ts run build)
(cd daemon && corepack pnpm install --frozen-lockfile && make build)
(cd evals && corepack pnpm install --frozen-lockfile && corepack pnpm --dir viewer run build)
cd console && make setup && make build
```

pnpm prints "Ignored build scripts" and "Failed to create bin" warnings during these installs; they are expected and
harmless.

`examples/ts` depends on `@viewportai/console` with `workspace:*`, which links this checkout. To copy an example out of the
repo, change that to `^0.1.0`.

## Getting started in 5 minutes

No API keys anywhere. The steps below run from a source clone (see [From source](#from-source)), with the CLIs aliased to
the source builds; if you installed from npm, use `viewport-console` and `viewport-daemon` directly. The daemon
commands come from `@viewportai/daemon` 0.32.0 or later; earlier 0.31.x releases are a different daemon with a different CLI.

From `console/`, after the build above:

```bash
alias viewport-console="node $PWD/packages/console/dist/cli/bin.js"
alias viewport-daemon="node $PWD/../daemon/dist/cli/bin.js"
```

1. Look at the UI. The examples in steps 2 and 3 are self-contained (each starts its own Console), so this step is
   only for seeing Console in a browser. `VIEWPORT_CONSOLE_HOME` keeps everything in a throwaway directory instead
   of `~/.viewport/console`, `--port 0` picks a free port, and `--no-pair` leaves any daemon you already run alone,
   so an existing setup is never touched:

   ```bash
   export VIEWPORT_CONSOLE_HOME=~/vpc-try
   viewport-console serve --port 0 --no-pair
   #  Viewport Console  http://127.0.0.1:53817
   #  warning: Unverified: Console's home (/Users/you/vpc-try) comes from $VIEWPORT_CONSOLE_HOME, ...
   #  Sign in: opened in your browser (single use). `viewport-console open --no-open` prints another link.
   ```

   The first line shows the port it picked. `serve` signs you in by opening your browser with a single-use link that
   lasts 10 minutes and carries every permission, approving included. The link goes only to this terminal, never to
   disk. With `--no-open` it prints the link instead (`Sign in: http://127.0.0.1:53817/login#t=...`). For another
   link later, run `viewport-console open` in a shell with the same export (add `--no-open` for a link to paste
   elsewhere); in this home its links sign in read only, as the warning says. Node also prints an
   `ExperimentalWarning` for `node:sqlite`, which is harmless. Sources (Evals results, receipts, agent runs) are
   added only explicitly, with `viewport-console sources add`. Stop it with Ctrl-C when you are done, then
   `rm -rf ~/vpc-try`.

   What the export does not do: a daemon hides Console's home from its agents only where it knows to look, which is
   `~/.viewport/console`, `$VIEWPORT_CONSOLE_HOME` in that daemon's own environment, or a home Console named when
   pairing with it. A daemon you already run was started without this export, so its agents can read `~/vpc-try`,
   Console's keys and CLI token included. That is why Console calls the home unverified and lets the CLI's token,
   and every sign-in link it mints, only read while Console runs: the token is a file an agent could read, so here
   it can never control a session, approve, mint a token or change a setting. Do those in the session `serve`
   opened.
   The default home is the only one every daemon hides. Treat `~/vpc-try` as a place to look around, and delete
   it after. The home can't be inside the current folder either (Console refuses it with `console.home_invalid`):
   agents work there and can write to it. A home other than the default keeps its keys in files inside it (only
   the default home uses the OS keychain), so deleting the folder removes everything.

2. TypeScript: run the approval round trip above, against a real daemon running a scripted agent.

   ```bash
   node examples/ts/answer-daemon-approval/main.ts
   ```

   On Node 22.13 to 22.17, add `--experimental-strip-types` after `node` (Node 22.18 or later runs TypeScript as
   is); without it Node stops with `ERR_UNKNOWN_FILE_EXTENSION`. `make examples` adds the flag itself.

3. Python: run the gated refund above. It starts its own Console on a free port, registers the gate as a HITL
   source, and answers from the inbox.

   ```bash
   uv run --project examples/python python examples/python/gate-in-console/main.py
   ```

4. A real daemon. Export both homes first, so the daemon you start here knows where Console's home is and hides it
   from its agents (Console also names its home when it pairs, and the daemon confirms it). Start the daemon, then
   Console in the same shell, so it finds and pairs the daemon. Both pick free ports, so they never collide with a
   setup you already run. The daemon's throwaway home sits under `~/.viewport`, which no daemon ever allows as a
   session's working directory or as a place agents may write. A session started on the daemon appears live in
   Sessions:

   ```bash
   export VIEWPORT_HOME=~/.viewport/vpd-try VIEWPORT_CONSOLE_HOME=~/vpc-try
   viewport-daemon up --direct 127.0.0.1:0     # prints its status, incl. "Direct     ws://127.0.0.1:<port>/v1/connect"
   viewport-console serve --port 0             # prints its URL; opens the browser; "Paired this machine's daemon ..."
   # in a second shell, with the aliases and the same export, from a throwaway folder (never Console's checkout):
   mkdir -p ~/vp-demo && cd ~/vp-demo
   viewport-daemon start command -- npm --version   # prints the session id (ses_...)
   ```

   Sessions run in `~/vp-demo`, not in `console/`: an agent can write anywhere under its working directory, and
   Console's checkout holds the code Console runs (`dist/`, `node_modules`) and its web UI. A session there could
   change what Console runs on its next start.

   `viewport-daemon status` shows the daemon's port again, and `Isolation  home` (agents run in the OS sandbox);
   Console finds the port on its own. A `command` session only streams its output: that runner never asks for
   approval. Approvals come from agent sessions (`claude-code` below) or from step 2's scripted agent; answer them in
   the browser session `serve` opened. Console warns that only this daemon verified its home, so the CLI's token and
   its `viewport-console open` links can only read here. Clean up with Ctrl-C in the `serve` shell
   (`viewport-console down` is for a Console started with `up`), `viewport-daemon down` and
   `rm -rf ~/vpc-try ~/.viewport/vpd-try ~/vp-demo`. The
   [docs quickstart](docs/quickstart.mdx) walks through this step by step.

   Only the daemon started here hides Console's home. Daemons of this release also register their homes and keep
   each other's agents out of them, but an older daemon you already run hides neither: its agents can read
   `~/vpc-try` (Console's keys and CLI token) and `~/.viewport/vpd-try` (this daemon's owner token, identity and
   peers): being under `~/.viewport` keeps agents from writing there, not from reading. Do
   not leave untrusted agents running under your other daemons while you try this, and delete both homes after.

   Optional, for a coding agent: `viewport-daemon start claude-code "fix the failing test"`, run from your project
   (or `~/vp-demo`, never Console's checkout), needs Claude Code
   installed. Sandboxed sessions need their own login: run `claude setup-token`, then `viewport-daemon claude-token`
   and paste the token (or set `ANTHROPIC_API_KEY` for the daemon). Without one, the daemon says exactly that. Every
   tool call an agent asks about lands in the Inbox.

5. Your own app: add a HITL source in Settings (in the session `serve` opened), and set the
   `VIEWPORT_HITL_CONSOLE_URL` it shows once. `viewport-console sources add hitl --name refunds --reply-url <your
   app>/hitl/console` does the same from the CLI in the default home, or in `~/vpc-try` while Console is stopped;
   while it runs there, the CLI's token can only read and the command says so. With Console stopped, the URL it
   prints uses the configured port (7071, or `port:` in `console.yaml`), not the one `--port 0` picked, and the CLI
   says so: start Console on that port afterwards (`viewport-console serve --port 7071`), or add the source in
   Settings while Console runs, which uses the running Console's URL.

`make examples` runs every example, TypeScript and Python. It takes about 5 minutes on a first run, while uv sets up
the Python environment, and much less after that.

## What it looks like

Captured from the real software by [packages/web/scripts/capture-visuals.mjs](packages/web/scripts/capture-visuals.mjs):
a paired daemon, a Python HITL gate and an Evals results directory, nothing mocked.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/console-inbox-dark.png">
  <img src="docs/assets/console-inbox-light.png" alt="The Console inbox: a refund of 900 from a Python HITL gate waits for a person, with the policy reason, the args with the card number masked, and Deny and Approve">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/console-session-dark.png">
  <img src="docs/assets/console-session-light.png" alt="A live terminal session on the paired daemon build-box: zsh in a demo project, ls and node --test, four tests passing">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/console-eval-case-dark.png">
  <img src="docs/assets/console-eval-case-light.png" alt="An eval case drill-down: the agent refunds the same order twice; the timeline shows each tool call, the world change it made and the failed invariant one refund per order">
</picture>

## Use cases

- **Approve a risky tool call from anywhere.** A coding agent wants to run `npm publish`; you approve it from the
  inbox or a scoped token, and the session continues.
  [examples/ts/answer-daemon-approval](examples/ts/answer-daemon-approval/main.ts)
- **Put a person in front of a Python side effect.** A refund over $50 waits in Console; the answer reaches the gate
  signed with a key the app never holds. [examples/python/gate-in-console](examples/python/gate-in-console/main.py),
  and the TypeScript twin [examples/ts/answer-hitl-approval](examples/ts/answer-hitl-approval/main.ts)
- **Pair a remote machine safely.** Compare the daemon's fingerprint in groups of four, then pair over a relay that
  can neither read nor forge messages. [examples/ts/pair-through-relay](examples/ts/pair-through-relay/main.ts)
- **Find out why an eval case failed.** Read a failing case's invariants and world diff from an Evals results
  directory. [examples/ts/browse-eval-run](examples/ts/browse-eval-run/main.ts)
- **Prove the history was not edited.** One changed byte in a receipt log is found at the entry it broke.
  [examples/ts/verify-receipts](examples/ts/verify-receipts/main.ts)

## How it fits with Viewport

Console is where a person meets the other packages: it pairs daemons and answers their approvals, receives HITL
gates' requests and sends back signed reviews, serves Evals results and core's stored runs, and verifies every
receipt chain it shows. Each package also works without it.

| Package | What it is | With Console |
|---|---|---|
| core | The small shared runtime under the other packages, in Python and TypeScript | Runs stored with core's JSONL trajectory store are browsed, episodes stitched (tested) |
| evals | Tests for agents that act, plus a results viewer | Results directories are served read-only and the viewer is embedded (tested) |
| hitl | Human approval and policy gates in front of an agent's side effects | The console channel (TS and Python): requests in, Ed25519-signed reviews out (tested) |
| context | Progressive skill loading and per-skill tool binding | No integration |
| daemon | Supervises agent sessions on a machine and exposes them over an encrypted channel | Pairing, live sessions, control, approvals over Direct and the local socket (tested) |
| relay | Forwards a daemon's encrypted channel when there is no direct route | Pairing and sessions through a relay (tested with the daemon's test relay) |
| console | This repo | |

## Docs

- [docs/](docs/index.mdx) in this repo: quickstart, concepts, guides, and the CLI, HTTP API and config reference.
- [DESIGN.md](DESIGN.md): how Console works and why.
- Security model: [docs/concepts/security.mdx](docs/concepts/security.mdx). Console's boundary is the OS account it
  runs as; read it before exposing Console beyond loopback. The 0.32.0 daemon runs its agents in an OS sandbox
  that keeps them out of Console's default home (`child_isolation: "home"`, failing closed where no sandbox works);
  Console flags any daemon that reports no isolation. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Status

v0.1.0 (preview), released 2026-11-29 on npm as `@viewportai/console`; see CHANGELOG and SECURITY.md for known limits.

| Area | Status |
|---|---|
| Server, CLI, HTTP API, live WebSocket, typed client | Built |
| Web UI (inbox, sessions, runs, evals, receipts, daemons, settings) | Built |
| Pairing: links over Direct and Relay, the local daemon, fingerprint confirmation | Built |
| Inbox for daemon and HITL approvals, durable outbox, receipts on per-tenant chains | Built |
| Sources: Evals results, receipt files and HITL stores, JSONL trajectory stores | Built |
| Local sign-in, named scoped tokens, roles and tenant scopes | Built |
| Proxy sign-in (Tailscale, Cloudflare Access, header with a shared secret) | Built (tested against local fakes, not live proxies) |
| Container image | Planned |
| Postgres trajectory reader | Planned |
| `viewport-console identity rotate` | Planned (rotation is manual in v0.1) |
| Passkeys | Planned |

## License

Apache-2.0

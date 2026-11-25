# Viewport Console

A local, self-hostable control plane for agents you run yourself: pair your daemons, watch their sessions live,
answer every pending approval (daemon tool calls and Viewport HITL gates) from one inbox with a receipt for each
answer, and browse eval runs and receipt chains. No account, no hosted service, no telemetry.

Status: **In development**. Nothing is published yet. The quickstart below is the target shape from
[DESIGN.md](./DESIGN.md); the server, store, auth, inbox, sources, HTTP API, client and CLI are being built now, the
web UI and the network path to daemons (Noise over Direct and Relay) come next.

## Run it

```bash
npx @viewportai/console
#  Viewport Console  http://127.0.0.1:7071  (opened in your browser)
#  Paired this machine's daemon  mehr-mbp  vpd_k3x9 qm2a 7fpd hw4c n8ee tb5r zq  controller
#  Showing ./.viewport/evals/runs and ./.viewport/receipts.jsonl

viewport-daemon start claude-code "fix the failing test"
#  Live in Sessions. When the agent asks to run a tool, it lands in the Inbox: a approves, d denies.
```

## Embed it

```ts
import { createConsole } from "@viewportai/console";

const app = await createConsole();                                     // ~/.viewport/console by default
await app.sources.add({ kind: "evals", dir: ".viewport/evals/runs" });
await app.listen();                                                    // 127.0.0.1:7071; or mount app.fetch
```

## Script it

```ts
import { connect } from "@viewportai/console/client";

const vc = await connect();          // VIEWPORT_CONSOLE_URL + VIEWPORT_CONSOLE_TOKEN (a named, scoped token)
for await (const item of vc.inbox.watch())
  console.log(item.source.name, item.action.tool_name, item.expires_at);
```

## Security

Console's security boundary is the OS account it runs as. Read [SECURITY.md](./SECURITY.md) and DESIGN.md section 11
before exposing it beyond loopback.

## License

Apache-2.0

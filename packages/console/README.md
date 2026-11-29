# @viewportai/console

A self-hosted control plane for the agents you run on your own machines and servers. One inbox for every approval
they ask for, plus live sessions, eval runs and receipts you can verify.

**Preview.** Console 0.1 is a preview: the API, the HTTP routes and the home layout may change in 0.1.x, and it has known limits, listed in [SECURITY.md](https://github.com/viewportai/console/blob/main/SECURITY.md#known-limits-in-010).

This package is the server, the `viewport-console` CLI with its built web UI, the typed client
(`@viewportai/console/client`) and test helpers (`@viewportai/console/testing`). It runs on Node 22.13 or later; building it from source needs 22.18 or later (the build tools require it).

```sh
npm install -g @viewportai/console @viewportai/daemon   # or: pnpm add -g ...
viewport-console --help
```

Documentation, and examples in TypeScript and Python, are in the [repository README](https://github.com/viewportai/console#readme). To build from source, see [From source](https://github.com/viewportai/console#from-source).

Apache-2.0

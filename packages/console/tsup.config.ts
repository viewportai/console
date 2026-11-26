import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "client/index": "src/client/index.ts",
    "testing/index": "src/testing/index.ts",
    "testing/vitest": "src/testing/vitest.ts",
    "cli/bin": "src/cli/bin.ts",
  },
  format: ["esm"],
  dts: { entry: ["src/index.ts", "src/client/index.ts", "src/testing/index.ts", "src/testing/vitest.ts"] },
  // dist/web is the web UI build (packages/web): tsup cleans only its own outputs, never that directory.
  clean: ["!web/**"],
  splitting: true,
  target: "es2022",
  platform: "node",
  // node:sqlite has no bare name: keep every node: prefix as written.
  removeNodeProtocol: false,
  external: [/^@viewportai\//, "vitest", "@napi-rs/keyring", "ws", "hono", "@hono/node-server", "jose", "zod"],
});

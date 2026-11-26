// After `make build` and `make examples` (which re-runs tsup), the server must still serve the built web UI:
// tsup cleans only its own outputs, never packages/console/dist/web. Skips with a note when the UI is not built.
import { existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const index = join(root, "packages", "console", "dist", "web", "index.html");
if (!existsSync(index)) {
  console.log("skip: packages/console/dist/web is not built (run make build); nothing to check");
  process.exit(0);
}
const { createConsole } = await import(join(root, "packages", "console", "dist", "index.js"));
const app = await createConsole({ home: false, env: {} });
try {
  const response = await app.fetch(new Request("http://127.0.0.1:7071/inbox"));
  const type = response.headers.get("content-type") ?? "";
  if (response.status !== 200 || !type.startsWith("text/html")) {
    console.log(`FAIL the web UI is not served after tsup: ${response.status} ${type}`);
    process.exit(1);
  }
  console.log("pass: dist/web survives tsup and the server serves index.html");
} finally {
  await app.close();
}

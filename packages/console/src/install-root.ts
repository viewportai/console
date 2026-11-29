import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Console's install root: the `@viewportai/console` package folder the running code was loaded from (it holds
 * `dist/`), found from this module's own path, never from the cwd. Undefined when it cannot be found.
 */
export function installRoot(from: string = path.dirname(fileURLToPath(import.meta.url))): string | undefined {
  let dir = from;
  for (;;) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { name?: unknown };
      if (pkg.name === "@viewportai/console") return fs.realpathSync(dir);
    } catch {
      // no package.json here, or not readable: keep walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

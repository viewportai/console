import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** One file of the built web UI, read once: its bytes and their sha256. */
export interface WebFile {
  readonly body: Uint8Array<ArrayBuffer>;
  readonly sha256: string;
}

/**
 * The built web UI (`dist/web`), read into memory once when Console starts. Requests are served only from these
 * bytes, so a later write to the directory (an agent whose session cwd contains Console's checkout, a rebuild)
 * changes nothing a browser receives until Console restarts. Dot-files and symbolic links are never loaded.
 */
export interface WebBundle {
  readonly root: string;
  get(rel: string): WebFile | undefined;
  readonly size: number;
}

/** Most the web UI may hold in memory; a directory larger than this is not a web build. */
const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;

export function loadWebBundle(root: string): WebBundle {
  const files = new Map<string, WebFile>();
  let total = 0;
  const walk = (dir: string, prefix: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) {
        const body = new Uint8Array(fs.readFileSync(full));
        total += body.byteLength;
        if (total > MAX_BUNDLE_BYTES)
          throw new Error(`The web UI at ${root} is larger than ${MAX_BUNDLE_BYTES} bytes.`);
        files.set(rel, { body, sha256: createHash("sha256").update(body).digest("hex") });
      }
    }
  };
  walk(root, "");
  return { root, get: (rel) => files.get(rel), size: files.size };
}

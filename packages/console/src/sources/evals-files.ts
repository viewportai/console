import fs from "node:fs";
import path from "node:path";
import { ConsoleError } from "../errors.js";

/**
 * Serve a registered Evals results dir read-only (DESIGN 7.2): only the layout's `*.json` and `*.jsonl` names, never
 * HTML, no dotfiles, every path resolved with `realpath` and refused outside the dir (no symlink escape), `Range`
 * supported for live trajectory tails. A results dir under Console's origin can never inject script.
 */
const TYPES: Record<string, string> = { ".json": "application/json", ".jsonl": "application/x-ndjson" };

export function resolveResultsFile(dir: string, relative: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    throw new ConsoleError("console.not_found", "No such file.");
  }
  const segments = decoded.split("/");
  if (
    segments.length === 0 ||
    segments.some(
      (s) => s === "" || s === "." || s === ".." || s.startsWith(".") || s.includes("\\") || s.includes("\0"),
    )
  )
    throw new ConsoleError("console.not_found", "No such file.");
  if (!TYPES[path.extname(decoded)])
    throw new ConsoleError("console.not_found", "Only .json and .jsonl files are served.");
  const root = fs.realpathSync(dir);
  let real: string;
  try {
    real = fs.realpathSync(path.join(root, ...segments));
  } catch {
    throw new ConsoleError("console.not_found", "No such file.");
  }
  const rel = path.relative(root, real);
  if (rel.startsWith("..") || path.isAbsolute(rel) || rel.split(path.sep).some((s) => s.startsWith(".")))
    throw new ConsoleError("console.not_found", "No such file.");
  if (!TYPES[path.extname(real)]) throw new ConsoleError("console.not_found", "No such file.");
  if (!fs.statSync(real).isFile()) throw new ConsoleError("console.not_found", "No such file.");
  return real;
}

function parseRange(header: string, size: number): { start: number; end: number } | "invalid" | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return "invalid";
  const [, a, b] = match as unknown as [string, string, string];
  if (a === "" && b === "") return "invalid";
  if (a === "") {
    const n = Number(b);
    if (n === 0) return "invalid";
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(a);
  const end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  if (start >= size || end < start) return "invalid";
  return { start, end };
}

export function serveResultsFile(dir: string, relative: string, rangeHeader: string | null): Response {
  const file = resolveResultsFile(dir, relative);
  const size = fs.statSync(file).size;
  const headers: Record<string, string> = {
    "content-type": TYPES[path.extname(file)]!,
    "x-content-type-options": "nosniff",
    "content-disposition": "inline",
    "cache-control": "no-store",
    "accept-ranges": "bytes",
  };
  if (rangeHeader) {
    const range = parseRange(rangeHeader, size);
    if (range === "invalid")
      return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${size}` } });
    if (range) {
      const fd = fs.openSync(file, "r");
      try {
        const buffer = Buffer.alloc(range.end - range.start + 1);
        fs.readSync(fd, buffer, 0, buffer.length, range.start);
        return new Response(buffer, {
          status: 206,
          headers: { ...headers, "content-range": `bytes ${range.start}-${range.end}/${size}` },
        });
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  return new Response(fs.readFileSync(file), { status: 200, headers });
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConsoleError } from "../errors.js";

/** Where Console keeps its database, identity and lock (DESIGN 3.3). On the daemon sandbox's deny list, when the daemon enforces child isolation. */
export const DEFAULT_HOME = path.join(os.homedir(), ".viewport", "console");

export interface HomeOptions {
  /** Explicit home (`--home`). */
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  cwd?: string;
  /** Tests only: skip the cwd and temp-dir refusal. */
  allowUnsafeHome?: boolean;
}

/** `--home` > `VIEWPORT_CONSOLE_HOME` > `~/.viewport/console`. */
export function resolveHome(options: HomeOptions = {}): string {
  const env = options.env ?? process.env;
  return path.resolve(options.home ?? env.VIEWPORT_CONSOLE_HOME ?? DEFAULT_HOME);
}

const realpathOrSelf = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** Resolve the nearest existing ancestor through symlinks, then re-append the rest. */
function realpathDeep(p: string): string {
  const parts: string[] = [];
  let current = path.resolve(p);
  while (!fs.existsSync(current)) {
    parts.unshift(path.basename(current));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.join(realpathOrSelf(current), ...parts);
}

const isInside = (child: string, parent: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/**
 * Refuse a home that agent children can write even when the daemon enforces child isolation: inside the current
 * working directory or the OS temp dir
 * (wire 7: children write only to their cwd, temp and their runner's state dir).
 */
export function assertSafeHome(home: string, options: HomeOptions = {}): void {
  if (options.allowUnsafeHome) return;
  const real = realpathDeep(home);
  const cwd = realpathOrSelf(options.cwd ?? process.cwd());
  const temp = realpathOrSelf(os.tmpdir());
  const unsafe: [string, string][] = [
    [cwd, "the current working directory"],
    [temp, "the OS temp directory"],
  ];
  for (const [dir, what] of unsafe) {
    if (isInside(real, dir)) {
      throw new ConsoleError(
        "console.home_invalid",
        `Console refuses a home inside ${what} (${dir}): agents the daemon runs can write there. Use ~/.viewport/console or a dedicated directory.`,
        { details: { home: real } },
      );
    }
  }
}

/** Create the home with mode 0700 (and tighten an existing one we own). */
export function ensureHome(home: string): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const stat = fs.statSync(home);
  if (!stat.isDirectory()) throw new ConsoleError("console.home_invalid", `${home} is not a directory.`);
  if (process.platform !== "win32" && process.getuid && stat.uid !== process.getuid()) {
    throw new ConsoleError("console.home_invalid", `${home} is owned by another user.`);
  }
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) fs.chmodSync(home, 0o700);
}

/** One writer per home: `console.lock`, created exclusively and never stolen by guessing whether a PID is alive. */
export class HomeLock {
  private constructor(readonly file: string) {}

  static acquire(home: string): HomeLock {
    const file = path.join(home, "console.lock");
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      fs.writeSync(fd, `${JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() })}\n`);
      fs.closeSync(fd);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "EEXIST") {
        throw new ConsoleError(
          "console.home_locked",
          `Another Console owns ${home}. Stop it first; remove ${file} only if you are sure it is gone.`,
          { details: { lock: file } },
        );
      }
      throw new ConsoleError("console.home_invalid", `Could not create ${file}.`, { cause });
    }
    return new HomeLock(file);
  }

  release(): void {
    fs.rmSync(this.file, { force: true });
  }
}

/** Write a file only this user can read, atomically (temp file then rename). */
export function writePrivateFile(file: string, content: string): void {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
  fs.renameSync(temp, file);
}

/** Read a private file, refusing one other users can read or one owned by someone else (as ssh does). */
export function readPrivateFile(file: string): string | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
  if (!stat.isFile()) throw new ConsoleError("console.home_invalid", `${file} is not a regular file.`);
  if (process.platform !== "win32") {
    if (process.getuid && stat.uid !== process.getuid())
      throw new ConsoleError("console.home_invalid", `${file} is owned by another user.`);
    if ((stat.mode & 0o077) !== 0)
      throw new ConsoleError(
        "console.home_invalid",
        `${file} is accessible by other users (mode ${(stat.mode & 0o777).toString(8)}); run chmod 600 on it.`,
      );
  }
  return fs.readFileSync(file, "utf8");
}

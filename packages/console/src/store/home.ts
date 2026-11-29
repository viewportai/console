import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
  /** Tests only: the platform whose temp roots apply. Default `process.platform`. */
  platform?: NodeJS.Platform;
}

let darwinTemp: string | null | undefined;
/** macOS's per-user temp dir (`/var/folders/.../T/`). Only an answer is cached, as the daemon does. */
function darwinUserTemp(): string | undefined {
  if (darwinTemp === undefined) {
    const r = spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8", timeout: 10_000 });
    if (r.error || r.status !== 0) return undefined;
    const out = r.stdout.trim();
    darwinTemp = out && path.isAbsolute(out) ? out : null;
  }
  return darwinTemp ?? undefined;
}

/**
 * Every temp root the daemon lets agent children write (mirrors the daemon's `tempRoots`, sandbox/paths.ts):
 * `os.tmpdir()`, `$TMPDIR`, `/tmp` (with `/private/tmp`, its real path on macOS), and macOS's per-user temp dir.
 */
export function tempRoots(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const roots = [os.tmpdir()];
  if (env.TMPDIR && path.isAbsolute(env.TMPDIR)) roots.push(env.TMPDIR);
  if (process.env.TMPDIR && path.isAbsolute(process.env.TMPDIR)) roots.push(process.env.TMPDIR);
  if (platform !== "win32") roots.push("/tmp");
  if (platform === "darwin") {
    roots.push("/private/tmp");
    const user = process.platform === "darwin" ? darwinUserTemp() : undefined;
    if (user) roots.push(user);
  }
  return [...new Set(roots)];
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
 * working directory or any temp root the daemon treats as writable
 * (wire 7: children write only to their cwd, temp and their runner's state dir).
 */
export function assertSafeHome(home: string, options: HomeOptions = {}): void {
  if (options.allowUnsafeHome) return;
  const real = realpathDeep(home);
  const cwd = realpathOrSelf(options.cwd ?? process.cwd());
  const unsafe: [string, string][] = [
    [cwd, "the current working directory"],
    ...[
      ...new Set(
        tempRoots(options.platform, options.env ?? process.env).flatMap((t) => [path.resolve(t), realpathOrSelf(t)]),
      ),
    ].map((t): [string, string] => [t, "a temp directory"]),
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

/**
 * One writer per home (DESIGN 3.3). `console.lock` is a SQLite file held in an exclusive transaction for the life
 * of the process: the OS releases SQLite's file locks when the process dies, so a crash never leaves a lock that
 * blocks the next start, and no PID is ever guessed.
 */
/** How long acquiring the home lock waits out another process's brief hold before saying the home is taken. */
export const LOCK_WAIT_MS = 1000;

export class HomeLock {
  /** Tracked here: `DatabaseSync.isOpen` arrived after Node 22.13. */
  #released = false;

  private constructor(
    readonly file: string,
    private readonly db: DatabaseSync,
  ) {}

  static acquire(home: string): HomeLock {
    const file = path.join(home, "console.lock");
    let db: DatabaseSync;
    try {
      db = HomeLock.#open(file);
    } catch (cause) {
      if (/not a database/i.test(String((cause as Error).message))) {
        // A lock file from an earlier format carries no OS lock: replace it.
        fs.rmSync(file, { force: true });
        db = HomeLock.#open(file);
      } else throw HomeLock.#refuse(home, file, cause);
    }
    try {
      db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
    } catch (cause) {
      db.close();
      throw HomeLock.#refuse(home, file, cause);
    }
    return new HomeLock(file, db);
  }

  static #open(file: string): DatabaseSync {
    try {
      const db = new DatabaseSync(file);
      // Short, not zero: another process between opening and locking (a CLI probing the home) is transient
      // contention and is waited out; a Console holding the home keeps its lock past this and gets a clear error.
      db.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
      db.exec("CREATE TABLE IF NOT EXISTS owner (pid INTEGER)");
      fs.chmodSync(file, 0o600);
      return db;
    } catch (cause) {
      if (/locked|busy/i.test(String((cause as Error).message))) throw cause;
      if (/not a database/i.test(String((cause as Error).message))) throw cause;
      throw new ConsoleError("console.home_invalid", `Could not create ${file}.`, { cause });
    }
  }

  static #refuse(home: string, file: string, cause: unknown): ConsoleError {
    if (cause instanceof ConsoleError) return cause;
    return new ConsoleError("console.home_locked", `Another Console owns ${home}. Stop it first.`, {
      details: { lock: file },
      cause,
    });
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // nothing to roll back
    }
    this.db.close();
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
  // One descriptor for the checks and the read (no check-then-read race), opened without following a symlink, and
  // without blocking, so a FIFO planted at the path is rejected by fstat instead of hanging the server.
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") throw new ConsoleError("console.home_invalid", `${file} is a symbolic link; refusing it.`);
    throw cause;
  }
  try {
    return readOpened(file, fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readOpened(file: string, fd: number): string {
  const stat = fs.fstatSync(fd);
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
  return fs.readFileSync(fd, "utf8");
}

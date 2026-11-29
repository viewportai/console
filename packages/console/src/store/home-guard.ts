import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Whether the daemon on this machine hides Console's home from its agents (DESIGN 11 row 1). A daemon with
 * `child_isolation: "home"` denies its children `~/.viewport/console` and `$VIEWPORT_CONSOLE_HOME` as the daemon sees
 * it; any other Console home is readable by agents, and with it Console's keys and its CLI token.
 *
 * - `memory`: no home on disk.
 * - `default`: `~/.viewport/console`, which every such daemon hides.
 * - `env`: Console's home is `$VIEWPORT_CONSOLE_HOME` in Console's own environment. Console cannot read the daemon's
 *   environment, so this assumes the daemon was started from the same shell (what the docs say to do).
 * - `daemon`: the local daemon listed its read-deny roots (`hello.isolation`) and Console's home is inside one.
 * - `unprotected`: none of the above.
 */
export type HomeCoverage = "memory" | "default" | "env" | "daemon" | "unprotected";

type Env = Readonly<Record<string, string | undefined>>;

function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const same = (a: string, b: string) => path.resolve(a) === path.resolve(b) || real(a) === real(b);

/** True when `child` is `root` or inside it, compared after resolving symlinks. */
export function insideRoot(child: string, root: string): boolean {
  const c = real(child);
  const r = real(root);
  const rel = path.relative(r, c);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * The read-deny roots a daemon lists in `hello.isolation` (daemon 9f3f427: optional, absolute, realpath-resolved),
 * when it does. Undefined: an older daemon that does not say, or a malformed list.
 */
export function isolationRoots(hello: unknown): string[] | undefined {
  const list = (hello as { isolation?: unknown } | null)?.isolation;
  if (!Array.isArray(list)) return undefined;
  const roots = list.filter((r): r is string => typeof r === "string" && path.isAbsolute(r));
  return roots.length === list.length ? roots : undefined;
}

/** The one line that fixes an unprotected home. */
export const exportLine = (home: string) => `export VIEWPORT_CONSOLE_HOME=${home}`;

export function unprotectedHomeMessage(home: string, verified = false): string {
  return verified
    ? `The daemon on this machine does not hide Console's home (${home}) from its agents (it is not in the daemon's read-deny roots), so an agent could read Console's keys and its CLI token. Start the daemon and Console from a shell with \`${exportLine(home)}\` (and no --home), or use the default home.`
    : `Console's home (${home}) is not one the daemon hides from its agents: it hides only ~/.viewport/console and $VIEWPORT_CONSOLE_HOME, so an agent could read Console's keys and its CLI token. Start the daemon and Console from a shell with \`${exportLine(home)}\` (and no --home), or use the default home.`;
}

/** Tracks whether Console's home is hidden from local agents: the interim rule, then the daemon's word once known. */
export class HomeGuard {
  #daemon: boolean | undefined;
  #local = new Set<string>();
  #roots: string[] = [];
  #listeners = new Set<(coverage: HomeCoverage) => void>();

  constructor(
    readonly home: string | null,
    private readonly env: Env,
    private readonly homedir: string = os.homedir(),
  ) {}

  /** Without the daemon's list: the default home, or `$VIEWPORT_CONSOLE_HOME` naming this home. */
  interim(): HomeCoverage {
    if (this.home === null) return "memory";
    if (same(this.home, path.join(this.homedir, ".viewport", "console"))) return "default";
    if (this.env.VIEWPORT_CONSOLE_HOME && same(this.home, this.env.VIEWPORT_CONSOLE_HOME)) return "env";
    return "unprotected";
  }

  /** The daemon's verdict when one was checked, else the interim rule. */
  coverage(): HomeCoverage {
    if (this.home === null) return "memory";
    if (this.#daemon === undefined) return this.interim();
    return this.#daemon ? "daemon" : "unprotected";
  }

  covered(): boolean {
    return this.coverage() !== "unprotected";
  }

  /** Whether the coverage is the local daemon's own word (`hello.isolation`), not the interim rule. */
  verified(): boolean {
    return this.home !== null && this.#daemon !== undefined;
  }

  /** Check a local daemon's `hello`: its `isolation` roots decide when present; otherwise the interim rule. */
  check(hello: unknown): { coverage: HomeCoverage; verified: boolean } {
    if (this.home === null) return { coverage: "memory", verified: false };
    const roots = isolationRoots(hello);
    if (roots === undefined) return { coverage: this.coverage(), verified: false };
    const home = this.home;
    const before = this.coverage();
    this.#roots = roots;
    this.#daemon = roots.some((root) => insideRoot(home, root));
    const after = this.coverage();
    if (after !== before) for (const listener of this.#listeners) listener(after);
    return { coverage: after, verified: true };
  }

  /** The read-deny roots the local daemon listed last (`hello.isolation`), for the source checks. */
  isolationRoots(): readonly string[] {
    return this.#roots;
  }

  /** Remember a daemon id as this machine's daemon (paired locally, or named by its daemon.json). */
  noteLocal(daemonId: string): void {
    this.#local.add(daemonId);
  }

  isLocal(daemonId: string): boolean {
    return this.#local.has(daemonId);
  }

  /** Called when the coverage changes after a daemon's `hello` (a reconnect that no longer lists the home). */
  onChange(listener: (coverage: HomeCoverage) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** The realpath Console sends a local daemon as `console_home`, so the daemon adds it to its deny roots. */
  realHome(): string | undefined {
    return this.home === null ? undefined : real(this.home);
  }
}

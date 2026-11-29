import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Whether daemons on this machine hide Console's home from their agents (DESIGN 11 row 1). A daemon with
 * `child_isolation: "home"` denies its children `~/.viewport/console`, `$VIEWPORT_CONSOLE_HOME` as that daemon sees
 * it, and homes a Console named when pairing with it locally. Any other daemon on the machine hides only
 * `~/.viewport/console`, so the default home is the only one every daemon hides.
 *
 * - `memory`: no home on disk.
 * - `default`: `~/.viewport/console`, which every such daemon hides.
 * - `env`: Console's home is `$VIEWPORT_CONSOLE_HOME` in Console's own environment. Unverified: Console cannot read a
 *   daemon's environment, and a daemon started without that export does not hide it.
 * - `daemon`: this machine's daemon listed its read-deny roots (`hello.isolation`) and Console's home is inside one.
 *   Verified for that daemon only: another daemon on the machine does not hide it.
 * - `unprotected`: none of the above, or the local daemon listed its roots without the home.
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

/** What follows for sign-in links when the home is not one every daemon hides. */
export const CLI_LINKS_CAPPED =
  "So the CLI's token, and every sign-in link it mints, can only read here: no control, approve or admin. To act, use the browser session `serve` opened (its link is never written to disk), stop Console and run the CLI command (it then opens the home itself), or use the default home (~/.viewport/console), the only home every daemon hides.";

/** The refusal a capped CLI token gets for anything beyond reading. */
export const CLI_TOKEN_CAPPED =
  "The CLI's token can only read in this home: Console's home is not one every daemon hides, so an agent of another daemon could read the token. Do this in the browser session `serve` opened (its link is never written to disk), stop Console and run the command again (the CLI then opens the home itself), or use the default home (~/.viewport/console).";

/**
 * One plain sentence or two on what protects Console's home, and what follows: shown by `doctor`, `serve` and the
 * web UI. Undefined for the default home and an in-memory Console, where there is nothing to warn about.
 */
export function homeCoverageWarning(
  coverage: HomeCoverage,
  home: string | null,
  verified: boolean,
): string | undefined {
  if (home === null || coverage === "memory" || coverage === "default") return undefined;
  switch (coverage) {
    case "env":
      return `Unverified: Console's home (${home}) comes from $VIEWPORT_CONSOLE_HOME, and Console cannot check which daemons were started with the same export. A daemon started without it (any daemon you already run, for one) does not hide this home, so its agents could read Console's keys and its CLI token. ${CLI_LINKS_CAPPED}`;
    case "daemon":
      return `This machine's daemon verified that it hides Console's home (${home}) from its agents. Other daemons on this machine hide only ~/.viewport/console, so an agent of a daemon started elsewhere could read this home, including Console's keys and its CLI token. ${CLI_LINKS_CAPPED}`;
    default:
      return `${unprotectedHomeMessage(home, verified)} ${CLI_LINKS_CAPPED}`;
  }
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

  /** The daemon's verdict when one was checked, else the interim rule. The default home stays `default`. */
  coverage(): HomeCoverage {
    if (this.home === null) return "memory";
    if (this.#daemon === undefined) return this.interim();
    if (!this.#daemon) return "unprotected";
    return this.interim() === "default" ? "default" : "daemon";
  }

  /** Whether this machine's daemon hides the home, by its own word or the interim rule. */
  covered(): boolean {
    return this.coverage() !== "unprotected";
  }

  /**
   * Whether every daemon on this machine hides the home: only the default home, or none on disk. Anything kept on
   * disk elsewhere (the CLI token) is readable by agents of a daemon that does not know the home.
   */
  hiddenFromEveryDaemon(): boolean {
    const coverage = this.coverage();
    return coverage === "memory" || coverage === "default";
  }

  /** The warning for this home's coverage, when there is one (see `homeCoverageWarning`). */
  warning(): string | undefined {
    return homeCoverageWarning(this.coverage(), this.home, this.verified());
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

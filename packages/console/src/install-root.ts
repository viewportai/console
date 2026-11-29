import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ConsoleError } from "./errors.js";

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

function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const within = (child: string, root: string): boolean => {
  const rel = path.relative(root, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** The package folder of a module file: the nearest ancestor whose package.json names `name`. */
function packageRootOf(file: string, name: string): string | undefined {
  let dir = path.dirname(file);
  for (;;) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { name?: unknown };
      if (pkg.name === name) return real(dir);
    } catch {
      // keep walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Where `name` resolves from Console's own code, as its package root (real path). */
function resolvedPackageRoot(name: string, from: string): string | undefined {
  for (const specifier of [name, `${name}/package.json`]) {
    try {
      const url = import.meta.resolve(specifier, from);
      if (url.startsWith("file:")) {
        const root = packageRootOf(fileURLToPath(url), name);
        if (root) return root;
      }
    } catch {
      // not resolvable this way: try the next form
    }
  }
  return undefined;
}

const CHECKOUT_MARKERS = [".git", "pnpm-workspace.yaml", "pnpm-lock.yaml", "package-lock.json", "yarn.lock"];

/**
 * The folder that bounds a package and the code it loads. Inside `node_modules` (an installed package): the top-most
 * `node_modules`, which holds every dependency it resolves. Otherwise (a checkout, or a sibling checkout linked by
 * path): the nearest folder with a git checkout, workspace file or lockfile, which holds its `node_modules`. Never
 * your home directory or above it (a dotfiles repo there must not protect everything).
 */
export function checkoutRoot(pkgRoot: string, home: string = os.homedir()): string {
  const parts = pkgRoot.split(path.sep);
  const top = parts.indexOf("node_modules");
  if (top > 0) return parts.slice(0, top + 1).join(path.sep);
  const homeReal = real(home);
  for (const dir of ancestors(pkgRoot)) {
    if (within(homeReal, real(dir))) break;
    if (CHECKOUT_MARKERS.some((m) => fs.existsSync(path.join(dir, m)))) return real(dir);
  }
  return real(pkgRoot);
}

/** Every `link:` target named in a workspace (pnpm-workspace.yaml overrides, each package.json), as real paths. */
function workspaceLinks(workspace: string): string[] {
  const files = [path.join(workspace, "pnpm-workspace.yaml"), path.join(workspace, "package.json")];
  for (const group of ["packages", "examples"]) {
    try {
      for (const entry of fs.readdirSync(path.join(workspace, group), { withFileTypes: true }))
        if (entry.isDirectory()) files.push(path.join(workspace, group, entry.name, "package.json"));
    } catch {
      // no such group
    }
  }
  const out: string[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    // pnpm-workspace.yaml links are relative to the workspace; a package.json's to its own folder.
    const base = file.endsWith(".yaml") ? workspace : path.dirname(file);
    for (const m of text.matchAll(/link:([^"'\s,}]+)/g)) {
      const target = path.resolve(base, m[1]!);
      if (fs.existsSync(target)) out.push(real(target));
    }
  }
  return out;
}

/**
 * Every folder holding code Console runs or builds into what it serves, as real paths, outermost only:
 *
 * - Console's own checkout (its git toplevel or workspace root, `node_modules` included), or for an installed
 *   package the `node_modules` it sits in;
 * - for each runtime dependency as Node resolves it from the running module, the folder that bounds it and its own
 *   dependencies (`checkoutRoot`): a sibling checkout linked by path (core/, hitl/, daemon/) is protected whole,
 *   its `node_modules` included;
 * - every checkout the workspace links by path (pnpm-workspace.yaml overrides, workspace package.json files), such as
 *   evals/, whose viewer is bundled into the web UI by `make build`.
 *
 * Derived from what is actually resolved and linked, not a fixed list.
 */
export function protectedRoots(from: string = path.dirname(fileURLToPath(import.meta.url))): string[] {
  const install = installRoot(from);
  if (!install) return [];
  const own = checkoutRoot(install);
  const roots = new Set<string>([install, own]);
  let deps: string[] = [];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(install, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    deps = Object.keys(pkg.dependencies ?? {});
  } catch {
    deps = [];
  }
  const fromUrl = pathToFileURL(path.join(from, "index.js")).href;
  for (const name of deps) {
    const root = resolvedPackageRoot(name, fromUrl);
    if (root) roots.add(checkoutRoot(root));
  }
  if (!own.split(path.sep).includes("node_modules"))
    for (const target of workspaceLinks(own)) roots.add(checkoutRoot(target));
  // A root inside another adds nothing: keep the outermost.
  const all = [...roots];
  return all.filter((r) => !all.some((o) => o !== r && within(r, o))).sort();
}

type Identity = { dev: number; ino: number };
const identity = (p: string): Identity | undefined => {
  try {
    const st = fs.statSync(p);
    return { dev: st.dev, ino: st.ino };
  } catch {
    return undefined;
  }
};
const sameFile = (a: Identity | undefined, b: Identity | undefined) =>
  a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;

/** `p` and each of its ancestors, up to the filesystem root. */
const ancestors = (p: string): string[] => {
  const out: string[] = [];
  for (let dir = p; ; ) {
    out.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) return out;
    dir = parent;
  }
};

/**
 * The protected root a session in `cwd` could write, when there is one: the cwd is the root, inside it, or contains
 * it (an agent may write anywhere under its cwd). Compared by device and inode, never by spelling, so symbolic
 * links and a case-insensitive volume change nothing. A cwd that does not exist here is judged by its nearest
 * existing ancestor (the daemon would create nothing outside it), and only for "inside".
 */
export function cwdReachesRoots(cwd: string, roots: readonly string[]): string | undefined {
  const resolved = path.resolve(cwd);
  const existing = ancestors(resolved).find((p) => fs.existsSync(p));
  if (!existing) return undefined;
  const cwdChain = ancestors(real(existing)).map(identity);
  const exists = existing === resolved;
  const cwdId = exists ? cwdChain[0] : undefined;
  for (const root of roots) {
    const rootId = identity(root);
    if (!rootId) continue;
    if (cwdChain.some((id) => sameFile(id, rootId))) return root;
    if (exists && ancestors(real(root)).some((p) => sameFile(identity(p), cwdId))) return root;
  }
  return undefined;
}

/** Temp folders every sandboxed agent may write (the daemon allows them): the OS temp dir, /tmp, /var/folders. */
export function agentWritableTempRoots(tmpdir: string = os.tmpdir()): string[] {
  const roots = [tmpdir, "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];
  return [...new Set(roots.flatMap((r) => [path.resolve(r), real(r)]))];
}

/** The temp folder Console's install sits in, when it does: agents can write it whatever their cwd. */
export function installTempRoot(root: string, tmpdir?: string): string | undefined {
  const r = real(root);
  return agentWritableTempRoots(tmpdir).find((t) => within(r, t) || within(root, t));
}

/**
 * The cwd a session is checked with and started in: its real path on this machine, symbolic links resolved once. A
 * relative cwd is refused (it would resolve against Console's own working directory). A cwd that does not exist here
 * is refused for a daemon known to run on this machine (the agent could create it as a link in the window before the
 * spawn); for any other daemon it may be a path on that machine, so it is sent as given and checked by its nearest
 * existing folder here.
 */
export function resolveSessionCwd(cwd: string, local: boolean): string {
  if (!path.isAbsolute(cwd))
    throw new ConsoleError("console.invalid_request", "cwd must be an absolute path.", { details: { cwd } });
  try {
    return fs.realpathSync(cwd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if ((code === "ENOENT" || code === "ENOTDIR") && !local) return path.resolve(cwd);
    throw new ConsoleError(
      "console.invalid_request",
      `The session cwd ${cwd} does not exist on this machine${code && code !== "ENOENT" ? ` (${code})` : ""}. Start the session in an existing project folder.`,
      { details: { reason: "cwd_unresolvable", cwd } },
    );
  }
}

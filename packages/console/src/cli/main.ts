import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { LOCAL_CLI_CREATOR } from "../auth/auth.js";
import type { Scope } from "../auth/principal.js";
import { ConsoleApiError, ConsoleClient } from "../client/index.js";
import { type ConsoleApp, type ConsoleOptions, createConsole } from "../console.js";
import { isConsoleError } from "../errors.js";
import { formatFingerprint } from "../pairing/keys.js";
import { HomeLock, readPrivateFile, resolveHome, writePrivateFile } from "../store/home.js";
import { CLI_LINKS_CAPPED } from "../store/home-guard.js";
import { forgetKeychain } from "../store/identity.js";

/** Where the CLI writes: injectable so tests capture output. */
export interface CliIO {
  out(line: string): void;
  err(line: string): void;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  /** Open a URL in the browser. */
  open?(url: string): void;
  /** Whether a person is at a terminal (stdin is a TTY). `open` opens the browser only then. */
  interactive?: boolean;
  /** Wait for a shutdown signal (serve). */
  untilSignal?(): Promise<void>;
  /** Library options merged into every createConsole (tests). */
  consoleOptions?: Partial<ConsoleOptions>;
}

const USAGE = `viewport-console [command] [options]

  (no command) | serve     run Console in the foreground (opens the browser, pairs the local daemon)
  up | down | logs         run Console as a background service
  open                     print a new single-use sign-in link (and open it, when run in a terminal)
  pair [<link>] [--replace] pair a daemon from a link (--replace: re-pair one already paired); no argument: this machine's
  daemons [rm <id>]        list or remove paired daemons
  sources [add evals <dir> | add receipts <path> | add trajectories <dir> | add hitl --name <n> [--reply-url <u>]
           [--webhook] [--allow-private] | rm <id>]
  tokens [add <name> --scopes read,control [--tenants a,b] | rm <name>]
  receipts [verify | anchor]
  identity                 print Console's fingerprint and where its key is stored
  doctor
  forget --home <dir>      remove that home's keys from the OS keychain (files are left as they are)

Options:
  --home <dir>   Console's home (default VIEWPORT_CONSOLE_HOME, else ~/.viewport/console)
  --host <h>  --port <p>   where serve listens (default 127.0.0.1:7071; --port 0 picks a free port)
  --no-open      do not open the browser        --no-pair     do not pair this machine's daemon
  --no-link      print no sign-in link (what up uses)
  --unprotected-home  pair this machine's daemon even though it does not hide Console's home from its agents
                 (a --home other than ~/.viewport/console and $VIEWPORT_CONSOLE_HOME); CLI sign-in links then leave
                 out approve. Better: export VIEWPORT_CONSOLE_HOME=<dir> for both the daemon and Console.
  --tenants      tokens add: limit the token to these tenants
  --json         machine-readable output`;

interface Flags {
  home?: string;
  host?: string;
  port?: string;
  open: boolean;
  pair: boolean;
  link: boolean;
  replace: boolean;
  unprotectedHome: boolean;
  json: boolean;
  name?: string;
  "reply-url"?: string;
  scopes?: string;
  tenants?: string;
  webhook: boolean;
  allowPrivate: boolean;
}

function parse(argv: string[]): { command: string[]; flags: Flags } {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      home: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      "no-open": { type: "boolean", default: false },
      "no-pair": { type: "boolean", default: false },
      // Accepted and ignored: serve no longer adds sources from the current folder (older scripts still pass it).
      "no-sources": { type: "boolean", default: false },
      "no-link": { type: "boolean", default: false },
      replace: { type: "boolean", default: false },
      "unprotected-home": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      name: { type: "string" },
      "reply-url": { type: "string" },
      scopes: { type: "string" },
      tenants: { type: "string" },
      webhook: { type: "boolean", default: false },
      "allow-private": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) positionals.unshift("help");
  return {
    command: positionals,
    flags: {
      ...(values.home ? { home: values.home } : {}),
      ...(values.host ? { host: values.host } : {}),
      ...(values.port ? { port: values.port } : {}),
      open: !values["no-open"],
      pair: !values["no-pair"],
      link: !values["no-link"],
      replace: values.replace ?? false,
      unprotectedHome: values["unprotected-home"] ?? false,
      json: values.json ?? false,
      ...(values.name ? { name: values.name } : {}),
      ...(values["reply-url"] ? { "reply-url": values["reply-url"] } : {}),
      ...(values.scopes ? { scopes: values.scopes } : {}),
      ...(values.tenants ? { tenants: values.tenants } : {}),
      webhook: values.webhook ?? false,
      allowPrivate: values["allow-private"] ?? false,
    },
  };
}

interface ServerFile {
  url: string;
  pid: number;
  /** The serving process's run id (`/health` sends it back), so `down` never signals a pid that was reused. */
  run?: string;
}

/** `doctor`'s one-line summary of what hides Console's home from agents. */
function coverageLine(report: Record<string, unknown>): string {
  switch (report.home_coverage) {
    case "memory":
      return "in memory (nothing on disk)";
    case "default":
      return "default home (every daemon on this machine hides it)";
    case "env":
      return "unverified ($VIEWPORT_CONSOLE_HOME; daemons started without the export do not hide it)";
    case "daemon":
      return "verified by this machine's daemon only (other daemons do not hide it)";
    default:
      return report.home_coverage_verified ? "unprotected (this machine's daemon does not hide it)" : "unprotected";
  }
}

const CLI_SCOPES: Scope[] = ["read", "control", "admin"];

/** The CLI's own token (`home/cli-token`, 0600, never `approve`, DESIGN 3.5), recreated if the database lost it. */
async function cliToken(app: ConsoleApp, home: string): Promise<string> {
  const file = path.join(home, "cli-token");
  const existing = readPrivateFile(file)?.trim();
  if (
    existing &&
    (await app.services.auth.authenticate({
      headers: new Headers({ authorization: `Bearer ${existing}` }),
      remoteAddress: undefined,
    }))
  )
    return existing;
  app.services.auth.revokeToken("cli");
  const { token } = await app.services.auth.createToken("cli", CLI_SCOPES, { createdBy: LOCAL_CLI_CREATOR });
  fs.rmSync(file, { force: true });
  writePrivateFile(file, `${token}\n`);
  return token;
}

/** A client to the running server (via `home/server.json`), else to an in-process Console on the same home. */
async function clientFor(
  home: string,
  io: CliIO,
): Promise<{ client: ConsoleClient; close(): Promise<void>; running: boolean }> {
  const serverFile = path.join(home, "server.json");
  const token = readPrivateFile(path.join(home, "cli-token"))?.trim();
  if (fs.existsSync(serverFile) && token) {
    const server = JSON.parse(fs.readFileSync(serverFile, "utf8")) as ServerFile;
    const client = new ConsoleClient({ url: server.url, token });
    try {
      await client.me();
      return { client, close: async () => {}, running: true };
    } catch {
      // stale server.json: fall through to in-process
    }
  }
  const app = await createConsole({ home, env: io.env, ...(io.consoleOptions ?? {}) });
  const cli = await cliToken(app, home);
  const base = app.url;
  // No server runs: this process opened the home itself, which needs write access no sandboxed agent of another daemon
  // has, so its requests are trusted and the CLI token keeps its full scopes (never through the network).
  const client = new ConsoleClient({
    url: base,
    token: cli,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
      app.fetch(new Request(input, init), { trustedLocal: true })) as typeof fetch,
  });
  return { client, close: () => app.close(), running: false };
}

export async function runCli(argv: string[], io: CliIO): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    io.err((error as Error).message);
    io.err(USAGE);
    return 2;
  }
  const { command, flags } = parsed;
  const [verb = "serve", ...rest] = command;
  const home = resolveHome({ ...(flags.home ? { home: flags.home } : {}), env: io.env });
  const print = (value: unknown, human: () => void) => (flags.json ? io.out(JSON.stringify(value, null, 2)) : human());
  try {
    switch (verb) {
      case "help":
        io.out(USAGE);
        return 0;
      case "serve":
        return await serve(home, flags, io);
      case "up":
        return up(home, flags, io);
      case "forget":
        return await forget(home, flags, io);
      case "down":
        return await down(home, io);
      case "logs": {
        const file = path.join(home, "console.log");
        io.out(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "No logs yet.");
        return 0;
      }
    }
    const { client, close, running } = await clientFor(home, io);
    try {
      switch (verb) {
        case "open": {
          const { url, warning } = await client.request<{ url: string; warning?: string }>(
            "POST",
            "/api/v1/login/links",
          );
          if (warning) io.err(`warning: ${warning}`);
          // The link is single use: open the browser only for a person at a terminal, never for a script that
          // captures the printed link. Once the browser signs in with it, the printed copy is used up, so say so.
          if (flags.open && io.interactive && io.open) {
            io.open(url);
            io.out("Opened a single-use sign-in link in your browser. For a link to paste elsewhere: open --no-open");
          } else io.out(url);
          return 0;
        }
        case "pair": {
          const result = rest[0]
            ? flags.replace
              ? await client.request<Awaited<ReturnType<typeof client.daemons.pair>>>("POST", "/api/v1/daemons", {
                  body: { link: rest[0], replace: true },
                })
              : await client.daemons.pair(rest[0])
            : await client.daemons.pairLocal({ unprotectedHome: flags.unprotectedHome });
          print(result, () => {
            io.out(
              `Paired ${result.daemon.name ?? "daemon"}  ${result.daemon_fingerprint.join(" ")}  ${result.daemon.role}`,
            );
            io.out(`This Console  ${result.console_fingerprint.join(" ")}`);
            for (const warning of result.warnings) io.err(`warning: ${warning}`);
          });
          return 0;
        }
        case "daemons": {
          if (rest[0] === "rm" && rest[1]) {
            const result = await client.daemons.remove(rest[1]);
            print(result, () =>
              io.out(result.left ? "Removed." : `Removed here. The daemon was offline; on it run: ${result.command}`),
            );
            return 0;
          }
          const daemons = await client.daemons.list();
          print(daemons, () => {
            if (daemons.length === 0) io.out("No paired daemons. Run `viewport-console pair`.");
            for (const d of daemons)
              io.out(
                `${d.connection.status.padEnd(9)} ${(d.name ?? "-").padEnd(16)} ${formatFingerprint(d.daemon_id)}  ${d.role}`,
              );
          });
          return 0;
        }
        case "sources":
          return await sources(client, rest, flags, io, print, running);
        case "tokens": {
          if (rest[0] === "add" && rest[1]) {
            const scopes = (flags.scopes ?? "read").split(",").map((s) => s.trim()) as Scope[];
            const result = await client.tokens.create(rest[1], scopes, flags.tenants?.split(","));
            print(result, () => {
              io.out(result.token);
              io.err("Shown once. Store it now.");
            });
            return 0;
          }
          if (rest[0] === "rm" && rest[1]) {
            await client.tokens.revoke(rest[1]);
            io.out("Revoked.");
            return 0;
          }
          const tokens = await client.tokens.list();
          print(tokens, () => {
            for (const t of tokens) io.out(`${String(t.name).padEnd(20)} ${(t.scopes as string[]).join(",")}`);
          });
          return 0;
        }
        case "receipts": {
          if (rest[0] === "anchor") {
            const anchor = await client.receipts.anchor();
            print(anchor, () =>
              io.out(anchor ? `${anchor.digest}  seq ${anchor.seq}  ${anchor.at}` : "The chain is empty."),
            );
            return 0;
          }
          const result = await client.receipts.verify();
          print(result, () =>
            io.out(
              result.ok
                ? `Verified ${result.count} entries, head ${result.head?.digest ?? "(empty)"}`
                : `Broken at seq ${result.error?.seq}: ${result.error?.reason}`,
            ),
          );
          return result.ok ? 0 : 1;
        }
        case "identity": {
          if (rest[0] === "rotate") {
            io.err(
              "Rotating the identity means pairing every daemon again; stop Console and use the library API (identity rotate is v1 manual).",
            );
            return 2;
          }
          const identity = await client.identity();
          print(identity, () => io.out(`${identity.fingerprint}  (${identity.storage})`));
          return 0;
        }
        case "doctor": {
          const report = await client.doctor();
          print(report, () => {
            io.out(`home              ${report.home}`);
            io.out(`auth              ${report.auth_mode}`);
            io.out(`identity storage  ${report.identity_storage}`);
            io.out(`secrets encrypted ${report.secrets_encrypted}`);
            io.out(`home coverage     ${coverageLine(report)}`);
            io.out(`cli token         ${report.cli_token === "full" ? "full" : "read only (and the links it mints)"}`);
            for (const w of report.warnings as string[]) io.err(`warning: ${w}`);
          });
          return 0;
        }
        default:
          io.err(`Unknown command ${verb}.`);
          io.err(USAGE);
          return 2;
      }
    } finally {
      await close();
    }
  } catch (error) {
    if (error instanceof ConsoleApiError || isConsoleError(error)) {
      io.err(`${(error as { code: string }).code}: ${(error as Error).message}`);
      return 1;
    }
    throw error;
  }
}

async function sources(
  client: ConsoleClient,
  rest: string[],
  flags: Flags,
  io: CliIO,
  print: (value: unknown, human: () => void) => void,
  running: boolean,
): Promise<number> {
  if (rest[0] === "add") {
    const kind = rest[1];
    const input =
      kind === "evals" && rest[2]
        ? { kind: "evals" as const, dir: path.resolve(io.cwd, rest[2]), ...(flags.name ? { name: flags.name } : {}) }
        : kind === "receipts" && rest[2]
          ? {
              kind: "receipts" as const,
              path: path.resolve(io.cwd, rest[2]),
              ...(flags.name ? { name: flags.name } : {}),
            }
          : kind === "trajectories" && rest[2]
            ? {
                kind: "trajectories" as const,
                dir: path.resolve(io.cwd, rest[2]),
                ...(flags.name ? { name: flags.name } : {}),
              }
            : kind === "hitl" && flags.name
              ? {
                  kind: "hitl" as const,
                  name: flags.name,
                  ...(flags["reply-url"] ? { reply_url: flags["reply-url"] } : {}),
                  ...(flags.webhook ? { protocol: "webhook" as const } : {}),
                  ...(flags.allowPrivate ? { allow_private: true } : {}),
                }
              : undefined;
    if (!input) {
      io.err(
        "Usage: sources add evals <dir> | add receipts <path> | add trajectories <dir> | add hitl --name <n> [--reply-url <u>] [--webhook] [--allow-private]",
      );
      return 2;
    }
    const result = await client.sources.add(input);
    print(result, () => {
      io.out(`${result.source.id}  ${result.source.kind}  ${result.source.name}`);
      if (result.console_url) io.out(`VIEWPORT_HITL_CONSOLE_URL=${result.console_url}   (shown once)`);
      if (result.webhook) {
        io.out(`webhook url     ${result.webhook.url}`);
        io.out(`webhook secret  ${result.webhook.secret}   (shown once)`);
      }
      // Without a running server the URL names the configured address, which `serve --port 0` will not use.
      if (!running && (result.console_url || result.webhook))
        io.err(
          `note: no Console is running on this home, so the URL uses the configured address (${new URL(result.console_url ?? result.webhook!.url).host}). Start Console on that port (serve without --port 0), or set public_url, before the gate sends to it.`,
        );
    });
    return 0;
  }
  if (rest[0] === "rm" && rest[1]) {
    await client.sources.remove(rest[1]);
    io.out("Removed.");
    return 0;
  }
  const list = await client.sources.list();
  print(list, () => {
    for (const s of list) io.out(`${s.id.padEnd(32)} ${s.kind.padEnd(13)} ${s.name}`);
  });
  return 0;
}

async function serve(home: string, flags: Flags, io: CliIO): Promise<number> {
  const app = await createConsole({
    home,
    env: io.env,
    ...(flags.host ? { host: flags.host } : {}),
    ...(flags.port ? { port: Number(flags.port) } : {}),
    ...(io.consoleOptions ?? {}),
  });
  try {
    const listening = await app.listen();
    await cliToken(app, home);
    writePrivateFile(
      path.join(home, "server.json.tmp-swap"),
      JSON.stringify({ url: listening.url, pid: process.pid, run: app.services.runId } satisfies ServerFile),
    );
    fs.renameSync(path.join(home, "server.json.tmp-swap"), path.join(home, "server.json"));
    io.out(`Viewport Console  ${listening.url}`);
    let refusedHome = false;
    if (flags.pair && app.services.config.auto_pair) {
      try {
        const paired = await app.daemons.pairLocal({ keep: true, allowUnprotectedHome: flags.unprotectedHome });
        if (paired.kept)
          io.out(
            `This machine's daemon is paired  ${paired.daemon.name ?? ""}  ${paired.daemon_fingerprint.join(" ")}  ${paired.daemon.role}  since ${paired.daemon.paired_at}`,
          );
        else {
          io.out(
            `Paired this machine's daemon  ${paired.daemon.name ?? ""}  ${paired.daemon_fingerprint.join(" ")}  ${paired.daemon.role}`,
          );
          io.out("Undo: viewport-console daemons rm <id>, or run with --no-pair.");
        }
        for (const warning of paired.warnings) io.err(`warning: ${warning}`);
      } catch (error) {
        if (isConsoleError(error, "console.home_unprotected")) {
          refusedHome = true;
          io.err(`Did not pair this machine's daemon: ${error.message}`);
        } else if (!isConsoleError(error, "console.not_found"))
          io.err(`Could not pair the local daemon: ${(error as Error).message}`);
      }
    }
    // A home not every daemon hides (DESIGN 11 row 1), whether or not a daemon was paired just now. The refusal
    // above already said why the home is unprotected; the cap on CLI links still follows.
    if (!app.services.homeGuard.hiddenFromEveryDaemon())
      io.err(`warning: ${refusedHome ? CLI_LINKS_CAPPED : app.services.homeGuard.warning()}`);
    // Later, a reconnect of this machine's daemon that changes its word says so here too.
    app.services.homeGuard.onChange(() => {
      const warning = app.services.homeGuard.warning();
      if (warning) io.err(`warning: ${warning}`);
    });
    // Sources are only ever added explicitly (`sources add`, console.yaml): serve never registers anything from the
    // current folder, where an agent could plant a symlink to a directory that holds keys.
    // `up` runs serve with --no-link: a sign-in link is a credential and its output goes to console.log.
    if (app.services.auth.mode === "local" && !flags.link) io.out("Sign in: run `viewport-console open`.");
    else if (app.services.auth.mode === "local") {
      const link = await app.signInLink();
      // As with `open`: a link the browser already used is no use to print, so print it only when not opening.
      if (flags.open && io.open && io.interactive) {
        io.open(link);
        io.out("Sign in: opened in your browser (single use). `viewport-console open --no-open` prints another link.");
      } else io.out(`Sign in: ${link}`);
    }
    await (io.untilSignal?.() ?? new Promise<void>(() => {}));
    return 0;
  } finally {
    fs.rmSync(path.join(home, "server.json"), { force: true });
    await app.close();
  }
}

/**
 * `forget --home <dir>`: remove the home's keys from the OS keychain, which `rm -rf` of the home leaves behind. It
 * never deletes files and needs an explicit `--home`, so the default home's identity is never forgotten by accident.
 */
async function forget(home: string, flags: Flags, io: CliIO): Promise<number> {
  if (!flags.home) {
    io.err("forget needs an explicit --home <dir>: it removes that home's keys from the OS keychain.");
    return 2;
  }
  if (fs.existsSync(path.join(home, "server.json"))) {
    io.err(`A Console may be running on ${home}. Stop it first (viewport-console --home ${home} down).`);
    return 1;
  }
  const removed = await forgetKeychain(home);
  io.out(
    removed.length > 0
      ? `Removed ${removed.join(" and ")} from the keychain for ${path.resolve(home)}.`
      : `No keychain entries for ${path.resolve(home)}.`,
  );
  if (fs.existsSync(home)) io.out(`Files are left as they are: delete ${home} yourself if you no longer need it.`);
  return 0;
}

function up(home: string, flags: Flags, io: CliIO): number {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const log = fs.openSync(path.join(home, "console.log"), "a", 0o600);
  const args = [
    process.argv[1]!,
    "serve",
    "--no-open",
    "--no-link",
    "--home",
    home,
    ...(flags.port ? ["--port", flags.port] : []),
    ...(flags.pair ? [] : ["--no-pair"]),
    ...(flags.unprotectedHome ? ["--unprotected-home"] : []),
  ];
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ["ignore", log, log],
    env: io.env as NodeJS.ProcessEnv,
  });
  child.unref();
  io.out(`Started (pid ${child.pid}). Sign in: viewport-console open. Logs: viewport-console logs`);
  return 0;
}

/**
 * Stop the Console serving this home, only once it is proven to be the process in server.json: the home's lock must
 * be held (a free lock means no Console runs on this home, so the file is stale), and `/health` at the recorded URL
 * must answer with the recorded run id. A server.json left by a crash, OOM kill or reboot names a pid the OS may have
 * given to anything else; it is removed and nothing is signalled.
 */
async function down(home: string, io: CliIO): Promise<number> {
  const file = path.join(home, "server.json");
  if (!fs.existsSync(file)) {
    io.out("Console is not running.");
    return 0;
  }
  const stale = (why: string) => {
    fs.rmSync(file, { force: true });
    io.out(`Console was not running (${why}); removed a stale server.json and signalled nothing.`);
    return 0;
  };
  let server: ServerFile;
  try {
    server = JSON.parse(fs.readFileSync(file, "utf8")) as ServerFile;
  } catch {
    return stale("server.json is unreadable");
  }
  try {
    HomeLock.acquire(home).release();
    return stale("nothing holds the home's lock");
  } catch {
    // Held: a Console runs on this home. Check it is the one server.json names.
  }
  let run: string | null = null;
  try {
    run = (await fetch(new URL("/health", server.url), { signal: AbortSignal.timeout(2000) })).headers.get(
      "x-viewport-console-run",
    );
  } catch {
    run = null;
  }
  if (!server.run || run !== server.run || !Number.isInteger(server.pid) || server.pid <= 0)
    return stale("the Console holding the home is not the one server.json names");
  try {
    process.kill(server.pid, "SIGTERM");
    io.out(`Stopped (pid ${server.pid}).`);
  } catch {
    return stale(`pid ${server.pid} is gone`);
  }
  return 0;
}

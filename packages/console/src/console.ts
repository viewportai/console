import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { JWTVerifyGetKey } from "jose";
import { Auth, type AuthMode } from "./auth/auth.js";
import { type Principal, tokenPrincipal } from "./auth/principal.js";
import {
  cloudflareAccessProof,
  headerProof,
  type IdentityProof,
  type TailscaleLocalApi,
  tailscaleProof,
  tailscaleSocket,
} from "./auth/proxy.js";
import { EventCache, type EventCacheOptions, type Redactor } from "./cache/event-cache.js";
import { loadOrCreateMaskKey } from "./cache/mask.js";
import { type Clock, isoAt, systemClock } from "./clock.js";
import { type ConfigFile, isLoopback, type ResolvedConfig, readConfigFile, resolveConfig } from "./config/config.js";
import { clientNetwork, localDaemonHome, readDaemonState } from "./daemons/client-network.js";
import { DaemonHub } from "./daemons/hub.js";
import { loopbackFor, Pairing, type PairLocalOptions } from "./daemons/pairing.js";
import { DaemonRegistry } from "./daemons/registry.js";
import { SessionStore } from "./daemons/session-store.js";
import type { Lookup } from "./daemons/ssrf.js";
import type { DaemonNetwork } from "./daemons/transport.js";
import { ConsoleError } from "./errors.js";
import { type IdGenerator, ulidIds } from "./ids.js";
import { Inbox } from "./inbox/inbox.js";
import { protectedRoots } from "./install-root.js";
import { ConsoleChain } from "./receipts/chain.js";
import { createApp } from "./server/app.js";
import { type Listening, listen } from "./server/listen.js";
import { type Origins, originsFor } from "./server/security.js";
import { loadWebBundle, type WebBundle } from "./server/web-bundle.js";
import { HitlHooks } from "./sources/hitl-hooks.js";
import { HitlStores } from "./sources/hitl-store.js";
import { ReceiptSources } from "./sources/receipt-sources.js";
import { type SourceInput, SourceRegistry } from "./sources/registry.js";
import { Database } from "./store/db.js";
import { assertSafeHome, ensureHome, HomeLock, resolveHome } from "./store/home.js";
import { HomeGuard } from "./store/home-guard.js";
import {
  type ConsoleIdentity,
  type IdentityVault,
  loadOrCreateIdentity,
  memoryVault,
  probeKeychain,
} from "./store/identity.js";
import { Retention } from "./store/retention.js";
import { loadOrCreateReviewKey, type ReviewKey } from "./store/review-key.js";
import { type SecretBox, secretBox } from "./store/secrets.js";
import { resealPlaintext } from "./store/secrets-audit.js";
import { chooseVault } from "./store/vault-choice.js";

export interface ConsoleOptions {
  /** Console's home. Default `~/.viewport/console` (`VIEWPORT_CONSOLE_HOME`). `false`: everything in memory. */
  home?: string | false;
  /** Tests only: allow a home inside the cwd or the temp dir. */
  allowUnsafeHome?: boolean;
  /** Inline config, merged over `home/console.yaml` (same shape). */
  config?: ConfigFile;
  /** Environment to read `VIEWPORT_CONSOLE_*` from. Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  host?: string;
  port?: number;
  publicUrl?: string;
  auth?: AuthMode;
  /** How Console reaches daemons. Default: the daemon's client (Direct and Relay) and the local socket. */
  network?: DaemonNetwork;
  /** Where the identity key lives. Default: OS keychain when available, else `home/identity.json`. */
  identityVault?: IdentityVault;
  /** `VIEWPORT_CONSOLE_ENCRYPTION_KEY`: 32 bytes, base64url or hex. */
  encryptionKey?: string;
  cache?: EventCacheOptions;
  /** Redaction hook for cached and forwarded events (`false`: none, not even the built-in one). */
  redact?: Redactor | false;
  /** Outbound HTTP (HITL replies). */
  fetch?: typeof fetch;
  /** Name resolution for the SSRF checks on HITL reply URLs. Default: the system resolver. */
  lookup?: Lookup;
  /** Proxy-mode proof override (tests); else built from `auth` config. */
  proof?: IdentityProof;
  tailscale?: TailscaleLocalApi;
  /** This machine's own addresses, for the Tailscale proof (tests); else every interface's. */
  localAddresses?: () => Iterable<string>;
  /** Test hook: called with the resolved session cwd after Console checked it, before it sends session.start. */
  onCwdChecked?: (cwd: string) => void;
  /** Folders of code Console runs (tests); else derived from what the running module resolves. */
  protectedRoots?: readonly string[];
  cloudflareKeys?: JWTVerifyGetKey;
  /** The header proxy secret; default env `VIEWPORT_CONSOLE_PROXY_SECRET`. */
  proxySecret?: string;
  clock?: Clock;
  ids?: IdGenerator;
  random?: () => number;
  /** Built web UI to serve. Default `dist/web` next to this package, when present. */
  webRoot?: string | false;
  logger?: { warn(message: string, fields?: Record<string, unknown>): void };
}

/** Every long-lived component, wired (DESIGN 3.2). */
export interface ConsoleServices {
  config: ResolvedConfig;
  home: string | null;
  db: Database;
  clock: Clock;
  ids: IdGenerator;
  box: SecretBox;
  identity: ConsoleIdentity;
  identityVault: IdentityVault;
  auth: Auth;
  registry: DaemonRegistry;
  sessions: SessionStore;
  cache: EventCache;
  hub: DaemonHub;
  pairing: Pairing;
  chain: ConsoleChain;
  sources: SourceRegistry;
  receipts: ReceiptSources;
  /** HITL stores opened read-only (DESIGN 6.1). */
  stores: HitlStores;
  inbox: Inbox;
  hooks: HitlHooks;
  origins: Origins;
  /** A random id for this process's run: `/health` sends it, `serve` records it, `down` checks it before signalling. */
  runId: string;
  /**
   * Whether a paired daemon is known to run on this machine: paired locally, named by this machine's daemon.json,
   * or reached over loopback. False means unknown, not remote.
   */
  isLocalDaemon: (daemonId: string) => boolean;
  /** Test hook: called with the resolved cwd after Console checked it and before it sends session.start. */
  onCwdChecked?: (cwd: string) => void;
  /** Folders holding code Console runs (install-root.ts), computed once; no session may start in or around them. */
  protectedRoots: () => readonly string[];
  /** The built web UI, read into memory at start (never read from disk per request). */
  web: WebBundle | undefined;
  /** Whether the local daemon hides this home from its agents (DESIGN 11 row 1). */
  homeGuard: HomeGuard;
  /** Attributes library calls (`app.inbox.answer(...)` from code). */
  system: Principal;
}

export interface ConsoleApp {
  /** Fetch-native handler: mount it in any host (DESIGN 3.2 `Api`). */
  fetch(request: Request, env?: unknown): Promise<Response>;
  /** Bind the HTTP server and the live WebSocket. Refuses a non-loopback host in `local` mode. */
  listen(options?: { host?: string; port?: number }): Promise<Listening>;
  readonly url: string;
  readonly identity: ConsoleIdentity;
  readonly services: ConsoleServices;
  sources: {
    add(input: SourceInput): ReturnType<SourceRegistry["add"]>;
    list: SourceRegistry["list"];
    remove(id: string): boolean;
    rotateSecret(id: string): ReturnType<SourceRegistry["rotateSecret"]>;
  };
  daemons: {
    pair(link: string, options?: { replace?: boolean }): ReturnType<Pairing["pair"]>;
    pairLocal(options?: PairLocalOptions): ReturnType<Pairing["pairLocal"]>;
    preview(link: string): ReturnType<Pairing["preview"]>;
    list(): ReturnType<DaemonHub["view"]>[];
    remove(daemonId: string): ReturnType<Pairing["unpair"]>;
  };
  tokens: {
    create(
      name: string,
      scopes: Parameters<Auth["createToken"]>[1],
      tenants?: string[] | null,
    ): ReturnType<Auth["createToken"]>;
    list(): ReturnType<Auth["tokens"]>;
    revoke(name: string): boolean;
  };
  /** A one-time sign-in link for local mode (`viewport-console open`). */
  signInLink(): Promise<string>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

function defaultWebRoot(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    path.join(here, "web"),
    path.join(here, "..", "dist", "web"),
    path.join(here, "..", "..", "dist", "web"),
  ]) {
    if (fs.existsSync(path.join(candidate, "index.html"))) return candidate;
  }
  return undefined;
}

/**
 * Create a Console: what the CLI runs, what tests and examples use, what a host app can mount (DESIGN 1.3).
 *
 *   const app = await createConsole();
 *   await app.sources.add({ kind: "evals", dir: ".viewport/evals/runs" });
 *   await app.listen();
 */
export async function createConsole(options: ConsoleOptions = {}): Promise<ConsoleApp> {
  const env = options.env ?? process.env;
  const clock = options.clock ?? systemClock;
  const ids = options.ids ?? ulidIds(clock);
  let home: string | null = null;
  let lock: HomeLock | undefined;
  if (options.home !== false) {
    home = resolveHome({ ...(options.home ? { home: options.home } : {}), env });
    assertSafeHome(home, { allowUnsafeHome: options.allowUnsafeHome ?? false, env });
    ensureHome(home);
    lock = HomeLock.acquire(home);
  }
  try {
    const file = home ? readConfigFile(home) : {};
    const config = resolveConfig({ ...file, ...(options.config ?? {}) }, env, {
      ...(options.host ? { host: options.host } : {}),
      ...(options.port !== undefined ? { port: options.port } : {}),
      ...(options.publicUrl ? { publicUrl: options.publicUrl } : {}),
      ...(options.auth ? { authMode: options.auth } : {}),
    });
    const box = await secretBox(options.encryptionKey ?? env.VIEWPORT_CONSOLE_ENCRYPTION_KEY);
    const db = Database.open(home ? path.join(home, "console.db") : ":memory:");
    if (home)
      for (const f of ["console.db", "console.db-wal", "console.db-shm"])
        fs.existsSync(path.join(home, f)) && fs.chmodSync(path.join(home, f), 0o600);
    const identityVault = options.identityVault ?? (home ? await chooseVault(home, db, box) : memoryVault());
    const identity = await loadOrCreateIdentity(identityVault);
    // Plaintext left from before an encryption key was set is sealed now.
    await resealPlaintext(db, box, home, identityVault);
    const now = () => isoAt(clock.now());

    const proof = options.proof ?? buildProof(config, options, env);
    // Whether daemons hide Console's home: decides the CLI token's scopes (read only in a home not every daemon hides).
    const homeGuard = new HomeGuard(home, env);
    const auth = new Auth(db, clock, {
      mode: config.auth.mode,
      cliCapped: () => !homeGuard.hiddenFromEveryDaemon(),
      ...(proof ? { proof } : {}),
      ...(config.auth.default_role ? { defaultRole: config.auth.default_role } : {}),
    });
    for (const [id, user] of Object.entries(config.users)) auth.upsertUser(id, user.role, user.tenants, "config");
    // A user removed from console.yaml is removed here too, with their sessions.
    auth.pruneConfigUsers(Object.keys(config.users));

    const registry = new DaemonRegistry(db, box, now);
    const sessions = new SessionStore(db, now);
    // Approval markers are keyed per home: approvers can tell masked values apart, nobody can brute-force them.
    const maskKey = await loadOrCreateMaskKey(db, box);
    const cache = new EventCache(db, clock, {
      maskKey,
      ...(options.cache ?? {}),
      output: options.cache?.output ?? config.cache.output,
      ...(options.redact !== undefined ? { redact: options.redact } : {}),
    });
    const network =
      options.network ??
      clientNetwork({
        store: registry.pairedDaemonStore(() => identity.peerId),
        // The daemon on this machine: `daemon.home` in config, else VIEWPORT_HOME (the daemon's own override).
        ...((config.daemon.home ?? env.VIEWPORT_HOME)
          ? { daemonHome: (config.daemon.home ?? env.VIEWPORT_HOME)! }
          : {}),
      });
    // The web UI is read once, now: a later write to dist/web (by anything that can write Console's install)
    // changes nothing served until a restart.
    let roots: readonly string[] | undefined;
    const webRootPath = options.webRoot === false ? undefined : (options.webRoot ?? defaultWebRoot());
    const webBundle =
      webRootPath && fs.existsSync(path.join(webRootPath, "index.html")) ? loadWebBundle(webRootPath) : undefined;
    const isLocalDaemon = (daemonId: string) =>
      homeGuard.isLocal(daemonId) ||
      (!options.network &&
        readDaemonState(localDaemonHome(config.daemon.home ?? env.VIEWPORT_HOME)).daemonId === daemonId);
    const hub = new DaemonHub({
      network,
      identity,
      registry,
      sessions,
      cache,
      clock,
      ...(options.random ? { random: options.random } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
      // On every (re)connect of this machine's daemon: does it still hide Console's home? A daemon that lists its
      // deny roots without the home marks it unprotected (no approve-capable CLI links, a warning); the connection
      // stays up. A daemon that lists nothing leaves the current rule in place.
      onHello: (daemonId, hello) => {
        if (hello.child_isolation === "home" && isLocalDaemon(daemonId)) homeGuard.check(hello);
      },
      // Only for the real network: the daemon on this machine records where it listens in daemon.json.
      ...(options.network
        ? {}
        : {
            localDirect: (daemonId: string) => {
              const state = readDaemonState(localDaemonHome(config.daemon.home ?? env.VIEWPORT_HOME));
              return state.daemonId === daemonId && typeof state.directUrl === "string"
                ? loopbackFor(state.directUrl)
                : undefined;
            },
          }),
    });
    const pairing = new Pairing({
      hub,
      registry,
      identity,
      homeGuard,
      ...(config.daemon.local_direct_url ? { localDirectUrl: config.daemon.local_direct_url } : {}),
    });
    const chain = new ConsoleChain(db, clock, ids);
    const origins = originsFor(config.port, config.public_url);
    // Where gates and links reach Console: `public_url`, else the bound address (the port may be ephemeral).
    let boundUrl: string | undefined;
    const baseUrl = () =>
      config.public_url ??
      boundUrl ??
      `http://${config.host.includes(":") ? `[${config.host}]` : config.host}:${config.port}`;
    let reviewKeyPromise: Promise<ReviewKey> | undefined;
    // With the identity in the keychain, the review key lives there too. A keychain that fails to read the review key
    // must never lead to minting a new one (gates trust the old public key): the first use refuses instead.
    const reviewProbe =
      home && identityVault.kind === "keychain"
        ? await probeKeychain("viewport-console-review", path.resolve(home))
        : undefined;
    const reviewKey = () =>
      (reviewKeyPromise ??=
        reviewProbe?.state === "unavailable"
          ? Promise.reject(
              new ConsoleError(
                "console.identity_invalid",
                "The OS keychain could not read Console's review key. Unlock the keychain and restart Console; it will not create a new review key, which would make every HITL gate reject its answers.",
                { details: { keychain: "unavailable" }, cause: reviewProbe.cause },
              ),
            )
          : loadOrCreateReviewKey(db, box, reviewProbe?.state === "ok" ? reviewProbe.entry : undefined));
    // No source may overlap a directory that holds keys (DESIGN 11 row 1), whatever a symlink says.
    const keyRoots = () =>
      [
        home,
        config.daemon.home ?? env.VIEWPORT_HOME,
        path.join(os.homedir(), ".viewport", "daemon"),
        path.join(os.homedir(), ".viewport", "console"),
        path.join(os.homedir(), ".viewport", "viewer"),
        ...homeGuard.isolationRoots(),
      ].filter((p): p is string => typeof p === "string" && p.length > 0);
    const sources = new SourceRegistry(db, box, clock, ids, baseUrl, reviewKey, options.lookup, keyRoots);
    for (const source of config.sources) await sources.add(source as SourceInput);
    const stores = new HitlStores((source) => sources.storeTarget(source));
    const receipts = new ReceiptSources(chain, sources, stores);
    const inbox = new Inbox({
      reviewKey,
      db,
      hub,
      registry,
      cache,
      chain,
      sources,
      clock,
      ids,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.lookup ? { lookup: options.lookup } : {}),
      ...(options.random ? { random: options.random } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
    });
    const hooks = new HitlHooks(db, sources, inbox, clock, reviewKey);
    const services: ConsoleServices = {
      config,
      home,
      db,
      clock,
      ids,
      box,
      identity,
      identityVault,
      auth,
      registry,
      sessions,
      cache,
      hub,
      pairing,
      chain,
      sources,
      receipts,
      stores,
      inbox,
      hooks,
      origins,
      homeGuard,
      web: webBundle,
      runId: randomUUID(),
      isLocalDaemon: (daemonId: string) => {
        if (isLocalDaemon(daemonId)) return true;
        const direct = registry.get(daemonId)?.direct_url;
        if (!direct) return false;
        try {
          const host = new URL(direct).hostname.replace(/^\[|\]$/g, "");
          return host === "localhost" || host === "::1" || /^127\./.test(host);
        } catch {
          return false;
        }
      },
      ...(options.onCwdChecked ? { onCwdChecked: options.onCwdChecked } : {}),
      protectedRoots: () => (roots ??= options.protectedRoots ?? protectedRoots()),
      system: tokenPrincipal("app", ["read", "control", "approve", "admin"], null),
    };

    await hub.start();
    await pairing.resumePending();
    await inbox.drain();
    const retention = new Retention({ clock, sessions, cache, inbox, retention: config.retention });
    retention.start();
    const app = createApp(services);
    let listening: Listening | undefined;
    let closed = false;

    const console_: ConsoleApp = {
      fetch: (request, envArg) => Promise.resolve(app.fetch(request, envArg)),
      get url() {
        return listening?.url ?? baseUrl();
      },
      identity,
      services,
      async listen(o = {}) {
        if (listening) return listening;
        const host = o.host ?? config.host;
        const port = o.port ?? config.port;
        if (config.auth.mode === "local" && !isLoopback(host))
          throw new ConsoleError(
            "console.config_invalid",
            `Local mode binds loopback only; ${host} is not. Use a proxy auth mode (DESIGN 3.4).`,
          );
        listening = await listen(services, app, { host, port });
        boundUrl = listening.url;
        // The bound port may be ephemeral: Host and Origin checks follow it.
        services.origins = originsFor(listening.port, config.public_url);
        return listening;
      },
      sources: {
        add: (input) => sources.add(input),
        list: (kind) => sources.list(kind),
        remove: (id) => sources.remove(id),
        rotateSecret: (id) => sources.rotateSecret(id),
      },
      daemons: {
        pair: (link, options) => pairing.pair(link, options),
        pairLocal: (options) => pairing.pairLocal(options),
        preview: (link) => pairing.preview(link),
        list: () => registry.list().map((r) => hub.view(r)),
        remove: (id) => pairing.unpair(id),
      },
      tokens: {
        create: (name, scopes, tenants = null) => auth.createToken(name, scopes, { tenants, createdBy: "console:app" }),
        list: () => auth.tokens(),
        revoke: (name) => auth.revokeToken(name),
      },
      async signInLink() {
        const token = await auth.mintSignIn();
        return `${listening?.url ?? baseUrl()}/login#t=${token}`;
      },
      async close() {
        if (closed) return;
        closed = true;
        await listening?.close();
        retention.stop();
        inbox.close();
        await hub.close();
        await stores.close();
        db.close();
        lock?.release();
      },
      [Symbol.asyncDispose]() {
        return console_.close();
      },
    };
    return console_;
  } catch (error) {
    lock?.release();
    throw error;
  }
}

function buildProof(
  config: ResolvedConfig,
  options: ConsoleOptions,
  env: Readonly<Record<string, string | undefined>>,
): IdentityProof | undefined {
  switch (config.auth.mode) {
    case "local":
      return undefined;
    case "tailscale":
      return tailscaleProof(options.tailscale ?? tailscaleSocket(config.auth.tailscale?.socket), {
        trustServeHeaders: config.auth.tailscale?.trust_serve_headers === true,
        ...(options.localAddresses ? { localAddresses: options.localAddresses } : {}),
      });
    case "cloudflare-access": {
      const cf = config.auth.cloudflare_access;
      if (!cf) throw new ConsoleError("console.config_invalid", "auth.cloudflare_access needs team and audience.");
      return cloudflareAccessProof({ ...cf, ...(options.cloudflareKeys ? { keys: options.cloudflareKeys } : {}) });
    }
    case "header": {
      const h = config.auth.header;
      const secret = options.proxySecret ?? env[h?.secret_env ?? "VIEWPORT_CONSOLE_PROXY_SECRET"];
      if (!h || !secret || secret.length < 16)
        throw new ConsoleError(
          "console.config_invalid",
          "auth.header needs identity_header, trusted_proxies and a proxy secret of 16+ characters in VIEWPORT_CONSOLE_PROXY_SECRET.",
        );
      return headerProof({ secret, trustedProxies: h.trusted_proxies, identityHeader: h.identity_header });
    }
  }
}

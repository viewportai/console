/**
 * `@viewportai/console/testing`: test helpers (DESIGN 16). In-memory SQLite, a FakeClock, no ports:
 * daemons run in process over the real Supervisor, HITL gates are real Gates wired to Console in memory, and
 * clients are signed in through `app.fetch`.
 *
 *   await using tc = await createTestConsole();
 *   const daemon = await tc.pairDaemon(createTestSupervisor({ runners: [fakeRunner("agent", [...])] }));
 *   const dana = await tc.as("dana", "controller");
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Clock as CoreClock } from "@viewportai/core";
import { SequentialIds } from "@viewportai/core/testing";
import type { Supervisor } from "@viewportai/daemon";
import { FakeClock } from "@viewportai/daemon/testing";
import { Gate, type GateOptions, memory } from "@viewportai/hitl";
import { consoleChannel } from "@viewportai/hitl/console";
import { webhook } from "@viewportai/hitl/webhook";
import type { ConsoleRole, Scope } from "../auth/principal.js";
import { ConsoleClient } from "../client/index.js";
import { type ConsoleApp, type ConsoleOptions, createConsole } from "../console.js";
import {
  type InProcessDaemon,
  type InProcessDaemonOptions,
  inProcessDaemon,
  inProcessNetwork,
} from "../daemons/in-process.js";
import type { InboxItem } from "../inbox/item.js";

export {
  type InProcessDaemon,
  type InProcessDaemonOptions,
  inProcessDaemon,
  inProcessNetwork,
} from "../daemons/in-process.js";
export {
  burstRunner,
  contractRunners,
  describeDaemonTransport,
  type TransportHarness,
  type TransportHarnessOptions,
  until,
} from "./transport-contract.js";

/** The origin a test Console answers on (no port is bound). */
export const TEST_CONSOLE_URL = "http://console.test";

let sessionCwd: string | undefined;
/**
 * A working directory for sessions started through Console's API in tests: an empty folder of its own under the OS
 * temp dir, removed when the process exits. Never `/tmp` or `/`: Console refuses a cwd that contains the folder it
 * runs from, and a checkout may live under `/tmp`.
 */
export function testSessionCwd(): string {
  if (sessionCwd) return sessionCwd;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vpc-session-"));
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  sessionCwd = dir;
  return dir;
}

export interface TestDaemon extends InProcessDaemon {
  readonly daemon_id: string;
  /** Start a session on the daemon (as its owner would, outside Console). */
  start(runner: string, options?: Record<string, unknown>): ReturnType<Supervisor["start"]>;
}

export interface TestGate {
  gate: Gate;
  source_id: string;
}

/** Read-only views the vitest matchers poll. */
export interface InboxProbe {
  readonly kind: "inbox";
  items(): InboxItem[];
}
export interface ReceiptsProbe {
  readonly kind: "receipts";
  list(): Record<string, unknown>[];
}

export interface TestConsole {
  readonly app: ConsoleApp;
  readonly clock: FakeClock;
  readonly network: ReturnType<typeof inProcessNetwork>;
  /** `app.fetch` with a path or a Request, Host set to the test origin. */
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
  /** A client signed in as a user with this role (and tenants). */
  as(name: string, role: ConsoleRole, options?: { tenants?: string[] }): Promise<ConsoleClient>;
  /** A client using a named token. */
  token(name: string, scopes: Scope[], options?: { tenants?: string[] }): Promise<ConsoleClient>;
  /** Pair an in-process daemon over the test supervisor (flow A over the in-process network). */
  pairDaemon(
    supervisor: Supervisor,
    options?: InProcessDaemonOptions & { role?: "viewer" | "controller" },
  ): Promise<TestDaemon>;
  /** A real HITL Gate whose `console` webhook channel delivers to this Console and takes its answers back. */
  /** `protocol: "webhook"` uses HITL's plain webhook channel instead of its console channel. */
  gate(options?: Omit<GateOptions, "channels" | "clock"> & { protocol?: "console" | "webhook" }): Promise<TestGate>;
  readonly inbox: InboxProbe;
  readonly receipts: ReceiptsProbe;
  /** Make the next `n` outbound requests to `origin` fail as a network error would (a lost POST); 0 stops it. */
  dropNext(origin: string, n?: number): void;
  /** Advance the fake clock and let promises settle. */
  advance(ms: number): Promise<void>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

/** Adapt the daemon's timer clock to core's `sleep` clock (HITL gates use core's). */
function coreClock(clock: FakeClock): CoreClock {
  return {
    now: () => clock.now(),
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const timer = clock.setTimeout(resolve, Number.isFinite(ms) ? ms : 2 ** 31);
        signal?.addEventListener("abort", () => {
          clock.clearTimeout(timer);
          reject(signal.reason);
        });
      }),
  };
}

export async function createTestConsole(
  options: Partial<ConsoleOptions> & { clock?: FakeClock } = {},
): Promise<TestConsole> {
  const clock = options.clock ?? new FakeClock();
  const network = inProcessNetwork();
  /** Outbound HTTP from Console (HITL replies) routed to in-memory hosts by origin. */
  const hosts = new Map<string, (request: Request) => Promise<Response>>();
  const drops = new Map<string, number>();
  const outbound: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const origin = new URL(request.url).origin;
    const dropping = drops.get(origin) ?? 0;
    if (dropping > 0) {
      drops.set(origin, dropping - 1);
      throw new TypeError(`fetch failed: dropped by the test (${origin})`);
    }
    const handler = hosts.get(new URL(request.url).origin);
    if (!handler) throw new TypeError(`fetch failed: no test host for ${request.url}`);
    return handler(request);
  };
  const app = await createConsole({
    home: false,
    network,
    clock,
    ids: new SequentialIds(),
    random: () => 0.5,
    publicUrl: TEST_CONSOLE_URL,
    webRoot: false,
    fetch: outbound,
    // Test gates live on reserved .test names that never resolve; asking the system resolver can take 30 seconds.
    lookup: async (hostname) => {
      if (hostname.endsWith(".test"))
        throw Object.assign(new Error(`${hostname} is a test name`), { code: "ENOTFOUND" });
      return (await import("node:dns/promises")).lookup(hostname, { all: true }).then((a) => a.map((x) => x.address));
    },
    env: {},
    ...options,
  });
  const daemons: InProcessDaemon[] = [];
  const fetchConsole = (input: string | Request, init?: RequestInit) => {
    const request = typeof input === "string" ? new Request(new URL(input, TEST_CONSOLE_URL), init) : input;
    return app.fetch(request);
  };
  hosts.set(TEST_CONSOLE_URL, (r) => app.fetch(r));
  const clientFor = (token: string) =>
    new ConsoleClient({
      url: TEST_CONSOLE_URL,
      token,
      fetch: ((i: RequestInfo | URL, init?: RequestInit) => fetchConsole(new Request(i, init))) as typeof fetch,
    });
  let gates = 0;

  const tc: TestConsole = {
    app,
    clock,
    network,
    fetch: fetchConsole,
    async as(name, role, o = {}) {
      app.services.auth.upsertUser(name, role, o.tenants ?? null, "api");
      return clientFor(await app.services.auth.createSession(name));
    },
    async token(name, scopes, o = {}) {
      const { token } = await app.services.auth.createToken(name, scopes, {
        tenants: o.tenants ?? null,
        createdBy: "console:test",
      });
      return clientFor(token);
    },
    async pairDaemon(supervisor, o = {}) {
      const { role, ...daemonOptions } = o;
      const daemon = inProcessDaemon(supervisor, daemonOptions);
      await network.add(daemon);
      daemons.push(daemon);
      const { link } = await daemon.offer({ ...(role ? { role } : {}) });
      const result = await app.daemons.pair(link, { replace: true });
      await settle();
      return Object.assign(daemon, {
        daemon_id: result.daemon.daemon_id,
        start: (runner: string, startOptions: Record<string, unknown> = {}) =>
          supervisor.start(runner as never, { cwd: "/tmp", ...startOptions } as never),
      });
    },
    async gate(gateOptions = {}) {
      const { protocol = "console", ...rest } = gateOptions as typeof gateOptions & {
        protocol?: "console" | "webhook";
      };
      const origin = `http://gate-${++gates}.test`;
      const added = await app.sources.add({
        kind: "hitl",
        name: `gate-${gates}`,
        reply_url: `${origin}/hitl/console`,
        protocol,
      });
      const credentials = added.credentials!;
      const now = () => clock.now();
      // The console channel (DESIGN 6.1) by default; HITL's plain webhook channel with `protocol: "webhook"`.
      const channel =
        "console_url" in credentials
          ? consoleChannel({ url: credentials.console_url, fetch: outbound as never, now })
          : webhook({
              name: "console",
              url: credentials.webhook.url,
              secret: credentials.webhook.secret,
              fetch: outbound as never,
              now,
            });
      const gate = new Gate({
        store: memory(),
        defaultChannel: "console",
        ...rest,
        channels: [channel],
        clock: coreClock(clock),
      } as GateOptions);
      const handler = gate.webhooks({ basePath: "/hitl" });
      hosts.set(origin, handler);
      return { gate, source_id: added.source.id };
    },
    inbox: { kind: "inbox", items: () => app.services.inbox.list(app.services.system, {}) },
    receipts: {
      kind: "receipts",
      list: () => app.services.chain.list({ scope: null, limit: 1000 }) as unknown as Record<string, unknown>[],
    },
    dropNext(origin, n = 1) {
      drops.set(origin, n);
    },
    async advance(ms) {
      clock.advance(ms);
      for (let i = 0; i < 5; i++) await settle();
    },
    async close() {
      await app.close();
      for (const daemon of daemons) await daemon.close().catch(() => {});
    },
    [Symbol.asyncDispose]() {
      return tc.close();
    },
  };
  return tc;
}

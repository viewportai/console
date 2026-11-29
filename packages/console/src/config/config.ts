import fs from "node:fs";
import path from "node:path";
import { loadYaml } from "@viewportai/core/yaml";
import { z } from "zod";
import { ConsoleError } from "../errors.js";

/**
 * Console's config (DESIGN 3.3): flags > env `VIEWPORT_CONSOLE_*` > `home/console.yaml` >
 * defaults. `console.yaml` also provisions users and sources declaratively, for containers.
 */
const Role = z.enum(["viewer", "controller", "admin"]);
const Tenant = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);

const UserEntry = z.union([Role, z.object({ role: Role, tenants: z.array(Tenant).min(1).optional() }).strict()]);

const SourceEntry = z.union([
  z.object({ kind: z.literal("evals"), name: z.string().optional(), dir: z.string() }).strict(),
  z
    .object({
      kind: z.literal("receipts"),
      name: z.string().optional(),
      path: z.string(),
      anchor: z.string().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("trajectories"),
      name: z.string().optional(),
      dir: z.string().optional(),
      dsn: z.string().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("hitl_store"),
      name: z.string().optional(),
      path: z.string().optional(),
      dsn: z.string().optional(),
    })
    .strict(),
]);

export const ConfigFile = z
  .object({
    host: z.string().optional(),
    port: z.number().int().min(0).max(65535).optional(),
    public_url: z.string().url().optional(),
    auth: z
      .object({
        mode: z.enum(["local", "tailscale", "cloudflare-access", "header"]),
        default_role: Role.optional(),
        tailscale: z
          .object({ socket: z.string().optional(), trust_serve_headers: z.boolean().optional() })
          .strict()
          .optional(),
        cloudflare_access: z.object({ team: z.string(), audience: z.string() }).strict().optional(),
        header: z
          .object({
            identity_header: z.string(),
            trusted_proxies: z.array(z.string()).min(1),
            secret_env: z.string().default("VIEWPORT_CONSOLE_PROXY_SECRET"),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    users: z.record(z.string(), UserEntry).optional(),
    sources: z.array(SourceEntry).optional(),
    cache: z.object({ output: z.boolean().optional() }).strict().optional(),
    // Days to keep ended sessions (with their cached events) and resolved inbox items (with their outbox rows).
    retention: z
      .object({
        sessions_days: z.number().int().positive().optional(),
        inbox_days: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    auto_pair: z.boolean().optional(),
    receipts: z.object({ anchor_to: z.string().optional() }).strict().optional(),
    daemon: z.object({ home: z.string().optional(), local_direct_url: z.string().optional() }).strict().optional(),
  })
  .strict();
export type ConfigFile = z.infer<typeof ConfigFile>;

/** Documented defaults (DESIGN 3.3): ended sessions 30 days, resolved inbox items 90 days. */
export const DEFAULT_RETENTION = { sessions_days: 30, inbox_days: 90 } as const;

export interface ResolvedConfig {
  host: string;
  port: number;
  public_url?: string;
  auth: NonNullable<ConfigFile["auth"]>;
  users: Record<string, { role: "viewer" | "controller" | "admin"; tenants: string[] | null }>;
  sources: NonNullable<ConfigFile["sources"]>;
  cache: { output: boolean };
  retention: { sessions_days: number; inbox_days: number };
  auto_pair: boolean;
  anchor_to?: string;
  daemon: { home?: string; local_direct_url?: string };
}

export const DEFAULTS = { host: "127.0.0.1", port: 7071 } as const;

/** Read `home/console.yaml` if it exists. Paths in it resolve relative to the file. */
export function readConfigFile(home: string): ConfigFile {
  const file = path.join(home, "console.yaml");
  if (!fs.existsSync(file)) return {};
  let raw: unknown;
  try {
    raw = loadYaml(fs.readFileSync(file, "utf8"), { file }).value ?? {};
  } catch (cause) {
    throw new ConsoleError("console.config_invalid", `${file}: ${(cause as Error).message}`, { cause });
  }
  const parsed = ConfigFile.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new ConsoleError("console.config_invalid", `${file}: ${issue.path.join(".") || "(root)"}: ${issue.message}`, {
      details: { issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) },
    });
  }
  const resolve = (p: string) => path.resolve(path.dirname(file), p);
  return {
    ...parsed.data,
    ...(parsed.data.sources
      ? {
          sources: parsed.data.sources.map((s) => {
            const out = { ...s } as Record<string, unknown>;
            for (const key of ["dir", "path"] as const)
              if (typeof out[key] === "string") out[key] = resolve(out[key] as string);
            return out as (typeof parsed.data.sources)[number];
          }),
        }
      : {}),
  };
}

/** Merge flags, env, file and defaults (DESIGN 3.3 precedence). */
export function resolveConfig(
  file: ConfigFile,
  env: Readonly<Record<string, string | undefined>>,
  flags: {
    host?: string;
    port?: number;
    publicUrl?: string;
    authMode?: ResolvedConfig["auth"]["mode"];
    autoPair?: boolean;
  } = {},
): ResolvedConfig {
  const envPort = env.VIEWPORT_CONSOLE_PORT === undefined ? undefined : Number(env.VIEWPORT_CONSOLE_PORT);
  if (envPort !== undefined && (!Number.isInteger(envPort) || envPort < 0 || envPort > 65535))
    throw new ConsoleError("console.config_invalid", "VIEWPORT_CONSOLE_PORT is not a port number.");
  const mode = (flags.authMode ??
    env.VIEWPORT_CONSOLE_AUTH ??
    file.auth?.mode ??
    "local") as ResolvedConfig["auth"]["mode"];
  if (!["local", "tailscale", "cloudflare-access", "header"].includes(mode))
    throw new ConsoleError("console.config_invalid", `Unknown auth mode ${mode}.`);
  const users: ResolvedConfig["users"] = {};
  for (const [id, entry] of Object.entries(file.users ?? {}))
    users[id] =
      typeof entry === "string" ? { role: entry, tenants: null } : { role: entry.role, tenants: entry.tenants ?? null };
  const output = env.VIEWPORT_CONSOLE_CACHE_OUTPUT;
  const publicUrl = flags.publicUrl ?? env.VIEWPORT_CONSOLE_PUBLIC_URL ?? file.public_url;
  return {
    host: flags.host ?? env.VIEWPORT_CONSOLE_HOST ?? file.host ?? DEFAULTS.host,
    port: flags.port ?? envPort ?? file.port ?? DEFAULTS.port,
    ...(publicUrl ? { public_url: publicUrl } : {}),
    auth: { ...(file.auth ?? {}), mode },
    users,
    sources: file.sources ?? [],
    cache: { output: output === undefined ? (file.cache?.output ?? true) : output !== "false" },
    retention: {
      sessions_days: file.retention?.sessions_days ?? DEFAULT_RETENTION.sessions_days,
      inbox_days: file.retention?.inbox_days ?? DEFAULT_RETENTION.inbox_days,
    },
    auto_pair:
      flags.autoPair ??
      (env.VIEWPORT_CONSOLE_AUTO_PAIR === undefined
        ? (file.auto_pair ?? true)
        : env.VIEWPORT_CONSOLE_AUTO_PAIR !== "false"),
    ...(file.receipts?.anchor_to ? { anchor_to: file.receipts.anchor_to } : {}),
    daemon: file.daemon ?? {},
  };
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
export const isLoopback = (host: string): boolean => LOOPBACK.has(host) || host.startsWith("127.");

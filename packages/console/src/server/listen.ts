import type { AddressInfo } from "node:net";
import { createAdaptorServer } from "@hono/node-server";
import type { Hono } from "hono";
import { WebSocketServer } from "ws";
import type { ConsoleServices } from "../console.js";
import { isConsoleError } from "../errors.js";
import { LiveConnection } from "./live.js";
import { checkHost, checkOrigin } from "./security.js";

export interface Listening {
  url: string;
  port: number;
  close(): Promise<void>;
}

/** Bind the HTTP API and the live WebSocket (`/api/v1/live?ticket=`, DESIGN 5.2) on `host:port`. */
export async function listen(
  s: ConsoleServices,
  app:
    | Hono<never>
    | Hono<{ Variables: never }>
    | { fetch: (request: Request, env: unknown) => Response | Promise<Response> },
  options: { host: string; port: number },
): Promise<Listening> {
  const server = createAdaptorServer({ fetch: (request, env) => app.fetch(request, env), hostname: options.host });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const live = new Set<LiveConnection>();

  server.on("upgrade", (req, socket, head) => {
    const refuse = (status: number) => {
      socket.end(
        `HTTP/1.1 ${status} ${status === 401 ? "Unauthorized" : status === 404 ? "Not Found" : "Forbidden"}\r\n\r\n`,
      );
    };
    const url = new URL(req.url ?? "/", "http://console.invalid");
    if (url.pathname !== "/api/v1/live") return refuse(404);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    try {
      checkHost(headers.get("host"), s.origins);
      // A browser's Origin must be Console's own (DESIGN 5.2). Scripts send none; the single-use ticket, minted
      // with a bearer token, is what authenticates every upgrade.
      checkOrigin(headers, s.origins);
    } catch (error) {
      return refuse(isConsoleError(error) ? 403 : 400);
    }
    const principal = s.auth.redeemTicket(url.searchParams.get("ticket") ?? "");
    if (!principal) return refuse(401);
    wss.handleUpgrade(req, socket, head, (ws) => {
      const connection = new LiveConnection(ws, principal, s);
      live.add(connection);
      const drainCheck = setInterval(() => connection.drained(), 50);
      drainCheck.unref();
      ws.on("message", (data, isBinary) => {
        if (isBinary) return connection.close(1003, "text frames only");
        void connection.receive(data.toString());
      });
      ws.once("close", () => {
        clearInterval(drainCheck);
        live.delete(connection);
        connection.close();
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => resolve());
  });
  const address = server.address() as AddressInfo;
  const shown = address.family === "IPv6" ? `[${address.address}]` : address.address;
  return {
    url: `http://${shown}:${address.port}`,
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const connection of live) connection.close(1001, "console.shutting_down");
        wss.close();
        (server as { closeAllConnections?: () => void }).closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/**
 * Stateless Streamable HTTP transport — for remote / shared deployment.
 *
 * Uses the SDK's WebStandard variant (standard Request → Response) which
 * pairs natively with Bun.serve. Stateless mode (sessionIdGenerator:
 * undefined) means no session tracking — every request is handled
 * independently, which lets any number of clients share one endpoint.
 * Continuation across requests therefore never relies on server memory:
 * cursors carry everything they need.
 *
 * Endpoints:
 *   POST /mcp    — MCP JSON-RPC over Streamable HTTP
 *   GET  /mcp    — SSE stream (stateless mode returns 405; clients use POST)
 *   GET /health  — readiness: 200 once a text snapshot is bound, 503 otherwise
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createLogger } from "../utils/log.js";

export interface HealthReport {
  /** HTTP status: 200 when the local data can be served, 503 otherwise. */
  status: 200 | 503;
  /** JSON body describing the state. */
  body: Record<string, unknown>;
}

export interface HttpOptions {
  port: number;
  host: string;
  /** Evaluated for every request so the answer reflects the current state. */
  health?: () => HealthReport;
}

const log = createLogger("ef.http");

const json = (
  body: unknown,
  status: number,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/**
 * Build a fresh transport+server pair for one request.
 *
 * In stateless mode the SDK does not retain anything between requests, so
 * we create a new transport per inbound POST. The McpServer instance is
 * also per-request: tool registration is pure schema attachment with no
 * I/O, and per-request isolation guarantees no shared mutable state between
 * callers other than the read-only snapshot.
 */
function createServerFactory(
  serverFactory: () => McpServer,
): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
    });
    const server = serverFactory();
    try {
      await server.connect(transport);
      return await transport.handleRequest(req);
    } catch (err) {
      log(
        "ERROR",
        `Request handling failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
      return json(
        {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal error" },
          id: null,
        },
        500,
      );
    }
  };
}

export async function runHttp(
  serverFactory: () => McpServer,
  opts: HttpOptions,
): Promise<() => Promise<void>> {
  const handler = createServerFactory(serverFactory);
  const healthy: () => HealthReport =
    opts.health ?? (() => ({ status: 200, body: { status: "ok" } }));

  const routingServer = Bun.serve({
    port: opts.port,
    hostname: opts.host,
    fetch(req: Request): Response | Promise<Response> {
      const url = new URL(req.url);

      if (url.pathname === "/health") {
        const report = healthy();
        return json(report.body, report.status);
      }

      if (url.pathname === "/mcp") {
        // Stateless transport only supports POST. GET (SSE) would require
        // session state we explicitly don't keep.
        if (req.method !== "POST") {
          return json(
            {
              jsonrpc: "2.0",
              error: {
                code: -32000,
                message: `Method ${req.method} not supported on /mcp in stateless mode. Use POST.`,
              },
              id: null,
            },
            405,
            { allow: "POST" },
          );
        }
        return Promise.resolve(handler(req));
      }

      return new Response("Not Found", { status: 404 });
    },
  });

  log(
    "INFO",
    `HTTP transport listening on ${routingServer.hostname}:${routingServer.port} (/mcp, /health)`,
  );
  return async () => {
    routingServer.stop(true);
  };
}

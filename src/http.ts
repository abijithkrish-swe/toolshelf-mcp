import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { XDG_CONFIG_HOME } from "./paths.js";
import { setRestartsItself } from "./stale.js";
import { flush, withCaller, type Attrs } from "./telemetry.js";

// ---------------------------------------------------------------------------
// toolshelf as one shared local server (--http), instead of one stdio process
// per app session. launchd keeps it running; install.sh restarts it, so every
// app is on the latest code without reconnecting.
//
// - Stateless Streamable HTTP: each POST gets a fresh McpServer + transport, so
//   a restart is invisible to clients (no session to lose) and concurrent
//   clients never share JSON-RPC ids.
// - Local only: listens on 127.0.0.1; the Host header must name it (blocks DNS
//   rebinding); any Origin header is refused (browsers send one; MCP clients
//   don't), so a web page can't drive it.
// - A bearer token on every request (~/.config/toolshelf/token, 0600, made on
//   first start). Sandboxed builds can reach localhost (proxy, adb) but can't
//   read that folder (SECRET_PATHS), so a build can't call toolshelf itself.
// - Who's calling: X-Toolshelf-Client (claude-code, codex, cursor …) and
//   X-Toolshelf-Config (claude / myclaude), set in each app's config; they
//   label telemetry like the stdio handshake did.
// - SIGTERM (launchd stop, install.sh restart): stop taking requests, let
//   running ones (builds) finish, up to TOOLSHELF_HTTP_DRAIN_SEC (default 900).
// Docs/AgentComponents.md, "toolshelf as one local server".
// ---------------------------------------------------------------------------

export const DEFAULT_HTTP_PORT = 7341;
const MAX_BODY = 4 * 1024 * 1024;

export interface HttpOptions {
  host: string;
  port: number;
  tokenFile: string;
  drainSec: number;
}

export function defaultTokenFile(): string {
  return join(XDG_CONFIG_HOME, "toolshelf", "token");
}

export function httpOptionsFrom(argv: string[]): HttpOptions {
  const val = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const host = val("--host") ?? "127.0.0.1";
  if (!["127.0.0.1", "::1", "localhost"].includes(host)) {
    throw new Error(`--host ${host}: toolshelf only listens on this Mac (127.0.0.1)`);
  }
  const port = Number(val("--port") ?? process.env.TOOLSHELF_HTTP_PORT ?? DEFAULT_HTTP_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`bad --port ${val("--port")}`);
  return {
    host,
    port,
    tokenFile: val("--token-file") ?? process.env.TOOLSHELF_TOKEN_FILE ?? defaultTokenFile(),
    drainSec: Number(process.env.TOOLSHELF_HTTP_DRAIN_SEC ?? 900),
  };
}

/** The token clients must send, created (0600) on first use. */
export function loadOrCreateToken(file: string): string {
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
  }
  chmodSync(file, 0o600);
  const t = readFileSync(file, "utf-8").trim();
  if (t.length < 32) throw new Error(`token in ${file} is too short; delete it to make a new one`);
  return t;
}

function sameToken(given: string, want: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Why a request is refused, or undefined when it may go on. */
export function checkRequest(req: IncomingMessage, opts: HttpOptions, token: string): { code: number; why: string } | undefined {
  const host = (req.headers.host ?? "").toLowerCase();
  const okHosts = [`127.0.0.1:${opts.port}`, `localhost:${opts.port}`, `[::1]:${opts.port}`];
  if (!okHosts.includes(host)) return { code: 421, why: `Host must be one of ${okHosts.join(", ")}` };
  if (req.headers.origin !== undefined) return { code: 403, why: "requests from web pages are refused" };
  const auth = req.headers.authorization ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  if (!m || !sameToken(m[1], token)) return { code: 401, why: "missing or wrong bearer token" };
  return undefined;
}

/** Telemetry resource for this caller, from the headers its app config sends. */
export function callerFrom(req: IncomingMessage): Attrs {
  const h = (n: string) => {
    const v = req.headers[n];
    return (Array.isArray(v) ? v[0] : v)?.trim().slice(0, 64) || undefined;
  };
  return {
    "agent.client": h("x-toolshelf-client") ?? h("user-agent")?.split(/[\s/]/)[0],
    "agent.config": h("x-toolshelf-config"),
    "toolshelf.transport": "http",
  };
}

function send(res: ServerResponse, code: number, body: unknown): void {
  const data = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(code, { "content-type": typeof body === "string" ? "text/plain" : "application/json" });
  res.end(data);
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("request too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
      } catch {
        reject(new Error("body is not JSON"));
      }
    });
    req.on("error", reject);
  });
}

export async function serveHttp(build: () => McpServer, opts: HttpOptions): Promise<void> {
  const token = loadOrCreateToken(opts.tokenFile);
  setRestartsItself();
  let active = 0;
  let draining = false;

  const http = createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/health" && req.method === "GET") {
      return send(res, 200, { status: draining ? "draining" : "ok", active, pid: process.pid });
    }
    if (path !== "/mcp") return send(res, 404, "not found\n");
    const refused = checkRequest(req, opts, token);
    if (refused) return send(res, refused.code, `${refused.why}\n`);
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return send(res, 405, "stateless server: POST only\n");
    }
    if (draining) return send(res, 503, "toolshelf is restarting; retry in a few seconds\n");

    // In flight until the response closes: with SSE (needed for progress
    // notifications) handleRequest returns before the tool call finishes.
    active++;
    let closed = false;
    const done = () => {
      if (closed) return;
      closed = true;
      active--;
      void flush();
    };
    res.on("close", done);
    try {
      const body = await readBody(req);
      await withCaller(callerFrom(req), async () => {
        const server = build();
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => {
          void transport.close();
          void server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      });
    } catch (err) {
      if (!res.headersSent) send(res, 400, `${err instanceof Error ? err.message : String(err)}\n`);
      done();
    }
  });
  // Builds can take an hour: no request time limit from node's defaults (5 min).
  http.requestTimeout = 0;
  http.headersTimeout = 60_000;
  http.keepAliveTimeout = 5_000;

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(opts.port, opts.host, () => resolve());
  });
  console.error(`toolshelf: listening on http://${opts.host}:${opts.port}/mcp (pid ${process.pid})`);

  const stop = async (signal: string) => {
    if (draining) return;
    draining = true;
    console.error(`toolshelf: ${signal}: no new requests; waiting for ${active} running`);
    http.close();
    const deadline = Date.now() + opts.drainSec * 1000;
    while (active > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
    if (active > 0) console.error(`toolshelf: ${active} still running after ${opts.drainSec}s; exiting anyway`);
    await flush();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
}

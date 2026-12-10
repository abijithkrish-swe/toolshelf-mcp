import { readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import { DEFAULT_HTTP_PORT, defaultTokenFile } from "./http.js";

// ---------------------------------------------------------------------------
// --bridge: a stdio entry for apps that can't send the token themselves, in
// front of the shared --http server.
//   - The ChatGPT app's Codex shares ~/.codex/config.toml with the CLI but not
//     the shell's env, so bearer_token_env_var finds nothing there.
//   - Cursor would need the token itself in ~/.cursor/mcp.json.
//   - The Claude app only starts stdio servers.
// The app starts `node dist/index.js --bridge --client NAME`. The bridge reads
// the token file (the app's process may; sandboxed builds may not) and
// forwards each JSON-RPC message unchanged. It holds no state, so it can stay
// up across server restarts; the tools always come from the current server.
// (Instead of `npx mcp-remote`: AGENTS.md rule 2 forbids npx -y.)
// Docs/AgentComponents.md, "toolshelf as one local server".
// ---------------------------------------------------------------------------

export interface BridgeOptions {
  url: URL;
  tokenFile: string;
  client: string;
  config?: string;
  retrySec: number;
}

const LABEL = /^[A-Za-z0-9._-]{1,64}$/;

export function bridgeOptionsFrom(argv: string[], env = process.env): BridgeOptions {
  const val = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const port = Number(val("--port") ?? env.TOOLSHELF_HTTP_PORT ?? DEFAULT_HTTP_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`bad --port ${val("--port")}`);
  const client = val("--client") ?? "bridge";
  const config = val("--config");
  for (const v of [client, config]) {
    if (v !== undefined && !LABEL.test(v)) throw new Error(`--client/--config: letters, digits, . _ - only (got ${v})`);
  }
  return {
    url: new URL(`http://127.0.0.1:${port}/mcp`),
    tokenFile: val("--token-file") ?? env.TOOLSHELF_TOKEN_FILE ?? defaultTokenFile(),
    client,
    config,
    retrySec: Number(env.TOOLSHELF_BRIDGE_RETRY_SEC ?? 30),
  };
}

const isRequest = (m: JSONRPCMessage): m is JSONRPCMessage & { id: string | number; method: string } =>
  "method" in m && "id" in m && m.id !== undefined;

export async function runBridge(opts: BridgeOptions): Promise<void> {
  const readToken = () => {
    try {
      return readFileSync(opts.tokenFile, "utf-8").trim();
    } catch {
      throw new Error(`no token at ${opts.tokenFile}: is the shared server installed (install.sh --http)?`);
    }
  };
  const headers = (): Record<string, string> => ({
    authorization: `Bearer ${readToken()}`,
    "x-toolshelf-client": opts.client,
    ...(opts.config ? { "x-toolshelf-config": opts.config } : {}),
  });

  // Read per request (a fetch wrapper), so a rotated token works without a restart.
  const http = new StreamableHTTPClientTransport(opts.url, {
    fetch: (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers).entries()), ...headers() } }),
    // Stateless server: a dropped stream can't be resumed.
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
  });
  const stdio = new StdioServerTransport();
  const initIds = new Set<string | number>();

  http.onmessage = (m) => {
    // The negotiated version goes on every later request (mcp-protocol-version).
    if ("id" in m && m.id !== undefined && initIds.delete(m.id) && "result" in m) {
      const v = (m.result as { protocolVersion?: unknown }).protocolVersion;
      if (typeof v === "string") http.setProtocolVersion(v);
    }
    void stdio.send(m);
  };
  http.onerror = (e) => console.error(`toolshelf bridge: ${e.message}`);

  const forward = async (m: JSONRPCMessage) => {
    if (isRequest(m) && m.method === "initialize") initIds.add(m.id);
    const deadline = Date.now() + opts.retrySec * 1000;
    for (;;) {
      try {
        await http.send(m);
        return;
      } catch (err) {
        // Restarting (503) or not up yet (connection refused): wait a little.
        const why = err instanceof Error ? err.message : String(err);
        if (Date.now() < deadline && !/\b40[13]\b|no token/.test(why)) {
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
        if (isRequest(m)) {
          await stdio.send({
            jsonrpc: "2.0",
            id: m.id,
            error: { code: -32000, message: `toolshelf shared server (${opts.url.origin}) unavailable: ${why}` },
          });
        }
        console.error(`toolshelf bridge: ${why}`);
        return;
      }
    }
  };
  stdio.onmessage = (m) => void forward(m);
  stdio.onclose = () => {
    void http.close();
    process.exit(0);
  };
  await http.start();
  await stdio.start();
}

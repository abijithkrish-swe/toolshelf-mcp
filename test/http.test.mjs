// toolshelf --http: the shared local server (src/http.ts).
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DIST, IN_SANDBOX, makeProject, setupHome } from "./helpers.mjs";

const env = setupHome();
const project = makeProject(env.home, "app");
const tokenFile = join(env.home, ".config", "toolshelf", "token");
const { httpOptionsFrom } = await import(`${DIST}/http.js`);

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

let port;
let child;
let token;
let stderr = "";

before(async () => {
  port = await freePort();
  child = spawn(process.execPath, [join(DIST, "index.js"), "--http", "--port", String(port), "--token-file", tokenFile], {
    env: { ...process.env, TOOLSHELF_HTTP_DRAIN_SEC: "20" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.on("data", (c) => (stderr += c));
  for (let i = 0; i < 100 && !stderr.includes("listening"); i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(stderr, /listening on http:\/\/127\.0\.0\.1:\d+\/mcp/);
  token = readFileSync(tokenFile, "utf-8").trim();
});
after(() => child?.kill("SIGKILL"));

/** A raw request: returns [status, body]. */
const raw = (path, { method = "POST", headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve([res.statusCode, b]));
    });
    req.on("error", reject);
    req.end(body);
  });

const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
const json = { "content-type": "application/json", accept: "application/json, text/event-stream" };

test("token: made on first start, 0600, long", () => {
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  assert.ok(token.length >= 64);
});

test("refused: no token, wrong token, web page Origin, foreign Host", async () => {
  assert.equal((await raw("/mcp", { headers: json, body: ping }))[0], 401);
  assert.equal((await raw("/mcp", { headers: { ...json, authorization: "Bearer nope" }, body: ping }))[0], 401);
  const auth = { ...json, authorization: `Bearer ${token}` };
  assert.equal((await raw("/mcp", { headers: { ...auth, origin: "https://evil.example" }, body: ping }))[0], 403);
  assert.equal((await raw("/mcp", { headers: { ...auth, host: `evil.example:${port}` }, body: ping }))[0], 421);
  assert.equal((await raw("/mcp", { method: "GET", headers: auth }))[0], 405);
  assert.equal((await raw("/other", { headers: auth, body: ping }))[0], 404);
});

test("health: no token needed, says nothing secret", async () => {
  const [code, body] = await raw("/health", { method: "GET" });
  assert.equal(code, 200);
  assert.deepEqual(Object.keys(JSON.parse(body)).sort(), ["active", "pid", "status"]);
});

test("options: only loopback hosts", () => {
  assert.throws(() => httpOptionsFrom(["--host", "0.0.0.0"]), /only listens on this Mac/);
  assert.equal(httpOptionsFrom(["--host", "localhost"]).host, "localhost");
  assert.throws(() => httpOptionsFrom(["--port", "99999"]), /bad --port/);
});

const connect = async (headers = {}) => {
  const client = new Client({ name: "http-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}`, ...headers } },
  });
  await client.connect(transport);
  return client;
};

test("MCP over HTTP: initialize, list tools, call one; clients don't share state", async () => {
  const [a, b] = await Promise.all([connect({ "x-toolshelf-client": "claude-code", "x-toolshelf-config": "myclaude" }), connect()]);
  const tools = (await a.listTools()).tools.map((t) => t.name);
  assert.ok(tools.includes("run") && tools.includes("list_components"));
  assert.match(a.getInstructions() ?? "", /Test rules/);
  const [ra, rb] = await Promise.all([
    a.callTool({ name: "list_components", arguments: {} }),
    b.callTool({ name: "get_component_versions", arguments: { tool: "fake" } }),
  ]);
  assert.match(ra.content[0].text, /fake/);
  assert.match(rb.content[0].text, /1\.2\.3/);
  await Promise.all([a.close(), b.close()]);
});

test("run over HTTP: the blocklist still applies", async () => {
  const c = await connect();
  const r = await c.callTool({ name: "run", arguments: { cwd: project, command: "fakeroot ls" } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /[Bb]locked/);
  await c.close();
});

// --bridge: stdio in front of the server, for apps that can't send the token.
const bridge = async (args = [], extraEnv = {}) => {
  const client = new Client({ name: "bridge-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(DIST, "index.js"), "--bridge", "--token-file", tokenFile, ...args],
    env: { ...process.env, ...extraEnv },
    stderr: "pipe",
  });
  await client.connect(transport);
  return client;
};

test("bridge: initialize, list tools and call one through stdio → HTTP", async () => {
  const c = await bridge(["--port", String(port), "--client", "cursor"]);
  assert.match(c.getInstructions() ?? "", /Test rules/);
  assert.ok((await c.listTools()).tools.some((t) => t.name === "run"));
  const r = await c.callTool({ name: "get_component_versions", arguments: { tool: "fake" } });
  assert.match(r.content[0].text, /1\.2\.3/);
  const blocked = await c.callTool({ name: "run", arguments: { cwd: project, command: "fakeroot ls" } });
  assert.equal(blocked.isError, true);
  await c.close();
});

test("bridge: no server → a request fails with a clear error instead of hanging", async () => {
  const dead = await freePort();
  const client = new Client({ name: "bridge-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(DIST, "index.js"), "--bridge", "--port", String(dead), "--token-file", tokenFile],
    env: { ...process.env, TOOLSHELF_BRIDGE_RETRY_SEC: "1" },
    stderr: "pipe",
  });
  await assert.rejects(client.connect(transport), /unavailable/);
  await client.close();
});

test("bridge: options check labels and port", async () => {
  const { bridgeOptionsFrom } = await import(`${DIST}/bridge.js`);
  assert.equal(bridgeOptionsFrom(["--client", "codex"], {}).url.href, "http://127.0.0.1:7341/mcp");
  assert.equal(bridgeOptionsFrom([], { TOOLSHELF_HTTP_PORT: "8000" }).url.port, "8000");
  assert.throws(() => bridgeOptionsFrom(["--client", "a b"], {}), /letters, digits/);
  assert.throws(() => bridgeOptionsFrom(["--port", "0"], {}), /bad --port/);
});

test("SIGTERM: a running call finishes, new ones are refused, then it exits", { skip: IN_SANDBOX ? "sandbox-exec can't nest" : false }, async () => {
  const c = await connect();
  const running = c.callTool({ name: "run", arguments: { cwd: project, command: "sleep 2; echo finished" } });
  await new Promise((r) => setTimeout(r, 500));
  const exited = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 200));
  // no longer listening, or answering 503
  const late = await raw("/mcp", { headers: { ...json, authorization: `Bearer ${token}` }, body: ping }).catch(() => null);
  assert.ok(late === null || late[0] === 503, `late request got ${late?.[0]}`);
  const r = await running;
  assert.match(r.content[0].text, /finished/);
  // no other server took the port: 1, so launchd starts it again (handover.test.mjs)
  assert.equal(await exited, 1);
  assert.match(stderr, /no other server took over/);
});

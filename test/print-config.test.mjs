// install.sh --print-config: the by-hand registration instructions must be
// correct for this machine's paths (they're pasted into other apps' configs).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { put, setupHome } from "./helpers.mjs";

const INSTALL = join(dirname(fileURLToPath(import.meta.url)), "..", "install.sh");
const env = setupHome({
  manifest: `@tool node dir=Node check=node\nnode 20.19.5 default\n`,
});
after(env.cleanup);

// A manifest-default node that really runs (install.sh uses it to build the JSON)
const nodeBin = join(env.components, "Node", "20.19.5", "bin");
mkdirSync(nodeBin, { recursive: true });
symlinkSync(process.execPath, join(nodeBin, "node"));
const prefix = join(env.components, "My Tools", "toolshelf-mcp"); // a space, on purpose
const server = join(prefix, "dist", "index.js");

const out = execFileSync("sh", [INSTALL, "--print-config", "--components", env.components,
  "--manifest", env.manifestPath, "--prefix", prefix], { encoding: "utf-8", env: { ...process.env, PATH: "/usr/bin:/bin" } });

test("plain --print-config stays stdio: no bridge, no HTTP", () => {
  assert.doesNotMatch(out, /--bridge|127\.0\.0\.1:7341/);
});

/** The JSON blocks (lines from "{" to "}" at column 0). */
const blocks = [...out.matchAll(/^\{\n[\s\S]*?\n\}$/gm)].map((m) => JSON.parse(m[0]));

test("prints instructions for Codex, the Claude app and Cursor, and nothing is installed", () => {
  assert.match(out, /^Codex — /m);
  assert.match(out, /^Claude app \(Chat \/ Cowork\) — merge into "mcpServers"/m);
  assert.match(out, /Application Support\/Claude\/claude_desktop_config\.json/);
  assert.match(out, /^Cursor — merge into "mcpServers" in ~\/\.cursor\/mcp\.json/m);
  assert.match(out, /MyComponentsMCP/);
  assert.doesNotMatch(out, /==> Installing/);
});

test("the JSON blocks are valid and point at this machine's paths", () => {
  assert.equal(blocks.length, 2);
  for (const b of blocks) {
    assert.deepEqual(b, {
      mcpServers: {
        toolshelf: {
          command: join(nodeBin, "node"),
          args: [server],
          env: { COMPONENTS: env.components, COMPONENTS_MANIFEST: env.manifestPath },
        },
      },
    });
  }
});

test("the Codex part sets tool approvals: read tools approved, run prompts", () => {
  // Without these, Codex in the ChatGPT app denied every toolshelf call at once (2026-11-19).
  assert.match(out, /^ +default_tools_approval_mode = "approve"/m);
  assert.match(out, /^ +\[mcp_servers\.toolshelf\.tools\.run\]\n +approval_mode = "prompt"/m);
});

// --- --print-config --http: the shared server ---------------------------------
const token = "e".repeat(64);
put(join(env.home, ".config", "toolshelf", "token"), `${token}\n`, 0o600);
const httpOut = execFileSync("sh", [INSTALL, "--print-config", "--http", "--components", env.components,
  "--manifest", env.manifestPath, "--prefix", prefix], {
  encoding: "utf-8",
  env: { ...process.env, PATH: "/usr/bin:/bin", HOME: env.home, XDG_CONFIG_HOME: join(env.home, ".config") },
});
const httpBlocks = [...httpOut.matchAll(/^\{\n[\s\S]*?\n\}$/gm)].map((m) => JSON.parse(m[0]));
/** The JSON argument of a `claude mcp add-json toolshelf '<json>'` line, unquoted. */
const addJson = (line) => JSON.parse(/add-json toolshelf '(.*)' --scope user$/.exec(line)[1].replace(/'\\''/g, "'"));

test("--http: never prints the token, installs nothing, still names the token file", () => {
  assert.ok(!httpOut.includes(token));
  assert.doesNotMatch(httpOut, /==> Installing/);
  assert.ok(httpOut.includes(join(env.home, ".config", "toolshelf", "token")));
  assert.match(httpOut, /http:\/\/127\.0\.0\.1:7341\/mcp/);
});

test("--http: Claude Code, both configs, over HTTP with the headers helper (no token in ~/.claude.json)", () => {
  const lines = httpOut.split("\n").filter((l) => l.includes("claude mcp add-json toolshelf"));
  assert.equal(lines.length, 2, httpOut);
  const [main, personal] = lines.map(addJson);
  const helper = `'${join(prefix, "bin", "toolshelf-headers")}'`;
  assert.deepEqual(main, { type: "http", url: "http://127.0.0.1:7341/mcp", headersHelper: `${helper} claude-code claude` });
  assert.equal(personal.headersHelper, `${helper} claude-code myclaude`);
  assert.ok(lines[1].startsWith(`  CLAUDE_CONFIG_DIR='${join(env.home, ".config", "claude-personal")}' claude mcp remove`));
  for (const l of lines) assert.match(l, /claude mcp remove toolshelf -s user >\/dev\/null 2>&1;/);
});

test("--http: Codex, the Claude app and Cursor start the bridge; Codex gets a long tool timeout", () => {
  const codex = httpOut.split("\n").find((l) => l.includes(" mcp add toolshelf "));
  assert.ok(codex.endsWith(`-- '${join(nodeBin, "node")}' '${server}' --bridge --client codex`), codex);
  assert.match(httpOut, /^ +tool_timeout_sec = 3600/m);
  assert.equal(httpBlocks.length, 2);
  assert.deepEqual(httpBlocks.map((b) => b.mcpServers.toolshelf), [
    { command: join(nodeBin, "node"), args: [server, "--bridge", "--client", "claude-app"] },
    { command: join(nodeBin, "node"), args: [server, "--bridge", "--client", "cursor"] },
  ]);
  assert.match(httpOut, /Back to stdio: \.\/install\.sh --http-uninstall/);
});

test("the headers helper prints valid JSON headers from the token file, and refuses odd labels", () => {
  const helper = join(dirname(INSTALL), "bin", "toolshelf-headers");
  const run = (args) => execFileSync("sh", [helper, ...args], { encoding: "utf-8", env: { HOME: env.home, PATH: "/usr/bin:/bin" } });
  assert.deepEqual(JSON.parse(run(["claude-code", "myclaude"])), {
    Authorization: `Bearer ${token}`, "X-Toolshelf-Client": "claude-code", "X-Toolshelf-Config": "myclaude",
  });
  assert.deepEqual(Object.keys(JSON.parse(run(["cursor"]))), ["Authorization", "X-Toolshelf-Client"]);
  assert.throws(() => run(["x\",\"y"]), /letters, digits/);
  assert.throws(() => execFileSync("sh", [helper], { stdio: "pipe", env: { HOME: join(env.home, "nobody"), PATH: "/usr/bin:/bin" } }), /no token/);
});

test("the Codex command is quoted for paths with spaces and silences the first remove", () => {
  const line = out.split("\n").find((l) => l.includes(" mcp add toolshelf "));
  assert.ok(line, out);
  assert.ok(line.includes(`mcp remove toolshelf >/dev/null 2>&1;`));
  assert.ok(line.includes(`--env 'COMPONENTS=${env.components}'`));
  assert.ok(line.includes(`--env 'COMPONENTS_MANIFEST=${env.manifestPath}'`));
  assert.ok(line.endsWith(`-- '${join(nodeBin, "node")}' '${server}'`), line);
});

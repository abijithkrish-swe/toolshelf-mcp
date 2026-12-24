// install.sh --print-config: the by-hand registration instructions must be
// correct for this machine's paths (they're pasted into other apps' configs),
// and readable: numbered steps, every line to copy indented by 4 spaces.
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
const node = join(nodeBin, "node");

// Two Claude desktop apps, as on the user's Mac; a folder without a config is ignored.
const support = join(env.home, "Library", "Application Support");
put(join(support, "Claude-Personal", "claude_desktop_config.json"), "{}");
mkdirSync(join(support, "Claude-Empty"), { recursive: true });

const runInstall = (...args) => execFileSync("sh", [INSTALL, ...args, "--components", env.components,
  "--manifest", env.manifestPath, "--prefix", prefix], {
  encoding: "utf-8",
  env: { ...process.env, PATH: "/usr/bin:/bin", HOME: env.home, XDG_CONFIG_HOME: join(env.home, ".config") },
});
// Antigravity's folder with its (empty) MCP file, as on the user's Mac
const agConfig = join(env.home, ".gemini", "config", "mcp_config.json");
put(agConfig, "");
const out = runInstall("--print-config", "all");

/** The "toolshelf": {…} entries to paste, in order. */
const entries = (text) => [...text.matchAll(/^    "toolshelf": \{\n[\s\S]*?\n    \}$/gm)]
  .map((m) => JSON.parse(`{${m[0]}}`).toolshelf);
/** The lines to copy: indented by 4 spaces (more inside JSON), without the indent. */
const copyLines = (text) => text.split("\n").filter((l) => l.startsWith("    ")).map((l) => l.slice(4));
/** Step headings, in order. */
const steps = (text) => [...text.matchAll(/^(STEP \d+|LAST STEP|IF SOMETHING DOESN'T WORK)\b.*$/gm)].map((m) => m[0]);

test("plain --print-config stays stdio: no bridge, no HTTP", () => {
  assert.doesNotMatch(out, /--bridge|127\.0\.0\.1:7341/);
});

test("stdio: numbered steps for every app; nothing is installed", () => {
  assert.deepEqual(steps(out), [
    "STEP 1  Claude Code: every config (the default, and myclaude's)",
    "STEP 2  Codex: the CLI and Codex in the ChatGPT app",
    "STEP 3  Claude app (Chat / Cowork)",
    "STEP 4  Claude app: Claude-Personal",
    "STEP 5  Cursor (Grok Build)",
    "STEP 6  Antigravity (the app)",
  ]);
  assert.ok(copyLines(out).includes("./install.sh --register"));
  assert.ok(copyLines(out).includes(agConfig));
  assert.ok(out.includes(`    ${join(support, "Claude", "claude_desktop_config.json")}\n`));
  assert.ok(out.includes(`    ${join(support, "Claude-Personal", "claude_desktop_config.json")}\n`));
  assert.doesNotMatch(out, /Claude-Empty/);
  assert.match(out, /MyComponentsMCP/);
  assert.doesNotMatch(out, /==> Installing/);
});

test("stdio: the entries are valid JSON with this machine's paths", () => {
  const want = { command: node, args: [server], env: { COMPONENTS: env.components, COMPONENTS_MANIFEST: env.manifestPath } };
  assert.deepEqual(entries(out), [want, want, want, want]);
});

test("stdio: the Codex part sets tool approvals: read tools approved, run prompts", () => {
  // Without these, Codex in the ChatGPT app denied every toolshelf call at once (2026-11-19).
  const lines = copyLines(out);
  assert.ok(lines.includes(`default_tools_approval_mode = "approve"`));
  const i = lines.indexOf("[mcp_servers.toolshelf.tools.run]");
  assert.ok(i >= 0, out);
  assert.equal(lines[i + 1], `approval_mode = "prompt"`);
});

test("stdio: the Codex commands are quoted for paths with spaces, one command per line", () => {
  const lines = copyLines(out);
  assert.ok(lines.some((l) => / mcp remove toolshelf$/.test(l)), out);
  const add = lines.find((l) => l.includes(" mcp add toolshelf "));
  assert.ok(add.includes(`--env 'COMPONENTS=${env.components}'`));
  assert.ok(add.includes(`--env 'COMPONENTS_MANIFEST=${env.manifestPath}'`));
  assert.ok(add.endsWith(`-- '${node}' '${server}'`), add);
});

// --- --print-config --http: the shared server ---------------------------------
const token = "e".repeat(64);
put(join(env.home, ".config", "toolshelf", "token"), `${token}\n`, 0o600);
const httpOut = runInstall("--print-config", "--http", "all");
const personal = join(env.home, ".config", "claude-personal");
/** The JSON argument of a `claude mcp add-json toolshelf '<json>' --scope user` line, unquoted. */
const addJson = (line) => JSON.parse(/add-json toolshelf '(.*)' --scope user$/.exec(line)[1].replace(/'\\''/g, "'"));

test("--http: never prints the token, installs nothing, still names the token file", () => {
  assert.ok(!httpOut.includes(token));
  assert.doesNotMatch(httpOut, /==> Installing/);
  assert.ok(httpOut.includes(join(env.home, ".config", "toolshelf", "token")));
  assert.match(httpOut, /http:\/\/127\.0\.0\.1:7341\/mcp/);
});

test("--http: numbered steps, Claude Code first, a troubleshooting part last", () => {
  assert.deepEqual(steps(httpOut), [
    "STEP 1  Claude Code: every config (the default, and myclaude's)",
    "STEP 2  Codex: the CLI and Codex in the ChatGPT app (one file for both)",
    "STEP 3  Claude app (Chat / Cowork)",
    "STEP 4  Claude app: Claude-Personal",
    "STEP 5  Cursor (Grok Build)",
    "STEP 6  Antigravity (the app)",
    "IF SOMETHING DOESN'T WORK",
  ]);
  const lines = copyLines(httpOut);
  for (const l of ["./install.sh --http --register", "./install.sh --http-restart", "./install.sh --http-uninstall",
    "curl -s --noproxy '*' http://127.0.0.1:7341/health"]) assert.ok(lines.includes(l), l);
  // Alternatives that put the token in a config live in the README now
  assert.doesNotMatch(httpOut, /bearer_token_env_var|Authorization/);
  assert.match(httpOut, /README\.md, "Other ways to connect"/);
});

test("--http: Claude Code, both configs, over HTTP with the headers helper (no token in ~/.claude.json)", () => {
  const all = copyLines(httpOut);
  const lines = all.filter((l) => l.includes("claude mcp add-json toolshelf"));
  assert.equal(lines.length, 2, httpOut);
  const [main, mine] = lines.map(addJson);
  const helper = `'${join(prefix, "bin", "toolshelf-headers")}'`;
  assert.deepEqual(main, { type: "http", url: "http://127.0.0.1:7341/mcp", headersHelper: `${helper} claude-code claude` });
  assert.equal(mine.headersHelper, `${helper} claude-code myclaude`);
  assert.ok(lines[1].startsWith(`CLAUDE_CONFIG_DIR='${personal}' claude mcp add-json`));
  assert.ok(all.includes(`CLAUDE_CONFIG_DIR='${personal}' claude mcp remove toolshelf -s user`));
  assert.ok(all.includes("claude mcp remove toolshelf -s user"));
});

test("--http: Codex, each Claude app and Cursor start the bridge; Claude-Personal is labelled", () => {
  const codex = copyLines(httpOut).find((l) => l.includes(" mcp add toolshelf "));
  assert.ok(codex.endsWith(`-- '${node}' '${server}' --bridge --client codex`), codex);
  assert.ok(copyLines(httpOut).includes("tool_timeout_sec = 3600"));
  assert.deepEqual(entries(httpOut), [
    { command: node, args: [server, "--bridge", "--client", "claude-app"] },
    { command: node, args: [server, "--bridge", "--client", "claude-app", "--config", "personal"] },
    { command: node, args: [server, "--bridge", "--client", "cursor"] },
    { command: node, args: [server, "--bridge", "--client", "antigravity"] },
  ]);
});

// --- Choosing apps: a short table first, then only the steps asked for ---------
test("--print-config alone: one line per app with its state, no steps", () => {
  // Cursor already uses the bridge; Claude-Personal still has its own toolshelf;
  // Antigravity's file is empty.
  put(join(env.home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { toolshelf: { command: node, args: [server, "--bridge"] } } }));
  put(join(support, "Claude-Personal", "claude_desktop_config.json"), JSON.stringify({ mcpServers: { toolshelf: { command: node, args: [server] } } }));
  const menu = runInstall("--print-config", "--http");
  const line = (app) => menu.split("\n").find((l) => l.startsWith(`  ${app} `)) || "";
  assert.deepEqual(steps(menu), []);
  assert.match(line("cursor"), /done \(shared server\)$/);
  assert.match(line("antigravity"), /not set up$/);
  assert.match(line("claude-app"), /Claude-Personal: old: own toolshelf, redo$/);
  assert.ok(copyLines(menu).includes("./install.sh --print-config --http antigravity"), menu);
  assert.ok(!menu.includes(token));
  // the same file, read without --http: its own toolshelf is what's wanted there
  assert.match(runInstall("--print-config").split("\n").find((l) => l.startsWith("  claude-app ")), /Claude-Personal: done$/);
  put(join(support, "Claude-Personal", "claude_desktop_config.json"), "{}");
});

test("--print-config APP...: only those apps, numbered from 1, in the usual order", () => {
  const some = runInstall("--print-config", "--http", "antigravity", "cursor");
  assert.deepEqual(steps(some), ["STEP 1  Cursor (Grok Build)", "STEP 2  Antigravity (the app)", "IF SOMETHING DOESN'T WORK"]);
  assert.doesNotMatch(some, /claude mcp|codex/i);
});

test("app names without --print-config, or unknown ones, are refused", () => {
  assert.throws(() => runInstall("cursor"), /go with --print-config/);
  assert.throws(() => runInstall("--print-config", "vscode"));
});

test("--http: each JSON file gets a check line that works", () => {
  const check = copyLines(httpOut).find((l) => l.includes("Claude-Personal/claude_desktop_config.json") && l.endsWith("&& echo valid"));
  assert.ok(check, httpOut);
  assert.equal(execFileSync("sh", ["-c", check], { encoding: "utf-8" }).trim(), "valid");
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

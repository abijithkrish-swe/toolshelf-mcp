// End to end over MCP: start dist/index.js as an agent would (stdio) and call tools.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AGENTS_MD, DIST, IN_SANDBOX, MANIFEST, makeProject, setupHome } from "./helpers.mjs";

const env = setupHome();
const project = makeProject(env.home, "app");
const BREW = ["br", "ew"].join("") + " install";
let client;

before(async () => {
  client = new Client({ name: "toolshelf-test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [join(DIST, "index.js")], env: { ...process.env } }),
  );
});
after(async () => {
  await client?.close();
  env.cleanup();
});

const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { error: Boolean(r.isError), text: r.content.map((c) => c.text ?? "").join("\n") };
};

test("exposes the expected tools", async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  for (const n of ["list_components", "get_component_versions", "get_defaults", "get_component_env",
    "resolve_toolsrc", "run", "request_component", "colima_status"]) {
    assert.ok(names.includes(n), `missing tool ${n}`);
  }
  const run = tools.find((t) => t.name === "run");
  assert.match(run.description, /not to edit files/);
  assert.match(JSON.stringify(run.inputSchema), /TMPDIR/);
});

test("sends the user's AGENTS.md as server instructions, word for word", () => {
  assert.equal(client.getInstructions(), AGENTS_MD.trim());
});

test("without AGENTS.md, sends a short fallback that says so", async () => {
  const c = new Client({ name: "toolshelf-test-fallback", version: "1.0.0" });
  await c.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(DIST, "index.js")],
      env: { ...process.env, TOOLSHELF_AGENTS_MD: join(env.home, "no-such-AGENTS.md") },
    }),
  );
  try {
    const text = c.getInstructions();
    assert.match(text, /rules file .*no-such-AGENTS\.md\) is missing, so tell the user/);
    assert.match(text, /do not install, upgrade or remove tools/);
    assert.match(text, /request_component/);
    assert.match(text, /mode "docker"/);
  } finally {
    await c.close();
  }
});

test("list_components shows only the manifest's tools", async () => {
  const r = await call("list_components");
  assert.equal(r.error, false, r.text);
  assert.match(r.text, /^fake: 1\.2\.3 \(default\), 1\.2\.10, 25\.0\.1$/m, "only approved, healthy versions are offered");
  assert.match(r.text, /! broken 2\.0\.0-rc-1: missing on disk/);
  assert.match(r.text, /\? on disk but not approved: 3\.0/);
  assert.match(r.text, /^other: 1\.0 \(default, docker\)$/m);
});

test("get_component_env returns exports for approved versions only", async () => {
  const ok = await call("get_component_env", { tools: { fake: "25" } });
  assert.equal(ok.error, false, ok.text);
  assert.match(ok.text, /FAKE_HOME=.*Fake\/25\.0\.1/);
  const bad = await call("get_component_env", { tools: { fake: "3.0" } });
  assert.equal(bad.error, true);
  assert.match(bad.text, /not approved/);
});

test("the manifest is re-read on every call, and a bad one is reported", async () => {
  writeFileSync(env.manifestPath, MANIFEST + "@bogus\n");
  try {
    const r = await call("list_components");
    assert.equal(r.error, true);
    assert.match(r.text, /unknown directive @bogus/);
  } finally {
    writeFileSync(env.manifestPath, MANIFEST);
  }
  assert.equal((await call("list_components")).error, false);
});

test("run refuses blocklisted commands and logs the attempt", async () => {
  const r = await call("run", { command: `echo hi && ${BREW} jq`, cwd: project });
  assert.equal(r.error, true);
  assert.match(r.text, /^Blocked: Homebrew changes system tools/);
  const rec = JSON.parse(readFileSync(join(env.state, "blocked.jsonl"), "utf-8").trim().split("\n").pop());
  assert.equal(rec.source, "run");
  assert.equal(rec.cwd, project);
});

test("guide mode: ordinary rules are noted and the run goes ahead; [always] rules still block", async () => {
  const modeFile = join(env.home, ".config", "agents", "mode");
  mkdirSync(join(env.home, ".config", "agents"), { recursive: true });
  const last = () => JSON.parse(readFileSync(join(env.state, "blocked.jsonl"), "utf-8").trim().split("\n").pop());
  try {
    writeFileSync(modeFile, `mode=guide\nuntil=${Math.floor(Date.now() / 1000) + 3600}\n`);
    let r = await call("run", { command: "echo guide-ok # faketool install x", cwd: project });
    assert.doesNotMatch(r.text, /^Blocked/, "not blocked in guide mode");
    if (!IN_SANDBOX) assert.match(r.text, /guide-ok/, "and it ran"); // sandbox-exec can't nest in toolshelf's own sandbox
    assert.equal(last().guide, true);
    assert.equal(last().action, "allowed");

    r = await call("run", { command: "echo no # fakeroot", cwd: project });
    assert.equal(r.error, true);
    assert.match(r.text, /^Blocked: test: a rule guide mode keeps/);

    // limited to another project: this one is back in bouncer mode
    writeFileSync(modeFile, `mode=guide\nuntil=${Math.floor(Date.now() / 1000) + 3600}\nproject=/somewhere/else\n`);
    r = await call("run", { command: "echo x # faketool install x", cwd: project });
    assert.equal(r.error, true);

    // expired: bouncer
    writeFileSync(modeFile, `mode=guide\nuntil=${Math.floor(Date.now() / 1000) - 60}\n`);
    r = await call("run", { command: "echo x # faketool install x", cwd: project });
    assert.equal(r.error, true);
    assert.equal(last().guide, undefined);
  } finally {
    rmSync(modeFile, { force: true });
  }
});

test("run: network applies to docker mode only", async () => {
  const r = await call("run", { command: "true", cwd: project, network: "proxy" });
  assert.equal(r.error, true);
  assert.match(r.text, /network applies only to mode "docker"/);
});

test("request_component records a request and never installs", async () => {
  const r = await call("request_component", { tool: "fake", version: "4.0", reason: "needs new API", project });
  assert.equal(r.error, false, r.text);
  const rec = JSON.parse(readFileSync(join(env.state, "requests.jsonl"), "utf-8").trim());
  assert.equal(rec.tool, "fake");
  assert.equal(rec.version, "4.0");
  assert.ok(!existsSync(join(env.components, "Fake", "4.0")));
});

const skip = IN_SANDBOX ? "sandbox-exec can't nest inside toolshelf's sandbox" : false;

test("run: a sandboxed command end to end", { skip }, async () => {
  const r = await call("run", { command: "fake hi", cwd: project, tools: { fake: "" } });
  assert.equal(r.error, false, r.text);
  assert.match(r.text, /^exit 0 in /);
  assert.match(r.text, /tools: fake 1\.2\.3 \[tools argument\]/);
  assert.match(r.text, /fake 1\.2\.3 hi/);
  assert.doesNotMatch(r.text, /sandbox blocked/);
});

test("run: notes a sandbox refusal even when the exit code is 0", { skip }, async () => {
  const r = await call("run", { command: "echo x > /tmp/ts-$$ 2>/dev/null; true", cwd: project, tools: {} });
  assert.equal(r.error, false, r.text);
  assert.match(r.text, /note: the sandbox blocked a file operation/);
});

test("run: a non-zero exit is an error result", { skip }, async () => {
  const r = await call("run", { command: "exit 4", cwd: project, tools: {} });
  assert.equal(r.error, true);
  assert.match(r.text, /^exit 4 in /);
});

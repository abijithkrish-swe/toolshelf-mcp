// install.sh --http-restart / --http-uninstall and the argument rules, against
// a fake launchctl, a temp LaunchAgents dir and a stand-in /health server.
// The real ~/Library/LaunchAgents and launchd are never touched. (The full
// --http install path builds first; it runs these same functions.)
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DIST, put, setupHome } from "./helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const INSTALL = join(ROOT, "install.sh");
const env = setupHome({ manifest: `@tool node dir=Node check=node\nnode 20.19.5 default\n` });
after(env.cleanup);

const nodeBin = join(env.components, "Node", "20.19.5", "bin");
mkdirSync(nodeBin, { recursive: true });
symlinkSync(process.execPath, join(nodeBin, "node"));

// An installed copy: what --http-restart needs from it
const prefix = join(env.home, "opt", "toolshelf-mcp");
put(join(prefix, "INSTALLED"), "source=test\n");
mkdirSync(join(prefix, "dist"), { recursive: true });
copyFileSync(join(DIST, "launchd.js"), join(prefix, "dist", "launchd.js"));
put(join(prefix, "launchd", "com.toolshelf.mcp.plist.in"), readFileSync(join(ROOT, "launchd", "com.toolshelf.mcp.plist.in"), "utf-8"));

const agents = join(env.home, "LaunchAgents");
const plist = join(agents, "com.toolshelf.mcp.plist");
const fake = join(env.home, "fake-launchd");
const token = "f".repeat(64);
put(join(env.home, ".config", "toolshelf", "token"), `${token}\n`, 0o600);
const uid = process.getuid();
const service = `gui/${uid}/com.toolshelf.mcp`;

// launchctl: logs calls; "loaded" and the server's pid live in files.
put(join(fake, "pid"), "100\n");
const launchctl = join(env.home, "bin", "launchctl");
put(launchctl, `#!/bin/sh
d=${JSON.stringify(fake)}
echo "$*" >> "$d/calls"
bump() { echo $(( $(cat "$d/pid") + 1 )) > "$d/pid"; }
case "$1" in
  print)     [ -f "$d/loaded" ] ;;
  bootstrap) touch "$d/loaded"; bump ;;
  bootout)   rm -f "$d/loaded" ;;
  kill)      [ -f "$d/loaded" ] && bump ;;
  kickstart) bump ;;
  *)         exit 64 ;;
esac
`, 0o755);

let port;
let health;
before(async () => {
  // /health answers only while "loaded", with the current fake pid
  health = createServer((req, res) => {
    if (!existsSync(join(fake, "loaded"))) return res.destroy();
    const active = Number(readFileSync(join(fake, "active"), { encoding: "utf-8", flag: "a+" }) || 0);
    res.end(JSON.stringify({ status: "ok", active, pid: Number(readFileSync(join(fake, "pid"), "utf-8")) }));
  });
  await new Promise((r) => health.listen(0, "127.0.0.1", r));
  port = health.address().port;
});
after(() => health?.close());

/** Run install.sh (async: the /health server lives in this process). */
const install = (args, extra = {}) =>
  new Promise((resolve) => {
    execFile("sh", [INSTALL, "--prefix", prefix, "--components", env.components, "--manifest", env.manifestPath, ...args], {
      encoding: "utf-8",
      env: {
        HOME: env.home,
        PATH: "/usr/bin:/bin",
        XDG_CONFIG_HOME: join(env.home, ".config"),
        TOOLSHELF_LAUNCH_AGENTS: agents,
        TOOLSHELF_LAUNCHCTL: launchctl,
        TOOLSHELF_HTTP_PORT: String(port),
        TOOLSHELF_HTTP_WAIT_SEC: "5",
        ...extra,
      },
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout + stderr }));
  });
const calls = () => (existsSync(join(fake, "calls")) ? readFileSync(join(fake, "calls"), "utf-8").trim().split("\n") : []);
const resetCalls = () => writeFileSync(join(fake, "calls"), "");

test("arguments: the no-build actions stand alone", async () => {
  for (const args of [["--http", "--http-uninstall"], ["--http-restart", "--http-uninstall"], ["--register", "--http-restart"], ["--print-config", "--http-uninstall"]]) {
    const r = await install(args);
    assert.notEqual(r.code, 0, args.join(" "));
    assert.match(r.out, /install\.sh: /);
  }
  assert.ok(!existsSync(agents), "nothing written");
  assert.deepEqual(calls(), []);
});

test("--http-restart: no install there → refused", async () => {
  const r = await new Promise((resolve) => {
    execFile("sh", [INSTALL, "--http-restart", "--prefix", join(env.home, "nothing"), "--components", env.components, "--manifest", env.manifestPath], {
      env: { HOME: env.home, PATH: "/usr/bin:/bin", TOOLSHELF_LAUNCH_AGENTS: agents, TOOLSHELF_LAUNCHCTL: launchctl },
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout + stderr }));
  });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /no toolshelf install at/);
});

test("first time: writes the agent and bootstraps it; waits for the server", async () => {
  resetCalls();
  const r = await install(["--http-restart"]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(calls(), [`print ${service}`, `bootstrap gui/${uid} ${plist}`]);
  assert.match(r.out, /server is up: http:\/\/127\.0\.0\.1:\d+\/mcp \(pid 101\)/);
  const p = readFileSync(plist, "utf-8");
  assert.ok(p.includes(`<string>${join(prefix, "dist", "index.js")}</string>`));
  assert.ok(p.includes(`<string>${join(nodeBin, "node")}</string>`));
  assert.ok(existsSync(join(env.home, ".local", "state", "toolshelf")), "log dir made");
  assert.ok(!r.out.includes(token), "never prints the token");
});

test("again, same agent: SIGTERM (drain), says what it waits for, waits for a new pid", async () => {
  resetCalls();
  writeFileSync(join(fake, "active"), "2");
  const r = await install(["--http-restart"]);
  writeFileSync(join(fake, "active"), "0");
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(calls(), [`print ${service}`, `kill TERM ${service}`]);
  assert.match(r.out, /2 call\(s\) still running \(pid 101\)/);
  assert.match(r.out, /\(pid 102\)/);
});

test("the agent changed (proxy now set): boot out, then bootstrap the new definition", async () => {
  resetCalls();
  const r = await install(["--http-restart"], { https_proxy: "http://127.0.0.1:3128" });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(calls(), [`print ${service}`, `bootout ${service}`, `print ${service}`, `bootstrap gui/${uid} ${plist}`]);
  assert.match(readFileSync(plist, "utf-8"), /<key>https_proxy<\/key>\s*<string>http:\/\/127\.0\.0\.1:3128<\/string>/);
});

test("a server that answers with the old pid forever: fails with where to look", async () => {
  resetCalls();
  // print → loaded; kill doesn't restart anything
  const stuck = join(env.home, "bin", "launchctl-stuck");
  put(stuck, `#!/bin/sh\necho "$*" >> ${JSON.stringify(join(fake, "calls"))}\nexit 0\n`, 0o755);
  const r = await install(["--http-restart"], { https_proxy: "http://127.0.0.1:3128", TOOLSHELF_LAUNCHCTL: stuck, TOOLSHELF_HTTP_WAIT_SEC: "2" });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /did not answer .* after 2s; see .*http\.log/);
});

test("--http-uninstall: boots out, removes the agent, keeps the token, never prints it", async () => {
  resetCalls();
  const r = await install(["--http-uninstall"]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(calls(), [`print ${service}`, `bootout ${service}`]);
  assert.ok(!existsSync(plist));
  assert.equal(readFileSync(join(env.home, ".config", "toolshelf", "token"), "utf-8").trim(), token);
  assert.ok(!r.out.includes(token));
  assert.match(r.out, /--register/);
  // twice: nothing loaded, nothing to remove, still fine
  resetCalls();
  const again = await install(["--http-uninstall"]);
  assert.equal(again.code, 0, again.out);
  assert.deepEqual(calls(), [`print ${service}`]);
});

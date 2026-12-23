// install.sh --http-restart / --http-uninstall and the argument rules, against
// a fake launchctl, a temp LaunchAgents dir and a stand-in /health server.
// The real ~/Library/LaunchAgents and launchd are never touched. (The full
// --http install path builds first; it runs these same functions.)
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
const LABEL = "com.toolshelf.mcp";
const plistOf = (l) => join(agents, `${l}.plist`);
const fake = join(env.home, "fake-launchd");
const token = "f".repeat(64);
put(join(env.home, ".config", "toolshelf", "token"), `${token}\n`, 0o600);
const uid = process.getuid();
const svc = (l) => `gui/${uid}/${l}`;

// A fake launchd with several agents. Per label: $d/<label>.loaded and
// $d/<label>.pid (running pid; empty = stopped). $d/serving: the pid /health
// answers with; $d/pending: a started server waiting for the port. SIGTERM to
// the serving one hands the port to the pending one; the old one keeps running
// while $d/drain exists (its calls), else stops. Calls are logged.
mkdirSync(fake, { recursive: true });
put(join(fake, "next"), "100\n");
const launchctl = join(env.home, "bin", "launchctl");
put(launchctl, `#!/bin/sh
d=${JSON.stringify(fake)}
echo "$*" >> "$d/calls"
label() { basename "$1" .plist | sed 's|.*/||'; }
get() { cat "$d/$1" 2>/dev/null; }
case "$1" in
  print)
    l=$(label "$2"); [ -f "$d/$l.loaded" ] || exit 113
    # $l.stopafter: a draining server whose calls end after that many prints
    if [ -f "$d/$l.stopafter" ]; then
      k=$(( $(get "$l.stopafter") - 1 ))
      if [ $k -le 0 ]; then rm -f "$d/$l.stopafter"; : > "$d/$l.pid"; else echo $k > "$d/$l.stopafter"; fi
    fi
    p=$(get "$l.pid"); [ -n "$p" ] && printf '\\tstate = running\\n\\tpid = %s\\n' "$p"
    exit 0 ;;
  bootstrap)
    l=$(label "$3"); touch "$d/$l.loaded"
    n=$(( $(get next) + 1 )); echo $n > "$d/next"; echo $n > "$d/$l.pid"
    if [ -z "$(get serving)" ]; then echo $n > "$d/serving"; else echo $n > "$d/pending"; fi ;;
  kill)
    l=$(label "$3"); p=$(get "$l.pid"); [ -n "$p" ] || exit 3
    if [ "$p" = "$(get serving)" ]; then get pending > "$d/serving"; : > "$d/pending"; fi
    [ -f "$d/drain" ] || : > "$d/$l.pid" ;;
  bootout)
    l=$(label "$2"); [ -f "$d/$l.loaded" ] || exit 113
    p=$(get "$l.pid"); rm -f "$d/$l.loaded"; : > "$d/$l.pid"
    if [ -n "$p" ] && [ "$p" = "$(get serving)" ]; then get pending > "$d/serving"; : > "$d/pending"; fi ;;
  *) exit 64 ;;
esac
`, 0o755);

const st = (f) => (existsSync(join(fake, f)) ? readFileSync(join(fake, f), "utf-8").trim() : "");
const setSt = (f, v) => writeFileSync(join(fake, f), v);

let port;
let health;
before(async () => {
  // /health answers with the serving pid, while one serves
  health = createServer((req, res) => {
    const pid = st("serving");
    if (!pid) return res.destroy();
    res.end(JSON.stringify({ status: "ok", active: Number(st("active") || 0), pid: Number(pid) }));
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

test("first time: writes both agents, starts .a, waits for the server", async () => {
  resetCalls();
  const r = await install(["--http-restart"]);
  assert.equal(r.code, 0, r.out);
  const c = calls();
  assert.ok(c.includes(`bootstrap gui/${uid} ${plistOf(`${LABEL}.a`)}`), c.join("\n"));
  assert.ok(!c.some((x) => x.startsWith("kill") || x.startsWith("bootout")), c.join("\n"));
  assert.match(r.out, /server is up: http:\/\/127\.0\.0\.1:\d+\/mcp \(pid 101\)/);
  assert.match(r.out, /Starting com\.toolshelf\.mcp\.a on the new code/);
  for (const s of ["a", "b"]) {
    const p = readFileSync(plistOf(`${LABEL}.${s}`), "utf-8");
    assert.ok(p.includes(`<string>${LABEL}.${s}</string>`));
    assert.ok(p.includes(`<string>${join(prefix, "dist", "index.js")}</string>`));
    assert.ok(p.includes(`<string>${join(nodeBin, "node")}</string>`));
  }
  assert.ok(existsSync(join(env.home, ".local", "state", "toolshelf")), "log dir made");
  assert.ok(!r.out.includes(token), "never prints the token");
});

test("again, calls running: starts .b, hands over from .a at once; .a keeps finishing its calls", async () => {
  resetCalls();
  setSt("active", "2");
  setSt("drain", "");
  const r = await install(["--http-restart"]);
  setSt("active", "0");
  assert.equal(r.code, 0, r.out);
  const c = calls();
  const boot = c.indexOf(`bootstrap gui/${uid} ${plistOf(`${LABEL}.b`)}`);
  const term = c.indexOf(`kill TERM ${svc(`${LABEL}.a`)}`);
  assert.ok(boot >= 0 && term > boot, `start the new one, then hand over:\n${c.join("\n")}`);
  assert.match(r.out, /Handing over from com\.toolshelf\.mcp\.a \(pid 101\)/);
  assert.match(r.out, /2 call\(s\) running on pid 101 finish there; new calls go to the new server/);
  assert.match(r.out, /server is up: .*\(pid 102\)/);
  assert.equal(st(`${LABEL}.a.pid`), "101", ".a still running: draining");
});

test("third install while .a still drains: waits for it, then reloads .a (proxy now set) and hands over from .b", async () => {
  resetCalls();
  // .a's calls end after install.sh has looked at it a few times
  setSt(`${LABEL}.a.stopafter`, "3");
  const r = await install(["--http-restart"], { https_proxy: "http://127.0.0.1:3128" });
  rmSync(join(fake, "drain"), { force: true });
  assert.equal(r.code, 0, r.out);
  const c = calls();
  assert.match(r.out, /waiting for com\.toolshelf\.mcp\.a: the server of an earlier install is still finishing/);
  const out = c.indexOf(`bootout ${svc(`${LABEL}.a`)}`);
  const boot = c.indexOf(`bootstrap gui/${uid} ${plistOf(`${LABEL}.a`)}`);
  const term = c.indexOf(`kill TERM ${svc(`${LABEL}.b`)}`);
  assert.ok(out >= 0 && boot > out && term > boot, c.join("\n"));
  assert.match(r.out, /\(pid 103\)/);
  assert.match(readFileSync(plistOf(`${LABEL}.a`), "utf-8"), /<key>https_proxy<\/key>\s*<string>http:\/\/127\.0\.0\.1:3128<\/string>/);
});

test("moving off the single agent: starts .a, boots the old one out (its calls finish), removes its plist", async () => {
  // reset: only the old single agent, serving
  for (const l of [`${LABEL}.a`, `${LABEL}.b`]) {
    rmSync(join(fake, `${l}.loaded`), { force: true });
    setSt(`${l}.pid`, "");
  }
  setSt(`${LABEL}.loaded`, "");
  setSt(`${LABEL}.pid`, "90");
  setSt("serving", "90");
  setSt("pending", "");
  put(plistOf(LABEL), "<plist/>\n");
  resetCalls();
  const r = await install(["--http-restart"]);
  assert.equal(r.code, 0, r.out);
  const c = calls();
  assert.ok(c.includes(`bootstrap gui/${uid} ${plistOf(`${LABEL}.a`)}`), c.join("\n"));
  assert.ok(c.includes(`bootout ${svc(LABEL)}`), c.join("\n"));
  assert.ok(!c.some((x) => x.startsWith("kill")), c.join("\n"));
  assert.match(r.out, /Moving off the single agent com\.toolshelf\.mcp/);
  assert.ok(!existsSync(plistOf(LABEL)), "old plist removed");
  assert.match(r.out, /server is up: .*\(pid 104\)/);
});

test("a server that answers with the old pid forever: fails with where to look", async () => {
  resetCalls();
  // every launchctl call succeeds and changes nothing
  const stuck = join(env.home, "bin", "launchctl-stuck");
  put(stuck, `#!/bin/sh\necho "$*" >> ${JSON.stringify(join(fake, "calls"))}\nexit 0\n`, 0o755);
  const r = await install(["--http-restart"], { TOOLSHELF_LAUNCHCTL: stuck, TOOLSHELF_HTTP_WAIT_SEC: "2" });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /did not answer .* after 2s; see .*http\.log/);
});

test("--http-uninstall: boots out both agents, removes them, keeps the token, never prints it", async () => {
  resetCalls();
  const r = await install(["--http-uninstall"]);
  assert.equal(r.code, 0, r.out);
  const c = calls();
  assert.ok(c.includes(`bootout ${svc(`${LABEL}.a`)}`), c.join("\n"));
  for (const l of [`${LABEL}.a`, `${LABEL}.b`, LABEL]) assert.ok(!existsSync(plistOf(l)), l);
  assert.equal(readFileSync(join(env.home, ".config", "toolshelf", "token"), "utf-8").trim(), token);
  assert.ok(!r.out.includes(token));
  assert.match(r.out, /--register/);
  // twice: nothing loaded, nothing to remove, still fine
  resetCalls();
  const again = await install(["--http-uninstall"]);
  assert.equal(again.code, 0, again.out);
  assert.ok(!calls().some((x) => x.startsWith("bootout")), calls().join("\n"));
});

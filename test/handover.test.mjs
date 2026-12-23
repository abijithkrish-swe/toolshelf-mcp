// Two servers on one port (src/http.ts, install.sh "Two agents take turns"):
// a new server waits for the port and takes it when the old one lets go; the
// old one exits 0 once handed over, 1 when nobody took over; at login the
// second server steps aside.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { DIST, setupHome } from "./helpers.mjs";

const env = setupHome();
after(env.cleanup);
const tokenFile = join(env.home, ".config", "toolshelf", "token");
const children = [];
after(() => children.forEach((c) => c.kill("SIGKILL")));

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

function start(port, extraEnv = {}) {
  const c = spawn(process.execPath, [join(DIST, "index.js"), "--http", "--port", String(port), "--token-file", tokenFile], {
    env: { ...process.env, TOOLSHELF_HTTP_DRAIN_SEC: "5", ...extraEnv },
    stdio: ["ignore", "ignore", "pipe"],
  });
  c.err = "";
  c.stderr.on("data", (d) => (c.err += d));
  c.exited = new Promise((r) => c.once("exit", (code) => r(code)));
  children.push(c);
  return c;
}

const until = async (cond, ms = 5000) => {
  for (let t = 0; t < ms && !cond(); t += 25) await new Promise((r) => setTimeout(r, 25));
  return cond();
};

async function health(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
    return await r.json();
  } catch {
    return undefined;
  }
}

test("handover: the new server waits, takes the port at once on SIGTERM; the old one exits 0", async () => {
  const port = await freePort();
  const a = start(port);
  assert.ok(await until(() => a.err.includes("listening")), a.err);
  const b = start(port);
  assert.ok(await until(() => b.err.includes("in use; waiting")), b.err);
  assert.equal((await health(port))?.pid, a.pid, "the old one still serves");
  const t0 = Date.now();
  a.kill("SIGTERM");
  assert.ok(await until(() => b.err.includes("listening")), b.err);
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  assert.equal((await health(port))?.pid, b.pid);
  assert.equal(await a.exited, 0);
  assert.match(a.err, new RegExp(`pid ${b.pid} serves now`));
  b.kill("SIGKILL");
});

test("login: both start; the second steps aside after the takeover time and exits 0", async () => {
  const port = await freePort();
  const a = start(port);
  assert.ok(await until(() => a.err.includes("listening")), a.err);
  const b = start(port, { TOOLSHELF_HTTP_TAKEOVER_SEC: "1" });
  assert.equal(await b.exited, 0);
  assert.match(b.err, /another toolshelf server \(pid \d+\) serves port \d+; this one stays stopped/);
  assert.equal((await health(port))?.pid, a.pid);
  a.kill("SIGKILL");
});

test("a stray SIGTERM with no other server: exits 1, so launchd starts it again", async () => {
  const port = await freePort();
  const a = start(port);
  assert.ok(await until(() => a.err.includes("listening")), a.err);
  a.kill("SIGTERM");
  assert.equal(await a.exited, 1);
  assert.match(a.err, /no other server took over/);
});

test("port held by something else: fails after the takeover time (launchd retries)", async () => {
  const port = await freePort();
  const other = createServer((s) => s.destroy());
  await new Promise((r) => other.listen(port, "127.0.0.1", r));
  try {
    const b = start(port, { TOOLSHELF_HTTP_TAKEOVER_SEC: "1" });
    assert.notEqual(await b.exited, 0);
  } finally {
    other.close();
  }
});

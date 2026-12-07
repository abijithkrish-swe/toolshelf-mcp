// Real sandboxed runs (macOS sandbox-exec). These prove the isolation claims:
// writes, secrets, env, network, temp dir, timeout, output tail and logs.
// Skipped when already inside a toolshelf sandbox, where sandbox-exec can't nest.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { DIST, IN_SANDBOX, makeProject, put, setupHome } from "./helpers.mjs";

const skip = IN_SANDBOX ? "sandbox-exec can't run inside toolshelf's own sandbox; run npm test from a terminal" : false;

const env = setupHome();
after(env.cleanup);
const { loadManifest } = await import(`${DIST}/components.js`);
const s = await import(`${DIST}/sandbox.js`);
const m = loadManifest();
const project = makeProject(env.home, "app");
put(join(env.home, ".ssh", "id_test"), "PRIVATE KEY\n");
put(join(env.home, ".config", "secrets", "vault.store"), "VAULT\n");
put(join(env.home, ".codex", "auth.json"), '{"tokens":"CODEX-TOKEN"}\n');

process.env.PARENT_SECRET = "hunter2";

const run = (command, extra = {}) =>
  s.runSandboxed(m, { tools: { fake: "25" }, command, cwd: project, timeoutSec: 20, tailChars: 8192, ...extra });

test("runs with the approved tool on PATH and its home var", { skip }, async () => {
  const r = await run('fake hello && echo "home=$FAKE_HOME"');
  assert.equal(r.exitCode, 0, r.tail);
  assert.match(r.tail, /fake 25\.0\.1 hello/);
  assert.match(r.tail, new RegExp(`home=${join(env.components, "Fake", "25.0.1")}`));
  assert.deepEqual(r.selected, [{ tool: "fake", version: "25.0.1" }]);
});

test("the environment is rebuilt, not inherited", { skip }, async () => {
  const r = await run('echo "secret=[$PARENT_SECRET] sandbox=$TOOLSHELF_SANDBOX path=$PATH"');
  assert.match(r.tail, /secret=\[\] sandbox=1/);
  assert.doesNotMatch(r.tail, /homebrew|\.local\/bin/, "only component bins + system dirs on PATH");
});

test("pnpm keeps its store, cache and state in the sandbox caches, never ~/Library", { skip }, async () => {
  const r = await run(
    'echo "home=$PNPM_HOME"; for p in npm pnpm; do for k in store cache state; do ' +
      'eval "echo $p-$k=\\$${p}_config_${k}_dir"; done; ' +
      'eval "echo $p-manage=\\$${p}_config_manage_package_manager_versions"; done',
  );
  const root = join(env.home, ".cache", "toolshelf", "pnpm");
  assert.match(r.tail, new RegExp(`^home=${root}/`, "m"));
  for (const p of ["npm", "pnpm"]) {  // pnpm ≤ 10 reads npm_config_*, ≥ 11 pnpm_config_*
    for (const k of ["store", "cache", "state"]) {
      assert.match(r.tail, new RegExp(`^${p}-${k}=${root}/`, "m"), `${p}_config_${k}_dir should be under ${root}`);
    }
    assert.match(r.tail, new RegExp(`^${p}-manage=false$`, "m"), "pnpm must not switch itself to another version");
  }
  assert.doesNotMatch(r.tail, /Library/);
});

test("the profile allows only pnpm's own lock dir in /tmp, not /tmp itself", { skip }, async () => {
  const r = await run("true");
  const profile = readFileSync(r.logPath.replace(/\.log$/, ".sb"), "utf-8");
  assert.ok(profile.includes(`(subpath "/private/tmp/pnpm-store-operation-locks-${process.getuid()}")`));
  assert.doesNotMatch(profile, /\(subpath "\/private\/tmp"\)|\(subpath "\/tmp"\)/);
});

test("writes: the project yes; home, /tmp no", { skip }, async () => {
  const r = await run(
    "echo ok > built.txt && echo built; " +
      'echo x > "$HOME/outside.txt" 2>&1 || echo home-denied; ' +
      "echo x > /tmp/toolshelf-test-$$ 2>&1 || echo tmp-denied",
  );
  assert.match(r.tail, /built/);
  assert.equal(readFileSync(join(project, "built.txt"), "utf-8"), "ok\n");
  assert.match(r.tail, /home-denied/);
  assert.match(r.tail, /tmp-denied/);
  assert.ok(!existsSync(join(env.home, "outside.txt")));
  assert.equal(s.sandboxDenied(r.logPath), true);
});

test("$TMPDIR is private to the run and removed afterwards", { skip }, async () => {
  const r = await run('echo data > "$TMPDIR/scratch" && cat "$TMPDIR/scratch" && echo "$TMPDIR" > tmpdir.txt');
  assert.equal(r.exitCode, 0, r.tail);
  assert.match(r.tail, /data/);
  const tmp = readFileSync(join(project, "tmpdir.txt"), "utf-8").trim();
  assert.ok(tmp.startsWith(join(env.home, ".cache", "toolshelf", "tmp")), tmp);
  assert.ok(!existsSync(tmp), "per-run tmp is deleted");
  assert.equal(s.sandboxDenied(r.logPath), false);
});

test("here-documents and =(…) work (zsh temp files go to $TMPDIR, not /tmp)", { skip }, async () => {
  const r = await run("cat <<'EOF'\nheredoc-ok\nEOF\ncat =(echo procsub-ok)");
  assert.equal(r.exitCode, 0, r.tail);
  assert.match(r.tail, /heredoc-ok/);
  assert.match(r.tail, /procsub-ok/);
  assert.equal(s.sandboxDenied(r.logPath), false, r.tail);
});

test("secrets are unreadable", { skip }, async () => {
  const r = await run("cat ~/.ssh/id_test 2>&1; cat ~/.config/secrets/vault.store 2>&1; ls ~/.ssh 2>&1; true");
  assert.doesNotMatch(r.tail, /PRIVATE KEY|VAULT/, "contents never leak");
  assert.match(r.tail, /\.ssh\/id_test: Operation not permitted/);
  assert.match(r.tail, /vault\.store: Operation not permitted/);
  assert.match(r.tail, /ls: .*\.ssh: Operation not permitted/, "not even listable");
});

test("agent app credentials are unreadable (Codex / ChatGPT: ~/.codex)", { skip }, async () => {
  const r = await run("cat ~/.codex/auth.json 2>&1; ls ~/.codex 2>&1; true");
  assert.doesNotMatch(r.tail, /CODEX-TOKEN/);
  assert.match(r.tail, /\.codex\/auth\.json: Operation not permitted/);
  assert.match(r.tail, /ls: .*\.codex: Operation not permitted/);
});

test("network: localhost TCP allowed, unix sockets denied", { skip }, async (t) => {
  const tcp = createServer((c) => c.end("pong\n"));
  await new Promise((res) => tcp.listen(0, "127.0.0.1", res));
  const sock = join(project, "s.sock");
  const unix = createServer((c) => c.end("unix-pong\n"));
  await new Promise((res) => unix.listen(sock, res));
  t.after(() => { tcp.close(); unix.close(); });

  const port = tcp.address().port;
  const r = await run(`/usr/bin/nc -w 2 127.0.0.1 ${port} </dev/null; /usr/bin/nc -w 2 -U ${sock} </dev/null 2>&1 || echo unix-denied`);
  assert.match(r.tail, /pong/);
  assert.doesNotMatch(r.tail, /unix-pong/);
  assert.match(r.tail, /unix-denied/);
});

test("the generated profile denies network and writes by default", { skip }, async () => {
  const r = await run("true");
  const profile = readFileSync(r.logPath.replace(/\.log$/, ".sb"), "utf-8");
  assert.match(profile, /\(deny network\*\)/);
  assert.match(profile, /\(deny file-write\*\)/);
  assert.ok(profile.includes(`(subpath "${project}")`));
  assert.ok(profile.includes(`(subpath "${join(env.home, ".ssh")}")`));
});

test("exit codes and the log (header + footer, flushed on return)", { skip }, async () => {
  const r = await run("echo to-log; exit 3");
  assert.equal(r.exitCode, 3);
  const log = readFileSync(r.logPath, "utf-8");
  assert.match(log, /^# toolshelf run \S+ \(sandbox\)\n# cwd: .*\n# tools: fake 25\.0\.1\n# command: echo to-log; exit 3\n/);
  assert.match(log, /to-log/);
  assert.match(log, /\n# exit: 3 after \d+ ms\n$/);
});

test("timeout kills the whole process group, and no later command starts", { skip }, async () => {
  const started = Date.now();
  // Regression: zsh used to run `echo never` after its foreground sleep got TERM.
  const r = await run("sleep 30 & sleep 30; echo never; touch ran-after-timeout", { timeoutSec: 1 });
  await new Promise((res) => setTimeout(res, 300));
  assert.ok(!existsSync(join(project, "ran-after-timeout")), "a command after the timeout ran");
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - started < 10_000, "returned soon after the timeout");
  assert.doesNotMatch(r.tail, /never/);
  assert.match(readFileSync(r.logPath, "utf-8"), /# exit: \S+ \(timed out\)/);
});

test("output is cut to the last tailChars, starting at a whole line", { skip }, async () => {
  const r = await run("for i in $(seq 1 5000); do echo line-$i; done", { tailChars: 1024 });
  assert.equal(r.truncated, true);
  assert.ok(r.tail.length <= 1024);
  assert.match(r.tail, /^line-\d+\n/);
  assert.match(r.tail, /line-5000\n$/);
  assert.match(readFileSync(r.logPath, "utf-8"), /line-1\n/, "the log keeps everything");
});

test("refuses unapproved tools and non-projects before running anything", { skip }, async () => {
  await assert.rejects(run("true", { tools: { fake: "3.0" } }), /not approved/);
  await assert.rejects(run("true", { cwd: env.home }), /must be a project folder/);
});

test("Android SDK: env points at it (newest NDK); the profile reads it, not the rest of ~/Library", async (t) => {
  const sdk = join(env.home, "Library", "Android", "sdk");
  assert.deepEqual(s.androidEnv(join(env.home, "nope")), {}, "no SDK, no vars");
  put(join(sdk, "ndk", "27.0.12077973", "source.properties"), "x\n");
  put(join(sdk, "ndk", "28.2.13676358", "source.properties"), "x\n");
  put(join(sdk, "ndk", "notes.txt"), "x\n");
  assert.deepEqual(s.androidEnv(sdk), {
    ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk, ANDROID_NDK_HOME: join(sdk, "ndk", "28.2.13676358"),
  });
  const profile = s.buildProfile(project);
  assert.ok(profile.indexOf(`(allow file-read* (subpath "${s.ANDROID_SDK}"))`) > profile.indexOf("(deny file-read*"),
    "the SDK exception comes after the ~/Library deny (later rules win)");

  assert.ok(s.ANDROID_SDK.startsWith(env.home + "/"), "ANDROID_SDK must be inside the test home");
  if (skip) return t.skip(skip);
  // s.ANDROID_SDK is fixed at import (the test home's Library/Android/sdk)
  put(join(s.ANDROID_SDK, "platforms", "android-36", "android.jar"), "JAR\n");
  put(join(env.home, "Library", "Keychains", "login.keychain-db"), "SECRET\n");
  const sb = join(env.home, "android.sb");
  writeFileSync(sb, profile);
  const cat = (f) => spawnSync("/usr/bin/sandbox-exec", ["-f", sb, "/bin/cat", f], { encoding: "utf-8" });
  assert.equal(cat(join(s.ANDROID_SDK, "platforms", "android-36", "android.jar")).stdout, "JAR\n");
  assert.notEqual(cat(join(env.home, "Library", "Keychains", "login.keychain-db")).status, 0, "rest of ~/Library stays unreadable");
  assert.notEqual(spawnSync("/usr/bin/sandbox-exec", ["-f", sb, "/bin/sh", "-c", `echo x > "${s.ANDROID_SDK}/w"`]).status, 0, "SDK is read-only");
});

test("xcrun: only its xcrun_db-* cache files in the per-user temp dir (2026-12-07)", async (t) => {
  // cc/ld call xcrun, which caches in DARWIN_USER_TEMP_DIR (not $TMPDIR) and
  // printed "couldn't create cache file" on every iOS/macOS link.
  const rxs = s.xcrunCacheWrites();
  assert.equal(rxs.length, 1);
  const re = new RegExp(rxs[0]);
  const dir = realpathSync(spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf-8" }).stdout.trim());
  assert.ok(re.test(`${dir.replace(/\/$/, "")}/xcrun_db-wOhUcoIQ`));
  assert.ok(!re.test(`${dir.replace(/\/$/, "")}/other-file`), "other files in that temp dir stay read-only");
  assert.ok(!re.test(`${dir.replace(/\/$/, "")}/sub/xcrun_db-x`), "no subfolders");

  if (skip) return t.skip(skip);
  const sb = join(env.home, "xcrun.sb");
  writeFileSync(sb, s.buildProfile(project, rxs));
  const sh = (cmd) => spawnSync("/usr/bin/sandbox-exec", ["-f", sb, "/bin/sh", "-c", cmd]).status;
  const f = `${dir.replace(/\/$/, "")}/xcrun_db-toolshelftest`;
  assert.equal(sh(`echo x > "${f}" && rm -f "${f}"`), 0);
  assert.notEqual(sh(`echo x > "${dir.replace(/\/$/, "")}/toolshelf-not-allowed"`), 0);
});

test("Flutter: only its stamp and lock files in bin/cache are writable (2026-12-03)", async (t) => {
  // flutter's launcher rewrites bin/cache/engine.stamp + engine.realm on every
  // run and aborts (set -e) when it can't; the engine artifacts stay read-only.
  const root = join(env.home, "Components", "Flutter", "9.9.9");
  assert.deepEqual(s.sdkStampWrites({}), [], "no FLUTTER_ROOT, no extra writes");
  const src = readFileSync(join(DIST, "sandbox.js"), "utf-8");
  assert.match(src, /if \(env\.FLUTTER_ROOT\)\s*env\.XDG_CONFIG_HOME = caches\.flutterConfig/,
    "Flutter runs get a writable XDG_CONFIG_HOME (it exits when ~/.config/flutter can't be created)");
  const [rx] = s.sdkStampWrites({ FLUTTER_ROOT: root });
  const re = new RegExp(rx);
  for (const f of ["engine.stamp", "engine.stamp.tmp.4242", "engine.realm", "lockfile", ".upgrade_lock"]) {
    assert.ok(re.test(`${root}/bin/cache/${f}`), f);
  }
  for (const f of ["dart-sdk/bin/dart", "engine.stamp.x", "artifacts/engine/x"]) {
    assert.ok(!re.test(`${root}/bin/cache/${f}`), `not ${f}`);
  }
  assert.match(s.buildProfile(project, [rx]), /\(regex #"\^.*Flutter\/9\\\.9\\\.9\/bin\/cache\//);

  if (skip) return t.skip(skip);
  const cache = join(root, "bin", "cache");
  put(join(cache, "engine.stamp"), "old\n");
  put(join(cache, "dart-sdk", "VERSION"), "3\n");
  const profile = join(env.home, "flutter.sb");
  writeFileSync(profile, s.buildProfile(project, [rx]));
  const sh = (cmd) => spawnSync("/usr/bin/sandbox-exec", ["-f", profile, "/bin/sh", "-c", cmd]).status;
  assert.equal(sh(`echo new > "${cache}/engine.stamp.tmp.1" && mv "${cache}/engine.stamp.tmp.1" "${cache}/engine.stamp"`), 0);
  assert.equal(readFileSync(join(cache, "engine.stamp"), "utf-8"), "new\n");
  assert.notEqual(sh(`echo x > "${cache}/dart-sdk/VERSION"`), 0, "SDK files stay read-only");
  assert.notEqual(sh(`echo x > "${cache}/other"`), 0, "other bin/cache files stay read-only");
});

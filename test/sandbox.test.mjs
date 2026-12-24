// Real sandboxed runs (macOS sandbox-exec). These prove the isolation claims:
// writes, secrets, env, network, temp dir, timeout, output tail and logs.
// Skipped when already inside a toolshelf sandbox, where sandbox-exec can't nest.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { DIST, IN_SANDBOX, makeProject, put, setupHome } from "./helpers.mjs";

const skip = IN_SANDBOX ? "sandbox-exec can't run inside toolshelf's own sandbox; run npm test from a terminal" : false;

const env = setupHome();
after(env.cleanup);
const { loadManifest } = await import(`${DIST}/components.js`);
const s = await import(`${DIST}/sandbox.js`);
const { readToolsrc: readToolsrcFor } = await import(`${DIST}/toolsrc.js`);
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

test("tool state ($XDG_STATE_HOME: logs, swap) is writable and per run", { skip }, async () => {
  const r = await run('mkdir -p "$XDG_STATE_HOME/nvim/logs" && echo ok > "$XDG_STATE_HOME/nvim/logs/x" && cat "$XDG_STATE_HOME/nvim/logs/x" && case "$XDG_STATE_HOME" in "$TMPDIR"/*) echo in-tmp;; esac');
  assert.equal(r.exitCode, 0, r.tail);
  assert.match(r.tail, /ok\s+in-tmp/);
  assert.equal(s.sandboxDenied(r.logPath), false, r.tail);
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

test("processes left running after the command are stopped and reported", { skip }, async () => {
  // 1. A background job the command never waits for (seen by the tracker).
  // 2. A daemon that double-forks into its own session at once, like a test
  //    harness's, from a script in $TMPDIR (found by the run's temp folder).
  //    A script, not a copy of /bin/sleep: macOS kills copied Apple binaries.
  const r = await run(
    "/bin/sleep 304 </dev/null >/dev/null 2>&1 &!\n" +
      'print "while :; do /bin/sleep 305; done" > "$TMPDIR/acn-dev"\n' +
      `/usr/bin/perl -MPOSIX -e 'fork and exit; POSIX::setsid(); exec "/bin/zsh", "-f", "$ENV{TMPDIR}/acn-dev"' </dev/null >/dev/null 2>&1\n` +
      "/bin/sleep 2.5; echo started", // > one tracker poll (1 s)
  );
  assert.equal(r.exitCode, 0, r.tail);
  assert.deepEqual([...r.leftovers].sort(), ["sleep", "sleep", "zsh"]);
  const ps = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,stat=,command="], { encoding: "utf-8" }).stdout;
  const survivors = ps.split("\n").filter((l) => /sleep 30[45]$|\/acn-dev$/.test(l));
  assert.deepEqual(survivors, [], "a leftover is still running");

  const clean = await run("echo hi");
  assert.deepEqual(clean.leftovers, []);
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
  assert.deepEqual(s.androidPlatformTools(sdk), [], "no adb, no platform-tools on PATH");
  put(join(sdk, "platform-tools", "adb"), "#!/bin/sh\n", 0o755);
  assert.deepEqual(s.androidPlatformTools(sdk), [join(sdk, "platform-tools")]);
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

test("mobile: ~/.android writable for every run; IOS=build/device open only named ~/Library folders", async (t) => {
  const L = join(env.home, "Library");
  const X = join(L, "Developer", "Xcode");
  assert.deepEqual(s.androidUserWrites(), [join(env.home, ".android")]);
  assert.deepEqual(s.iosExtras(""), {});
  const b = s.iosExtras("build");
  const d = s.iosExtras("device");
  assert.ok(b.writes.includes(join(X, "DerivedData")) && b.writes.includes(join(L, "Caches", "org.swift.swiftpm")));
  assert.ok(!b.reads.includes(join(L, "Keychains")) && !b.unixSockets, "build: no signing, no devices");
  // The per-user temp dir: Xcode's tools write there under many names (result
  // bundles, NSIRD_*, swbuild.tmp.*, actool UUIDs, Untitled-*.uicatalog,
  // ibtoold-<pid>), so IOS= runs may write anywhere below it (2026-12-11), but
  // only by a write regex: it's never added to the read exceptions.
  const userTmp = realpathSync(spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf-8" }).stdout.trim()).replace(/\/$/, "");
  assert.ok(![...b.writes, ...b.reads].some((p) => userTmp === p || userTmp.startsWith(p + "/")), "temp dir only via the write regex");
  const rb = { test: (p) => b.writeRegexes.some((r) => new RegExp(r).test(p)) };
  for (const p of ["ResultBundle_2026-07-12_22-40-0012.xcresult/Info.plist", "TemporaryItems/NSIRD_xcodebuild_iPf6Za/x",
    "swbuild.tmp.utN4ofKF/x", "318AF0DF-F9EF-4546-B824-E3ED6B0B26D0", "Untitled-cyUZ60zc.uicatalog", "ibtoold-29850/IB"]) {
    assert.ok(rb.test(`${userTmp}/${p}`), p);
  }
  assert.ok(!rb.test(userTmp) && !rb.test(`${dirname(userTmp)}/C-other`), "not the folder itself or its siblings");
  assert.deepEqual(s.iosExtras("").writeRegexes, undefined, "no IOS=: the temp dir stays read-only");
  assert.ok(b.reads.includes(join(env.home, "Library", "Developer", "DVTDownloads")), "Xcode's downloaded components readable");
  assert.ok(d.reads.includes(join(L, "Keychains")) && d.unixSockets.includes("/private/var/run/usbmuxd"));
  for (const x of [b, d]) {
    const all = [...x.writes, ...x.reads];
    assert.ok(!all.some((p) => p === X || p.startsWith(join(X, "CodingAssistant"))), "CodingAssistant stays closed");
    assert.ok(!all.includes(L), "never all of ~/Library");
  }
  const profile = s.buildProfile(project, [], d);
  assert.match(profile, /\(allow network-outbound \(remote unix-socket \(path-literal "\/private\/var\/run\/usbmuxd"\)\)\)/);
  assert.ok(profile.indexOf(`(subpath "${join(L, "Keychains")}")`) > profile.indexOf("(deny file-read*"),
    "the keychain read comes after the ~/Library deny (later rules win)");

  if (skip) return t.skip(skip);
  put(join(L, "Keychains", "login.keychain-db"), "KC\n");
  put(join(X, "CodingAssistant", "token"), "TOKEN\n");
  put(join(X, "DerivedData", "x"), "D\n");
  const run = (extras, cmd) => {
    const sb = join(env.home, "mobile.sb");
    writeFileSync(sb, s.buildProfile(project, [], extras));
    return spawnSync("/usr/bin/sandbox-exec", ["-f", sb, "/bin/sh", "-c", cmd]).status;
  };
  assert.equal(run(b, `echo y > "${X}/DerivedData/y"`), 0, "build: DerivedData writable");
  assert.notEqual(run(b, `cat "${L}/Keychains/login.keychain-db"`), 0, "build: keychain closed");
  assert.equal(run(d, `cat "${L}/Keychains/login.keychain-db" >/dev/null`), 0, "device: keychain readable");
  assert.notEqual(run(d, `cat "${X}/CodingAssistant/token"`), 0, "device: CodingAssistant still closed");
  assert.notEqual(run({}, `cat "${X}/DerivedData/x"`), 0, "no IOS=: ~/Library closed");
});

test("parent folders of opened ~/Library paths may be looked up (stat), not listed", async (t) => {
  // javac's toRealPath and xcodebuild's saves stat every parent; ~/Library
  // itself was denied (2026-12-08).
  const L = join(env.home, "Library");
  assert.deepEqual(
    s.parentLookups([join(L, "Android", "sdk"), join(env.home, ".android")], [L, join(env.home, ".ssh")]),
    [L, join(L, "Android"), join(L, "Android", "sdk")],
  );
  const profile = s.buildProfile(project, [], s.iosExtras("build"));
  assert.match(profile, new RegExp(`\\(allow file-read-metadata[^)]*\\(literal "${L.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\)`));

  if (skip) return t.skip(skip);
  put(join(L, "Android", "sdk", "platforms", "android-35", "core.jar"), "JAR\n");
  put(join(L, "Keychains", "secret"), "S\n");
  const sb = join(env.home, "lookup.sb");
  writeFileSync(sb, profile);
  const run = (cmd) => spawnSync("/usr/bin/sandbox-exec", ["-f", sb, "/bin/sh", "-c", cmd], { encoding: "utf-8" });
  assert.equal(run(`/bin/realpath "${L}/Android/sdk/platforms/android-35/core.jar"`).status, 0, "realpath through ~/Library works");
  assert.notEqual(run(`/bin/ls "${L}"`).status, 0, "~/Library still can't be listed");
  assert.notEqual(run(`/bin/cat "${L}/Keychains/secret"`).status, 0, "IOS=build: keychain still closed");
});

test(".toolsrc IOS= accepts build or device only", () => {
  const p = makeProject(env.home, "rc-ios");
  put(join(p, ".toolsrc"), "IOS=device\n");
  assert.equal(readToolsrcFor(p).ios, "device");
  put(join(p, ".toolsrc"), "IOS=everything\n");
  const rc = readToolsrcFor(p);
  assert.equal(rc.ios, undefined);
  assert.match(rc.unknown.join(), /IOS=everything \(use build or device\)/);
});

test("xcrun: only its xcrun_db-* cache files in the per-user temp dir (2026-12-07)", async (t) => {
  // cc/ld call xcrun, which caches in DARWIN_USER_TEMP_DIR (not $TMPDIR) and
  // printed "couldn't create cache file" on every iOS/macOS link.
  const rxs = s.xcrunCacheWrites();
  assert.equal(rxs.length, 2, "xcrun_db and the JVM's hsperfdata");
  const any = (p) => rxs.some((r) => new RegExp(r).test(p));
  const dir = realpathSync(spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf-8" }).stdout.trim());
  const d = dir.replace(/\/$/, "");
  assert.ok(any(`${d}/xcrun_db-wOhUcoIQ`));
  assert.ok(any(`${d}/hsperfdata_abijith-3885/75994`) && any(`${d}/hsperfdata_abijith-3885`));
  assert.ok(!any(`${d}/other-file`), "other files in that temp dir stay read-only");
  assert.ok(!any(`${d}/sub/xcrun_db-x`) && !any(`${d}/hsperfdata_u/deep/x`), "no deeper paths");
  const re = new RegExp(rxs[0]);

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
  // Android apps includeBuild Flutter's Gradle plugin, which Gradle builds in place
  const gre = new RegExp(s.sdkStampWrites({ FLUTTER_ROOT: root })[1]);
  const plugin = `${root}/packages/flutter_tools/gradle`;
  for (const f of [".gradle/9.5.1/checksums", "build/libs/x.jar", ".kotlin/sessions"]) assert.ok(gre.test(`${plugin}/${f}`), f);
  assert.ok(gre.test(plugin), "the plugin folder itself (Gradle checks it is writable)");
  for (const f of ["src/main/kotlin/x.kt", "build.gradle.kts"]) assert.ok(!gre.test(`${plugin}/${f}`), `not ${f}`);
  assert.ok(s.iosExtras("build").writes.includes(join(env.home, ".swiftpm")), "IOS=build: ~/.swiftpm writable");
  for (const p of [join(env.home, ".cocoapods"), join(env.home, "Library", "Caches", "CocoaPods")]) {
    assert.ok(s.iosExtras("build").writes.includes(p), `IOS=build: ${p} (CocoaPods) writable`);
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

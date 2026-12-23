// The launchd agent for --http (src/launchd.ts): rendering only, launchd is never touched.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DIST, setupHome } from "./helpers.mjs";

const env = setupHome();
after(env.cleanup);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE = join(ROOT, "launchd", "com.toolshelf.mcp.plist.in");
const { plistValues, renderPlist, drainSec, SLOT_LABELS, BASE_PATH } = await import(`${DIST}/launchd.js`);

const home = "/Users/me";
const base = {
  node: "/Users/me/Components/Node/20.19.5/bin/node",
  server: "/Users/me/Components/toolshelf-mcp/dist/index.js",
  home,
  components: "/Users/me/Components",
  manifest: "/Users/me/.config/components/components.conf",
  env: {},
};
const render = (input) => renderPlist(readFileSync(TEMPLATE, "utf-8"), plistValues(input));

test("defaults: HOME and a fixed PATH only; log under ~/.local/state; ExitTimeOut covers the drain", () => {
  const v = plistValues(base);
  assert.equal(v.label, "com.toolshelf.mcp.a");
  assert.deepEqual(SLOT_LABELS, ["com.toolshelf.mcp.a", "com.toolshelf.mcp.b"]);
  assert.equal(plistValues({ ...base, label: "com.toolshelf.mcp.b", home: "/Users/me", components: "/Users/me/Components", manifest: "/Users/me/.config/components/components.conf", env: {} }).label, "com.toolshelf.mcp.b");
  assert.deepEqual(v.environment, { HOME: home, PATH: BASE_PATH });
  assert.equal(v.log, "/Users/me/.local/state/toolshelf/http.log");
  assert.ok(v.exitTimeout >= 900, String(v.exitTimeout));
});

test("non-default paths, proxy and telemetry come from install time; the caller's PATH does not", () => {
  const v = plistValues({
    ...base,
    components: "/Volumes/Dev/Components",
    manifest: "/Users/me/dev/components.conf",
    env: {
      PATH: "/evil/bin:/usr/bin",
      https_proxy: "http://127.0.0.1:3128",
      http_proxy: "http://127.0.0.1:3128",
      no_proxy: "localhost,127.0.0.1",
      TOOLSHELF_PROXY: "http://127.0.0.1:3129",
      TOOLSHELF_OTLP_ENDPOINT: "http://127.0.0.1:4318",
      XDG_CONFIG_HOME: "/Users/me/.config", // default: left out
      XDG_STATE_HOME: "/Users/me/state",
      SECRET_THING: "nope",
      TOOLSHELF_HTTP_DRAIN_SEC: "1200",
    },
  });
  assert.equal(v.environment.PATH, BASE_PATH);
  assert.equal(v.environment.COMPONENTS, "/Volumes/Dev/Components");
  assert.equal(v.environment.COMPONENTS_MANIFEST, "/Users/me/dev/components.conf");
  assert.equal(v.environment.https_proxy, "http://127.0.0.1:3128");
  assert.equal(v.environment.no_proxy, "localhost,127.0.0.1");
  assert.equal(v.environment.TOOLSHELF_PROXY, "http://127.0.0.1:3129");
  assert.equal(v.environment.TOOLSHELF_OTLP_ENDPOINT, "http://127.0.0.1:4318");
  assert.equal(v.environment.XDG_CONFIG_HOME, undefined);
  assert.equal(v.environment.XDG_STATE_HOME, "/Users/me/state");
  assert.equal(v.environment.SECRET_THING, undefined);
  assert.equal(v.log, "/Users/me/state/toolshelf/http.log");
  assert.ok(v.exitTimeout > 1200);
});

test("drain time: the server's default when unset or bad", () => {
  assert.equal(drainSec({}), 900);
  assert.equal(drainSec({ TOOLSHELF_HTTP_DRAIN_SEC: "abc" }), 900);
  assert.equal(drainSec({ TOOLSHELF_HTTP_DRAIN_SEC: "30" }), 30);
});

test("the rendered plist: values escaped, no placeholder left, the keys launchd needs", () => {
  const out = render({ ...base, server: "/Users/me/My <Tools> & Co/dist/index.js", env: { no_proxy: "a&b" } });
  assert.doesNotMatch(out, /@[A-Z_]+@/);
  assert.ok(out.includes("<string>/Users/me/My &lt;Tools&gt; &amp; Co/dist/index.js</string>"));
  assert.ok(out.includes("<string>a&amp;b</string>"));
  assert.match(out, /<key>Label<\/key>\s*<string>com\.toolshelf\.mcp\.a<\/string>/);
  assert.match(out, /<string>--http<\/string>/);
  // restarted only after a failed exit: the agent handed over from stays stopped
  assert.match(out, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/);
  assert.match(out, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(out, /<key>ProcessType<\/key>\s*<string>Interactive<\/string>/);
  assert.match(out, /<key>ExitTimeOut<\/key>\s*<integer>\d+<\/integer>/);
});

test("the rendered plist is a valid property list (plutil)", { skip: !existsSync("/usr/bin/plutil") }, () => {
  const file = join(env.home, "agent.plist");
  writeFileSync(file, render({ ...base, env: { https_proxy: "http://127.0.0.1:3128" } }));
  execFileSync("/usr/bin/plutil", ["-lint", "-s", file]);
  const json = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf-8" }));
  assert.deepEqual(json.ProgramArguments, [base.node, base.server, "--http"]);
  assert.equal(json.EnvironmentVariables.https_proxy, "http://127.0.0.1:3128");
});

test("unknown placeholders are refused", () => {
  assert.throws(() => renderPlist("@NOPE@", plistValues(base)), /unknown placeholder @NOPE@/);
});

test("CLI: prints the plist for install.sh", () => {
  const out = execFileSync(process.execPath, [join(DIST, "launchd.js"), "--template", TEMPLATE, "--node", base.node,
    "--server", base.server, "--components", join(env.home, "Components"), "--manifest", env.manifestPath], {
    encoding: "utf-8",
    env: { HOME: env.home, PATH: "/usr/bin:/bin" },
  });
  assert.match(out, /<key>EnvironmentVariables<\/key>/);
  assert.ok(out.includes(`<string>${env.home}</string>`));
  assert.ok(!out.includes("COMPONENTS<"), "default components root left out");
  const b = execFileSync(process.execPath, [join(DIST, "launchd.js"), "--label", "com.toolshelf.mcp.b", "--template", TEMPLATE,
    "--node", base.node, "--server", base.server, "--components", join(env.home, "Components"), "--manifest", env.manifestPath], {
    encoding: "utf-8",
    env: { HOME: env.home, PATH: "/usr/bin:/bin" },
  });
  assert.match(b, /<string>com\.toolshelf\.mcp\.b<\/string>/);
  assert.throws(() => execFileSync(process.execPath, [join(DIST, "launchd.js"), "--label", "com.example.x", "--template", TEMPLATE,
    "--node", base.node, "--server", base.server, "--components", "/c", "--manifest", "/m"], { stdio: "pipe", env: { HOME: env.home } }));
});

test("CLI: a missing argument fails", () => {
  assert.throws(() => execFileSync(process.execPath, [join(DIST, "launchd.js"), "--template", TEMPLATE], { stdio: "pipe" }));
});

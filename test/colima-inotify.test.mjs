// colima_status tells agents whether file-change events reach containers:
// it reads mountInotify from Colima's default profile (XDG or ~/.colima).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DIST, setupHome } from "./helpers.mjs";

const env = setupHome();
after(env.cleanup);
// The user's shell exports COLIMA_HOME (~/.config/colima), which colimaHome()
// prefers: without this the tests read the real config.
delete process.env.COLIMA_HOME;
const { colimaMountInotify } = await import(`${DIST}/paths.js`);
const xdgDir = join(process.env.XDG_CONFIG_HOME, "colima", "default");
const dotDir = join(process.env.HOME, ".colima", "default");

function writeConf(dir, body) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "colima.yaml"), body);
}

test("no Colima config: unknown", () => {
  assert.equal(colimaMountInotify(), undefined);
});

test("XDG config: reads true and false, ignores comments", () => {
  writeConf(xdgDir, "# Propagate inotify file events to the VM.\nmountInotify: true\n");
  assert.equal(colimaMountInotify(), true);
  writeConf(xdgDir, "cpu: 4\n# mountInotify: true\nmountInotify: false\nmounts: []\n");
  assert.equal(colimaMountInotify(), false);
  rmSync(join(process.env.XDG_CONFIG_HOME, "colima"), { recursive: true });
});

test("~/.colima config is used when there's no XDG one", () => {
  writeConf(dotDir, "mountInotify: false\n");
  assert.equal(colimaMountInotify(), false);
});

test("config without the key: unknown", () => {
  writeConf(dotDir, "cpu: 4\n");
  assert.equal(colimaMountInotify(), undefined);
});

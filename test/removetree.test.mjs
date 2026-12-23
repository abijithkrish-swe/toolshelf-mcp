// A run's temp folder is deleted even when the run made folders read-only
// (Go's module cache does; so do test fixtures). Plain rmSync gave up there.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIST, setupHome } from "./helpers.mjs";

const env = setupHome();
after(env.cleanup);
const { removeTree } = await import(`${DIST}/sandbox.js`);

test("removeTree deletes read-only folders, and leaves a symlink's target alone", () => {
  const root = mkdtempSync(join(tmpdir(), "run-"));
  const outside = mkdtempSync(join(tmpdir(), "outside-"));
  after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "keep"), "x");
  chmodSync(outside, 0o500);

  const mod = join(root, "cache", "golang.org", "x", "sys@v0.49.0", "plan9");
  mkdirSync(mod, { recursive: true });
  writeFileSync(join(mod, "str.go"), "package plan9\n");
  chmodSync(join(mod, "str.go"), 0o444);
  for (const d of [mod, join(mod, ".."), join(mod, "..", "..")]) chmodSync(d, 0o555);
  symlinkSync(outside, join(root, "link"));

  removeTree(root);
  assert.equal(existsSync(root), false, "the temp folder is still there");
  assert.equal(existsSync(join(outside, "keep")), true, "followed the symlink");
  chmodSync(outside, 0o700);
});

test("removeTree on a missing folder is a no-op", () => {
  removeTree(join(tmpdir(), "no-such-run-folder-xyz"));
});

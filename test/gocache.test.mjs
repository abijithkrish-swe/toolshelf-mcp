// The sandbox's Go build cache is cleared above a size limit, only while no
// run is going (gocache.ts).
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIST, setupHome } from "./helpers.mjs";

const env = setupHome();
after(env.cleanup);
const { checkGoCache, goRunStarted, goRunEnded, _resetGoCacheState } = await import(`${DIST}/gocache.js`);

const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "gocache-"));
after(() => rmSync(root, { recursive: true, force: true }));
const cache = join(root, "go-build");

function fill(kb) {
  mkdirSync(join(cache, "ab"), { recursive: true });
  writeFileSync(join(cache, "ab", "entry-d"), Buffer.alloc(kb * 1024, 1));
}

beforeEach(() => {
  _resetGoCacheState();
  rmSync(cache, { recursive: true, force: true });
});

test("under the limit: kept", async () => {
  fill(64);
  const r = await checkGoCache(cache, 10 * 1024);
  assert.equal(r.trimmed, false);
  assert.ok(r.kb >= 64);
  assert.ok(existsSync(join(cache, "ab", "entry-d")));
});

test("over the limit: cleared, read-only folders too, no trash left", async () => {
  fill(256);
  chmodSync(join(cache, "ab"), 0o555);
  const r = await checkGoCache(cache, 100);
  assert.equal(r.trimmed, true);
  assert.equal(existsSync(cache), false);
  assert.deepEqual(readdirSync(root), []);
});

test("a run going: not cleared", async () => {
  fill(256);
  goRunStarted();
  const r = await checkGoCache(cache, 100);
  assert.equal(r.trimmed, false);
  assert.ok(existsSync(cache));
});

test("trash a crash left behind is deleted", async () => {
  mkdirSync(join(root, "go-build.trimmed-123", "x"), { recursive: true });
  await checkGoCache(cache, 100);
  assert.deepEqual(readdirSync(root), []);
});

test("goRunEnded checks once per interval, only when the last run ends", async () => {
  process.env.TOOLSHELF_GOCACHE_MAX_GB = String(100 / 1024 / 1024); // 100 KB
  try {
    fill(256);
    goRunStarted();
    goRunStarted();
    goRunEnded(cache); // one still going
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(existsSync(cache));
    goRunEnded(cache); // last one: checks
    for (let i = 0; i < 50 && existsSync(cache); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(existsSync(cache), false);
    fill(256);
    goRunStarted();
    goRunEnded(cache); // within the hour: no new check
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(existsSync(cache));
  } finally {
    delete process.env.TOOLSHELF_GOCACHE_MAX_GB;
  }
});

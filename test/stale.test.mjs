// "Reconnect me": a process notices its own install was replaced.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIST } from "./helpers.mjs";

const { staleChecker, staleNotice, staleText } =await import(`${DIST}/stale.js`);
const dir = mkdtempSync(join(tmpdir(), "toolshelf-stale-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("staleChecker: current until the file changes; a swapped-in copy counts", () => {
  const f = join(dir, "index.js");
  writeFileSync(f, "old\n");
  utimesSync(f, new Date(2026, 0, 1), new Date(2026, 0, 1));
  const stale = staleChecker(f);
  assert.equal(stale(), false, "just started: current");
  // install.sh swaps a new tree in: same path, new file
  const g = join(dir, "index.new.js");
  writeFileSync(g, "new\n");
  utimesSync(g, new Date(2026, 5, 1), new Date(2026, 5, 1));
  renameSync(g, f);
  assert.equal(stale(), true, "replaced on disk: stale");
});

test("staleChecker: a missing file (mid-swap) isn't treated as an update", () => {
  const f = join(dir, "gone.js");
  writeFileSync(f, "x\n");
  const stale = staleChecker(f);
  rmSync(f);
  assert.equal(stale(), false);
});

test("staleNotice: empty while this process is current", () => {
  assert.equal(staleNotice(), "");
});

test("staleText: stdio asks for a reconnect; the shared --http server restarts itself", () => {
  const t = new Date(2026, 11, 11);
  assert.match(staleText(false, t), /reconnect toolshelf: \/mcp in Claude Code/);
  assert.match(staleText(true, t), /restarts on the new version .* nothing to do/);
  assert.doesNotMatch(staleText(true, t), /reconnect/);
});

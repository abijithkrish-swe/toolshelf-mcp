import { execFile } from "node:child_process";
import { existsSync, readdirSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// ---------------------------------------------------------------------------
// A size limit for the sandbox's Go build cache (CACHE_ROOT/go-build).
//
// Go trims its build cache only by age (entries unused for 5 days), never by
// size: race builds across many worktrees filled it to 34 GB in a week (Dec
// 2026). After a run, when no other sandbox run is going and the last check is
// over an hour old, measure it; over the limit, move it aside (a cheap rename)
// and delete it in the background. Go recreates an empty cache on the next
// build. Only with no run going, so no build loses cache files it is using.
//
// TOOLSHELF_GOCACHE_MAX_GB (default 10; 0 = no limit),
// TOOLSHELF_GOCACHE_CHECK_MIN (default 60).
// ---------------------------------------------------------------------------

let running = 0;
let lastCheck = 0;

const maxKb = () => Number(process.env.TOOLSHELF_GOCACHE_MAX_GB ?? 10) * 1024 * 1024;
const intervalMs = () => Number(process.env.TOOLSHELF_GOCACHE_CHECK_MIN ?? 60) * 60_000;

export function goRunStarted(): void {
  running++;
}

/** Call when a sandbox run ends; may start a check (in the background). */
export function goRunEnded(dir: string): void {
  running = Math.max(0, running - 1);
  if (running > 0 || maxKb() <= 0 || Date.now() - lastCheck < intervalMs()) return;
  lastCheck = Date.now();
  void checkGoCache(dir, maxKb()).catch(() => {});
}

function duKb(dir: string): Promise<number> {
  return new Promise((resolve) => {
    execFile("/usr/bin/du", ["-sk", dir], { timeout: 120_000 }, (_err, out) => {
      resolve(Number(String(out).trim().split(/\s+/)[0]) || 0);
    });
  });
}

function removeInBackground(dir: string): Promise<void> {
  // chmod first: a folder Go (or a test) made read-only would stop rm.
  return new Promise((resolve) => {
    execFile("/bin/sh", ["-c", 'chmod -R u+w "$1" 2>/dev/null; rm -rf "$1"', "sh", dir], () => resolve());
  });
}

export type GoCacheCheck = { kb: number; trimmed: boolean };

/**
 * Measure `dir`; over `limitKb` (and no run going), move it aside and delete
 * it. Also deletes trash a crash left behind. Resolves when deletion is done.
 */
export async function checkGoCache(dir: string, limitKb: number): Promise<GoCacheCheck> {
  const parent = dirname(dir);
  const trashPrefix = `${basename(dir)}.trimmed-`;
  const removals: Promise<void>[] = [];
  if (existsSync(parent)) {
    for (const name of readdirSync(parent)) {
      if (name.startsWith(trashPrefix)) removals.push(removeInBackground(join(parent, name)));
    }
  }
  if (!existsSync(dir)) {
    await Promise.all(removals);
    return { kb: 0, trimmed: false };
  }
  const kb = await duKb(dir);
  // Re-check after the (slow) measurement: a run may have started meanwhile.
  const trimmed = kb > limitKb && running === 0;
  if (trimmed) {
    const trash = join(parent, `${trashPrefix}${Date.now()}`);
    renameSync(dir, trash);
    console.error(`toolshelf: Go build cache was ${Math.round(kb / 1024 / 1024)} GB (limit ${Math.round(limitKb / 1024 / 1024)} GB): cleared`);
    removals.push(removeInBackground(trash));
  }
  await Promise.all(removals);
  return { kb, trimmed };
}

/** For tests. */
export function _resetGoCacheState(): void {
  running = 0;
  lastCheck = 0;
}

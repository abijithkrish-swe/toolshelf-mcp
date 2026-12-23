// Leftover processes: recognised as recorded descendants (pid + start time) or
// by the run's temp folder, and stopped. The process tests use real detached
// processes and need /bin/ps, which is setuid root: the sandbox refuses to run
// it, so they're skipped inside toolshelf's own sandbox (the server itself runs
// outside it). Run npm test from a terminal.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIST, IN_SANDBOX } from "./helpers.mjs";

const L = await import(`${DIST}/leftovers.js`);
const skip = IN_SANDBOX ? "/bin/ps (setuid) can't run inside toolshelf's sandbox; run npm test from a terminal" : false;

const tmp = mkdtempSync(join(tmpdir(), "run-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const T1 = "Wed Dec 23 11:01:45 2026";
const T2 = "Wed Dec 23 11:09:02 2026";

test("parsePs: pid, ppid, lstart, command (paths with spaces kept whole)", () => {
  const rows = L.parsePs(
    [`  101     1 ${T1}     /bin/sleep 300`, `12345 101 Wed Dec  3 09:05:07 2026 /Users/x/Media Vault/bin/d --a`, `junk`].join("\n"),
  );
  assert.deepEqual(rows, [
    { pid: 101, ppid: 1, start: T1, command: "/bin/sleep 300" },
    { pid: 12345, ppid: 101, start: "Wed Dec  3 09:05:07 2026", command: "/Users/x/Media Vault/bin/d --a" },
  ]);
});

test("descendants: the whole tree under the roots, however deep", () => {
  const row = (pid, ppid) => ({ pid, ppid, start: T1, command: "x" });
  const rows = [row(5, 1), row(10, 5), row(11, 10), row(12, 11), row(20, 1), row(21, 20)];
  assert.deepEqual(L.descendants(rows, new Set([5])).map((r) => r.pid).sort(), [10, 11, 12]);
  assert.deepEqual(L.descendants(rows, new Set([99])), []);
});

test("pickLeftovers: recorded pid with the same start time, or the temp folder", () => {
  const rows = [
    { pid: 101, ppid: 1, start: T1, command: "/bin/sleep 300" }, // recorded
    { pid: 102, ppid: 1, start: T2, command: "/bin/sleep 300" }, // pid reused later: not ours
    { pid: 103, ppid: 1, start: T1, command: `${tmp}/acn-dev daemon --home ${tmp}/w1` }, // from tmp
    { pid: 104, ppid: 1, start: T1, command: `/usr/bin/foo --dir ${tmp}x/other` }, // sibling folder
    { pid: 105, ppid: 1, start: T1, command: `node ${tmp}/x.js` }, // excluded below
    { pid: 106, ppid: 1, start: T1, command: "/bin/zsh -l" },
  ];
  const known = new Map([[101, T1], [102, T1]]);
  assert.deepEqual(L.pickLeftovers(rows, known, tmp, [105]).map((r) => r.pid), [101, 103]);
});

test("summarizeLeftovers: by count, most first", () => {
  assert.equal(L.summarizeLeftovers(["sleep", "acn-dev", "acn-dev", "admin-ui", "acn-dev"]), "acn-dev ×3, admin-ui, sleep");
  assert.equal(L.summarizeLeftovers([]), "");
});

// --- real processes -----------------------------------------------------------

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const killLater = (...pids) => after(() => { for (const p of pids) try { process.kill(p, "SIGKILL"); } catch {} });
const pidOf = async (pattern) => {
  const { execFileSync } = await import("node:child_process");
  return Number(execFileSync("/usr/bin/pgrep", ["-f", pattern], { encoding: "utf-8" }).trim().split("\n")[0]);
};

/** A command that starts a detached grandchild, then exits: the test-daemon pattern. */
function runCommand(script) {
  const c = spawn("/bin/zsh", ["-fc", script], { stdio: "ignore" });
  return { pid: c.pid, done: new Promise((r) => c.on("close", r)) };
}

test("a detached descendant seen while the command ran is stopped after it ends", { skip }, async () => {
  const tracker = new L.RunTracker(100);
  const cmd = runCommand("/bin/sleep 3071 &! ; /bin/sleep 0.6");
  tracker.start(cmd.pid);
  await cmd.done; // the sleep now belongs to launchd (ppid 1)
  const daemon = await pidOf("sleep 3071");
  killLater(daemon);
  // Someone else's process: must survive
  const other = spawn("/bin/sleep", ["3072"], { detached: true, stdio: "ignore" });
  other.unref();
  killLater(other.pid);

  const stopped = await L.stopLeftovers(tracker, tmp, 1000);
  assert.deepEqual(stopped, ["sleep"]);
  await wait(200);
  assert.equal(alive(daemon), false, "the detached sleep is still running");
  assert.equal(alive(other.pid), true, "an unrelated process was stopped");
});

test("a process running from the temp folder is stopped even if never seen, with its children", { skip }, async () => {
  // A script, not a copy of /bin/sleep: macOS SIGKILLs a copied Apple binary
  // at launch (exit 137), so it would never be running to find.
  const script = join(tmp, "acn-dev");
  writeFileSync(script, "while :; do /bin/sleep 3073; done\n");
  const d = spawn("/bin/zsh", ["-f", script], { detached: true, stdio: "ignore" });
  d.unref();
  killLater(d.pid);
  await wait(300);
  const child = await pidOf("sleep 3073");
  killLater(child);
  const stopped = await L.stopLeftovers(new L.RunTracker(), tmp, 1000);
  assert.deepEqual(stopped.sort(), ["sleep", "zsh"]);
  await wait(200);
  assert.equal(alive(d.pid), false, "the script is still running");
  assert.equal(alive(child), false, "its child is still running");
});

test("a loop that restarts its child can't leave a replacement behind (5 tries)", { skip }, async () => {
  // With TERM sent straight away, the child could die first and the loop start
  // a new one before its own TERM arrived; the new one then belonged to launchd.
  const { execFileSync } = await import("node:child_process");
  const script = join(tmp, "respawner");
  writeFileSync(script, "while :; do /bin/sleep 3074; done\n");
  for (let i = 0; i < 5; i++) {
    const d = spawn("/bin/zsh", ["-f", script], { detached: true, stdio: "ignore" });
    d.unref();
    killLater(d.pid);
    await wait(300);
    await L.stopLeftovers(new L.RunTracker(), tmp, 1000);
    await wait(300);
    let left = "";
    try {
      left = execFileSync("/usr/bin/pgrep", ["-fl", "sleep 3074|respawner"], { encoding: "utf-8" });
    } catch {
      /* pgrep exits 1 when nothing matches */
    }
    assert.equal(left, "", `try ${i + 1}: survivors:\n${left}`);
  }
});

test("SIGKILL after the grace time when SIGTERM is ignored", { skip }, async () => {
  const tracker = new L.RunTracker(100);
  const cmd = runCommand(`/bin/zsh -fc 'trap "" TERM; while :; do /bin/sleep 1; done' &! ; /bin/sleep 0.6`);
  tracker.start(cmd.pid);
  await cmd.done;
  const started = Date.now();
  const stopped = await L.stopLeftovers(tracker, tmp, 500);
  assert.ok(stopped.includes("zsh"), JSON.stringify(stopped));
  assert.ok(Date.now() - started < 5000);
  await wait(200);
  assert.deepEqual(await L.stopLeftovers(tracker, tmp, 500), [], "something survived");
});

test("nothing to stop: empty, and never throws", async () => {
  assert.deepEqual(await L.stopLeftovers(new L.RunTracker(), join(tmp, "missing")), []);
});

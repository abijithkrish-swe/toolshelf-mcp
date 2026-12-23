// Processes a sandboxed run left running after its command ended.
//
// A run starts its command in its own process group, but a test harness can
// start daemons that detach into their own session (setsid) and keep running
// after the test exits. Nothing stopped them: in Dec 2026 about 330 test
// daemons from agents' `go test` runs had piled up over a week (~2.7 GB).
//
// How a run's processes are recognised (macOS hides other processes'
// environments, even from the same user, so an env marker can't be read back):
//   1. Descendants: while the run goes, a tracker records every descendant of
//      the command (pid + start time, so a reused pid never matches). A daemon
//      that later detaches to launchd stays on the list.
//   2. The run's private temp folder: any process whose command line runs from
//      or names it (test binaries are built there). Catches a daemon that
//      double-forked between two polls.
// Both are unique to one run, so concurrent runs never stop each other's
// processes.

import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export interface PsRow {
  pid: number;
  ppid: number;
  /** `lstart`, e.g. "Wed Dec 23 11:01:45 2026": with pid, identifies a process */
  start: string;
  command: string;
}

const ROW = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4})\s+(.*)$/;

export function parsePs(out: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of out.split("\n")) {
    const m = ROW.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), start: m[3], command: m[4] });
  }
  return rows;
}

/** Every process in `rows` that descends from one of `roots`. */
export function descendants(rows: PsRow[], roots: Set<number>): PsRow[] {
  const inTree = new Set(roots);
  const out: PsRow[] = [];
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of rows) {
      if (!inTree.has(r.pid) && inTree.has(r.ppid)) {
        inTree.add(r.pid);
        out.push(r);
        grew = true;
      }
    }
  }
  return out;
}

/** The run's processes still in `rows`: recorded descendants, or ones naming the temp folder. */
export function pickLeftovers(rows: PsRow[], known: Map<number, string>, tmp: string, exclude: number[] = []): PsRow[] {
  const dirs = new Set([tmp]);
  try {
    dirs.add(realpathSync(tmp));
  } catch {
    /* already deleted */
  }
  return rows.filter(
    (r) =>
      !exclude.includes(r.pid) &&
      (known.get(r.pid) === r.start || [...dirs].some((d) => r.command.includes(d + "/") || r.command.endsWith(d))),
  );
}

async function snapshot(): Promise<PsRow[]> {
  // lstart follows the locale ("Mi. 23 Dez." in German): pin C for the parser.
  const { stdout } = await execFileP("/bin/ps", ["-A", "-ww", "-o", "pid=,ppid=,lstart=,command="], {
    maxBuffer: 64 * 1024 * 1024,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
  return parsePs(stdout);
}

/** Records a command's descendants while it runs. */
export class RunTracker {
  readonly known = new Map<number, string>();
  private root = 0;
  private timer?: NodeJS.Timeout;
  private busy = false;

  // Once a second: `ps -A` costs ~20–40 ms, and e2e runs can last an hour.
  constructor(private readonly intervalMs = 1000) {}

  start(rootPid: number): void {
    this.root = rootPid;
    this.timer = setInterval(() => void this.poll(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Add descendants of the command and of every process already recorded. */
  absorb(rows: PsRow[]): void {
    const roots = new Set<number>(this.known.keys());
    if (this.root) roots.add(this.root);
    for (const r of descendants(rows, roots)) this.known.set(r.pid, r.start);
  }

  async poll(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.absorb(await snapshot());
    } catch {
      /* ps failed: try again next time */
    } finally {
      this.busy = false;
    }
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const signal = (pid: number, sig: NodeJS.Signals) => {
  try {
    process.kill(pid, sig);
  } catch {
    /* already gone */
  }
};

/**
 * Stop the run's leftover processes: freeze them all (SIGSTOP) so none can
 * start a replacement, then SIGTERM + SIGCONT, then SIGKILL after `graceMs`.
 * Looks again afterwards (up to 3 rounds) for anything one started on its way
 * out. Returns the program names stopped; never throws.
 */
export async function stopLeftovers(tracker: RunTracker, tmp: string, graceMs = 3000): Promise<string[]> {
  tracker.stop();
  const stopped: string[] = [];
  const signalled = new Set<number>();
  try {
    for (let round = 0; round < 3; round++) {
      // The run's processes in a snapshot, not yet signalled. Processes found by
      // the temp folder may have children of their own: record them too.
      const collect = (rows: PsRow[]) => {
        tracker.absorb(rows);
        for (const r of pickLeftovers(rows, tracker.known, tmp, [process.pid])) tracker.known.set(r.pid, r.start);
        tracker.absorb(rows);
        return pickLeftovers(rows, tracker.known, tmp, [process.pid]).filter((r) => !signalled.has(r.pid));
      };
      let pending = collect(await snapshot());
      if (pending.length === 0) break;

      // Freeze first (SIGSTOP), so nothing can start a replacement: with TERM
      // straight away, a loop whose child died first started a new child before
      // its own TERM arrived, and that child belonged to launchd, unlinked.
      // Then look again for anything started meanwhile, until nothing new.
      const found = new Map<number, PsRow>();
      for (let i = 0; i < 5 && pending.length; i++) {
        for (const r of pending) {
          found.set(r.pid, r);
          signal(r.pid, "SIGSTOP");
        }
        pending = collect(await snapshot()).filter((r) => !found.has(r.pid));
      }
      const all = [...found.values()];
      const names = await programNames(all.map((r) => r.pid));
      for (const r of all) {
        signalled.add(r.pid);
        stopped.push(names.get(r.pid) ?? basename(r.command.split(" ")[0]));
        signal(r.pid, "SIGTERM");
      }
      // Wake them: each handles its pending TERM before running anything else.
      for (const r of all) signal(r.pid, "SIGCONT");

      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline && all.some((r) => alive(r.pid))) await sleep(100);
      for (const r of all) if (alive(r.pid)) signal(r.pid, "SIGKILL");
    }
  } catch {
    /* ps failed: report what was stopped so far */
  }
  return stopped;
}

/** Program names by pid. `comm` is the executable's full path alone, so spaces are safe. */
async function programNames(pids: number[]): Promise<Map<number, string>> {
  const names = new Map<number, string>();
  try {
    const { stdout } = await execFileP("/bin/ps", ["-o", "pid=,comm=", "-p", pids.join(",")]);
    for (const line of stdout.split("\n")) {
      const m = /^\s*(\d+)\s+(.*\S)\s*$/.exec(line);
      if (m) names.set(Number(m[1]), basename(m[2]));
    }
  } catch {
    /* ps exits 1 when none of the pids exist any more */
  }
  return names;
}

/** "acn-dev ×12, sleep": names by count, most first. */
export function summarizeLeftovers(names: string[]): string {
  const counts = new Map<string, number>();
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([n, c]) => (c > 1 ? `${n} ×${c}` : n))
    .join(", ");
}

// Docker mode against a fake `docker` CLI on PATH: no Colima needed, so this
// runs anywhere. Covers the container being removed whenever a run ends, even
// when `docker kill` fails on a timeout (a real container kept running for
// hours that way: killing the `docker run` client never stops the container).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DIST, makeProject, put, setupHome } from "./helpers.mjs";

const env = setupHome();
after(env.cleanup);

// The fake CLI logs every call. `run` creates a "container" (a marker file)
// and sleeps unless told to exit; `kill` always fails, like a hung VM; `rm -f`
// prints the name only if the container still exists, like docker does.
const bin = join(env.home, "fakebin");
const calls = join(env.home, "docker-calls.log");
const state = join(env.home, "containers");
put(
  join(bin, "docker"),
  `#!/bin/sh
echo "$*" >> "${calls}"
mkdir -p "${state}"
case "$1" in
  info) echo 99.0 ;;
  run)
    name=""; prev=""
    for a in "$@"; do [ "$prev" = "--name" ] && name="$a"; prev="$a"; done
    touch "${state}/$name"
    for a in "$@"; do last="$a"; done
    case "$last" in
      quick) rm -f "${state}/$name"; echo done ;;   # exits; --rm removed it
      *) exec /bin/sleep 30 ;;
    esac ;;
  kill) echo "Error: cannot kill container" >&2; exit 1 ;;
  rm)
    name="$3"
    if [ -e "${state}/$name" ]; then rm -f "${state}/$name"; echo "$name"
    else echo "Error: No such container: $name" >&2; exit 1; fi ;;
esac
`,
  0o755,
);
process.env.PATH = `${bin}:${process.env.PATH}`;

const { loadManifest } = await import(`${DIST}/components.js`);
const { runDocker } = await import(`${DIST}/docker.js`);
const m = loadManifest();
const project = makeProject(env.home, "dockerapp");

const run = (command, extra = {}) =>
  runDocker(m, { tools: { other: "" }, command, cwd: project, timeoutSec: 20, tailChars: 4096, network: "none", ...extra });

const rmCalls = () => readFileSync(calls, "utf-8").split("\n").filter((l) => l.startsWith("rm -f toolshelf-"));

test("a timed-out run's container is removed even when docker kill fails", async () => {
  writeFileSync(calls, "");
  const r = await run("sleep-forever", { timeoutSec: 1 });
  assert.equal(r.timedOut, true);
  const rms = rmCalls();
  assert.equal(rms.length, 1, readFileSync(calls, "utf-8"));
  const name = rms[0].split(" ")[2];
  assert.match(readFileSync(calls, "utf-8"), new RegExp(`^kill ${name}$`, "m"), "tried docker kill first");
  let left = true;
  try {
    readFileSync(join(state, name));
  } catch {
    left = false;
  }
  assert.equal(left, false, "the container is still there");
});

test("a normal run still finishes cleanly (rm -f on an already-removed container is quiet)", async () => {
  writeFileSync(calls, "");
  const r = await run("quick");
  assert.equal(r.exitCode, 0, r.tail);
  assert.match(r.tail, /done/);
  assert.equal(rmCalls().length, 1);
});

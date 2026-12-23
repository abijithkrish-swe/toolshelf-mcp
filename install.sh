#!/bin/sh
# -----------------------------------------------------------------------------
# install.sh — build and install toolshelf-mcp from this source tree
#
# The source tree is never modified: files are copied to a staging dir next to
# the target, built there with the manifest's default Node, tested (test/),
# smoke-tested, and only then swapped into place. A failed build or test leaves
# the live install alone.
#
# Usage: ./install.sh [options]
#   --prefix DIR       install dir             (default: <components>/toolshelf-mcp)
#   --components DIR   components root         (default: $COMPONENTS or ~/Components)
#   --manifest FILE    approved-list manifest  (default: $COMPONENTS_MANIFEST or
#                                               ~/.config/components/components.conf)
#   --register         also (re)register in Claude Code (user scope) — default
#                      config and ~/.config/claude-personal if it exists; with
#                      --http, over HTTP to the shared server
#   --print-config     only print how to register in the other apps (Codex /
#                      ChatGPT, Claude app, Cursor), with this machine's paths;
#                      with --http, for the shared server (Claude Code too)
#   --skip-tests       don't run the test suite before installing (it runs in a
#                      fake $HOME and takes a few seconds; a failure aborts)
#   --http             also run toolshelf as one shared local server (launchd
#                      agent com.toolshelf.mcp, http://127.0.0.1:7341/mcp);
#                      installs the agent, or restarts it after running calls end
#   --http-restart     no build: rewrite the agent from this shell's environment
#                      (proxy, OTLP endpoint) and restart the installed server
#   --http-uninstall   no build: stop and remove the agent (the token is kept)
#   -h, --help         show this help
#
# Other apps are registered by hand from --print-config: you see each change.
# It is printed after the first install and whenever the node path changes
# (every registration points at that absolute path).
#
# Without --http, an agent that is already loaded is restarted too, so the
# shared server always runs the code just installed.
#
# Env fallbacks: TOOLSHELF_HOME (= --prefix), COMPONENTS, COMPONENTS_MANIFEST.
# The components root and manifest are passed to the server at registration,
# so non-default layouts keep working at runtime.
# -----------------------------------------------------------------------------
set -eu

die() { echo "install.sh: $*" >&2; exit 1; }
usage() { sed -n '/^# Usage:/,/^# Env fallbacks:/p' "$0" | sed '$d; s/^# \{0,1\}//'; }

# Absolute path; expands a leading ~ (not expanded in --opt=~/x by the shell).
abspath() {
  case "$1" in
    "~") p=$HOME ;;
    "~/"*) p=$HOME/${1#"~/"} ;;
    *) p=$1 ;;
  esac
  case "$p" in
    /*) ;;
    *) p=$PWD/$p ;;
  esac
  echo "${p%/}"
}

SRC=$(cd "$(dirname "$0")" && pwd)
TARGET=${TOOLSHELF_HOME:-}
COMPONENTS=${COMPONENTS:-$HOME/Components}
MANIFEST=${COMPONENTS_MANIFEST:-$HOME/.config/components/components.conf}
REGISTER=false
RUN_TESTS=true
PRINT_ONLY=false
HTTP=false
HTTP_ACTION=""   # restart | uninstall (no build)

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix)       [ $# -ge 2 ] || die "--prefix needs a directory"; TARGET=$2; shift ;;
    --prefix=*)     TARGET=${1#*=} ;;
    --components)   [ $# -ge 2 ] || die "--components needs a directory"; COMPONENTS=$2; shift ;;
    --components=*) COMPONENTS=${1#*=} ;;
    --manifest)     [ $# -ge 2 ] || die "--manifest needs a file"; MANIFEST=$2; shift ;;
    --manifest=*)   MANIFEST=${1#*=} ;;
    --register)     REGISTER=true ;;
    --skip-tests)   RUN_TESTS=false ;;
    --print-config) PRINT_ONLY=true ;;
    --http)         HTTP=true ;;
    --http-restart|--http-uninstall)
      [ -z "$HTTP_ACTION" ] || die "use one of --http-restart, --http-uninstall"
      HTTP_ACTION=${1#--http-} ;;
    -h|--help)      usage; exit 0 ;;
    *)              usage >&2; exit 2 ;;
  esac
  shift
done
if [ -n "$HTTP_ACTION" ]; then
  if $HTTP || $REGISTER || $PRINT_ONLY; then
    die "--http-$HTTP_ACTION doesn't build or register: use it alone (with --prefix/--components/--manifest)"
  fi
fi

# --- The shared --http server's launchd agent ---------------------------------
# Test hooks (never set them for a real install): TOOLSHELF_LAUNCH_AGENTS (the
# LaunchAgents dir), TOOLSHELF_LAUNCHCTL (a fake launchctl), TOOLSHELF_HTTP_WAIT_SEC.
LABEL=com.toolshelf.mcp
LAUNCH_AGENTS=${TOOLSHELF_LAUNCH_AGENTS:-$HOME/Library/LaunchAgents}
PLIST=$LAUNCH_AGENTS/$LABEL.plist
LAUNCHCTL=${TOOLSHELF_LAUNCHCTL:-launchctl}
HTTP_PORT=${TOOLSHELF_HTTP_PORT:-7341}
DRAIN=${TOOLSHELF_HTTP_DRAIN_SEC:-900}
SERVICE=gui/$(id -u)/$LABEL
TOKEN_FILE=${TOOLSHELF_TOKEN_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/toolshelf/token}

agent_loaded() { "$LAUNCHCTL" print "$SERVICE" >/dev/null 2>&1; }
# /health answers without the token: {"status":"ok","active":0,"pid":123}
health() { curl -s --noproxy '*' -m 2 "http://127.0.0.1:$HTTP_PORT/health" 2>/dev/null || true; }
health_field() { printf '%s' "$1" | sed -n "s/.*\"$2\":\"\{0,1\}\([a-z0-9]*\).*/\1/p"; }

# Wait until a server other than pid $1 answers /health.
wait_new_server() {
  old=$1
  limit=${TOOLSHELF_HTTP_WAIT_SEC:-$((DRAIN + 120))}
  waited=0
  while [ "$waited" -lt "$limit" ]; do
    h=$(health)
    pid=$(health_field "$h" pid)
    if [ -n "$pid" ] && [ "$pid" != "$old" ]; then
      echo "==> toolshelf server is up: http://127.0.0.1:$HTTP_PORT/mcp (pid $pid)"
      return 0
    fi
    # Every 30 s while the old server drains: how many calls, how long at most.
    if [ "$waited" -gt 0 ] && [ $((waited % 30)) -eq 0 ]; then
      n=$(health_field "$h" active)
      echo "    still waiting: ${n:-?} call(s) running on pid ${old:-?}, ${waited}s so far (at most $((limit - waited))s more)"
    fi
    sleep 1
    waited=$((waited + 1))
  done
  die "the server did not answer on http://127.0.0.1:$HTTP_PORT/health after ${limit}s; see $LOG and: $LAUNCHCTL print $SERVICE"
}

# Say what a stop waits for: the server drains running calls (builds) first.
announce_stop() {
  h=$(health)
  OLD_PID=$(health_field "$h" pid)
  active=$(health_field "$h" active)
  if [ -n "$active" ] && [ "$active" -gt 0 ]; then
    echo "    $active call(s) still running (pid $OLD_PID): the restart waits for them, up to ${DRAIN}s."
    echo "    Apps get 'restarting, retry' meanwhile."
  fi
}

http_uninstall() {
  if agent_loaded; then
    announce_stop
    echo "==> Stopping $SERVICE"
    "$LAUNCHCTL" bootout "$SERVICE" || die "launchctl bootout $SERVICE failed"
  fi
  if [ -f "$PLIST" ]; then
    rm -f "$PLIST"
    echo "==> Removed $PLIST"
  else
    echo "    no agent at $PLIST"
  fi
  echo "    The token stays in $TOKEN_FILE (delete it to make a new one on the next start)."
  echo "    Back to stdio: ./install.sh --register, and restore the 'command' entries in Codex and Cursor (--print-config)."
}

# Write the agent from the installed copy and (re)start it.
http_setup() {
  [ -f "$TARGET/dist/launchd.js" ] || die "$TARGET has no dist/launchd.js: install first (./install.sh --http)"
  state=${XDG_STATE_HOME:-$HOME/.local/state}
  LOG=$state/toolshelf/http.log
  mkdir -p "$LAUNCH_AGENTS" "$state/toolshelf"
  node "$TARGET/dist/launchd.js" \
    --template "$TARGET/launchd/$LABEL.plist.in" --node "$NODE_BIN/node" \
    --server "$TARGET/dist/index.js" --components "$COMPONENTS" --manifest "$MANIFEST" > "$PLIST.new" \
    || { rm -f "$PLIST.new"; die "could not write the launchd agent"; }
  changed=true
  if cmp -s "$PLIST.new" "$PLIST"; then changed=false; fi
  mv "$PLIST.new" "$PLIST"
  chmod 644 "$PLIST"
  OLD_PID=""
  if agent_loaded; then
    announce_stop
    if $changed; then
      # launchd keeps the job's old definition until it is booted out.
      echo "==> The agent changed: reloading $SERVICE"
      "$LAUNCHCTL" bootout "$SERVICE" || die "launchctl bootout $SERVICE failed"
      n=0
      while agent_loaded; do
        [ "$n" -lt "$((DRAIN + 120))" ] || die "$SERVICE did not stop"
        sleep 1
        n=$((n + 1))
      done
      "$LAUNCHCTL" bootstrap "gui/$(id -u)" "$PLIST" || die "launchctl bootstrap failed"
    else
      # SIGTERM: the server drains, exits 0, and KeepAlive starts the new code.
      # (Not `kickstart -k`: its man page doesn't say it waits for ExitTimeOut.)
      echo "==> Restarting $SERVICE"
      # Not running (crashed, throttled): start it.
      "$LAUNCHCTL" kill TERM "$SERVICE" 2>/dev/null || "$LAUNCHCTL" kickstart "$SERVICE" \
        || die "launchctl could not restart $SERVICE"
    fi
  else
    echo "==> Starting $SERVICE ($PLIST)"
    "$LAUNCHCTL" bootstrap "gui/$(id -u)" "$PLIST" || die "launchctl bootstrap failed"
  fi
  wait_new_server "$OLD_PID"
  echo "    log: $LOG"
}

if [ "$HTTP_ACTION" = uninstall ]; then
  http_uninstall
  exit 0
fi

COMPONENTS=$(abspath "$COMPONENTS")
MANIFEST=$(abspath "$MANIFEST")
TARGET=$(abspath "${TARGET:-$COMPONENTS/toolshelf-mcp}")

# --- Safety: never clobber something that isn't a previous install ----------
case "$TARGET" in
  /|"$HOME"|"$COMPONENTS") die "refusing to install into $TARGET" ;;
  "$SRC"|"$SRC"/*) die "install dir must be outside the source tree ($SRC)" ;;
esac
if [ -d "$TARGET" ] && [ -n "$(ls -A "$TARGET")" ] && [ ! -f "$TARGET/INSTALLED" ]; then
  die "$TARGET exists and is not a toolshelf-mcp install (no INSTALLED file); choose another --prefix"
fi

# --- Node: the manifest's default node version (approved list, not PATH) ----
[ -d "$COMPONENTS" ] || die "components root not found: $COMPONENTS"
[ -f "$MANIFEST" ] || die "manifest not found: $MANIFEST (deploy dotfiles first)"
NODE_DIR=$(awk '$1 == "@tool" && $2 == "node" { for (i = 3; i <= NF; i++) if ($i ~ /^dir=/) print substr($i, 5) }' "$MANIFEST")
[ -n "$NODE_DIR" ] || die "no '@tool node dir=...' in $MANIFEST"
NODE_VER=$(awk '$1 == "node" { for (i = 3; i <= NF; i++) if ($i == "default") print $2 }' "$MANIFEST")
[ -n "$NODE_VER" ] || die "no default node version in $MANIFEST"
NODE_BIN=$COMPONENTS/$NODE_DIR/$NODE_VER/bin
[ -x "$NODE_BIN/node" ] || die "node $NODE_VER not installed at $NODE_BIN"
PATH=$NODE_BIN:$PATH
export PATH

# --- Other MCP clients: printed instructions, applied by hand -----------------
# Single-quote a value for a pasteable shell command.
sq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
# --- Layout shared by both --print-config forms: numbered steps, and every
# line to copy indented by 4 spaces, nothing else indented that far.
RULE=────────────────────────────────────────────────────────────────────────────
step() { printf '\n%s\n%s\n%s\n' "$RULE" "$1" "$RULE"; }
# The "toolshelf": {…} entry for an app's "mcpServers", indented to copy.
# JSON built by node, so paths are escaped correctly.
ENTRY_JS='const show = (t) => console.log(JSON.stringify({ toolshelf: t }, null, 2)
  .split("\n").slice(1, -1).map((l) => "  " + l).join("\n"));'
stdio_entry() {
  node -e "$ENTRY_JS"'const [n, s, c, m] = process.argv.slice(1);
    show({ command: n, args: [s], env: { COMPONENTS: c, COMPONENTS_MANIFEST: m } });' \
    "$NODE_BIN/node" "$TARGET/dist/index.js" "$COMPONENTS" "$MANIFEST"
}
bridge_entry() {  # CLIENT-LABEL [CONFIG-LABEL]
  node -e "$ENTRY_JS"'const [n, s, c, g] = process.argv.slice(1);
    show({ command: n, args: [s, "--bridge", "--client", c, ...(g ? ["--config", g] : [])] });' \
    "$NODE_BIN/node" "$TARGET/dist/index.js" "$1" "${2:-}"
}
find_codex() {
  codex=$(command -v codex 2>/dev/null || true)
  [ -n "$codex" ] || [ ! -x /Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex ] \
    || codex=/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex
  cx=$(sq "${codex:-codex}")
}
# Every Claude desktop app on this Mac: "Claude" always, plus each other
# Application Support/Claude* folder with a config (e.g. Claude-Personal,
# which gets --config personal). Prints "dir<TAB>config-label" lines.
claude_apps() {
  as="$HOME/Library/Application Support"
  printf '%s\t\n' "$as/Claude"
  for d in "$as"/Claude?*; do
    [ -f "$d/claude_desktop_config.json" ] || continue
    label=$(printf '%s' "${d##*/}" | sed 's/^Claude[-_ ]*//' | tr 'A-Z' 'a-z')
    case $label in *[!a-z0-9._-]*|"") label= ;; esac
    printf '%s\t%s\n' "$d" "$label"
  done
}
json_check() {  # FILE: the line that checks a JSON file after editing it
  printf '    %s -e %s %s && echo valid\n' "$(sq "$NODE_BIN/node")" \
    "'JSON.parse(require(\"fs\").readFileSync(process.argv[1]))'" "$(sq "$1")"
}
claude_app_steps() {  # FIRST-STEP-NUMBER ENTRY-FUNCTION CLIENT-LABEL: prints one step per app
  n=$1
  claude_apps | while IFS="$(printf '\t')" read -r dir label; do
    name=${dir##*/}
    title="Claude app (Chat / Cowork)"
    [ "$name" = Claude ] || title="Claude app: $name"
    step "STEP $n  $title"
    if [ -z "$3" ]; then entry=$($2); else entry=$($2 "$3" "$label"); fi
    cat <<EOF
a) Quit the app. Open this file in an editor:
    $dir/claude_desktop_config.json
b) Inside "mcpServers": { … }, replace the "toolshelf" entry, or add it if
   there is none. Keep a comma between entries ("playwright": {…}, "toolshelf": {…}).
$entry
c) Check that the file is still valid JSON:
$(json_check "$dir/claude_desktop_config.json")
d) Open the app. In a new chat, ask it to call toolshelf's list_components.
EOF
    n=$((n + 1))
  done
}

print_config() {
  find_codex
  server=$TARGET/dist/index.js
  cat <<EOF

toolshelf: register it in your other apps (one toolshelf per app session)
=========================================================================
Do the steps for the apps you use. Lines indented by 4 spaces are what you
copy. Claude Code is done by ./install.sh --register.
EOF
  step "STEP 1  Codex: the CLI and Codex in the ChatGPT app"
  cat <<EOF
a) Run (the first line may say there's nothing to remove; that's fine):
    $cx mcp remove toolshelf
    $cx mcp add toolshelf --env $(sq "COMPONENTS=$COMPONENTS") --env $(sq "COMPONENTS_MANIFEST=$MANIFEST") -- $(sq "$NODE_BIN/node") $(sq "$server")
b) Open ~/.codex/config.toml. At the end of the [mcp_servers.toolshelf] section
   that a) wrote, add:
    default_tools_approval_mode = "approve"
   and right after that section, add this one:
    [mcp_servers.toolshelf.tools.run]
    approval_mode = "prompt"
   Read-only tools then run without asking and run asks each time. Without
   them Codex in the ChatGPT app refuses every toolshelf call. a) drops them:
   add them again whenever you repeat a).
c) Check:
    $cx mcp get toolshelf
d) Quit and reopen the ChatGPT app; start Codex CLI sessions again.
EOF
  claude_app_steps 2 stdio_entry ""
  step "LAST STEP  Cursor (Grok Build)"
  cat <<EOF
a) Open ~/.cursor/mcp.json. Inside "mcpServers": { … }, replace the "toolshelf"
   entry, or add it. If the file doesn't exist, create it as
   { "mcpServers": { <the entry> } }.
$(stdio_entry)
b) Check:
$(json_check "$HOME/.cursor/mcp.json")
c) Restart the app.

Old entries: remove any server that points at the retired MyComponentsMCP
(Codex: $cx mcp list, then $cx mcp remove <name>; the apps: delete it from the JSON).
EOF
}

# The shared --http server. Claude Code talks HTTP and gets the token from
# bin/toolshelf-headers (headersHelper), so ~/.claude.json never holds it.
# The other apps start `index.js --bridge` (stdio), which reads the token file
# itself: no token in their configs, and no env var the ChatGPT app can't see.
PERSONAL=${XDG_CONFIG_HOME:-$HOME/.config}/claude-personal
claude_http_json() {  # CONFIG-LABEL
  node -e 'const [u, h] = process.argv.slice(1);
    console.log(JSON.stringify({ type: "http", url: u, headersHelper: h }));' \
    "http://127.0.0.1:$HTTP_PORT/mcp" "$(sq "$TARGET/bin/toolshelf-headers") claude-code $1"
}
print_config_http() {
  find_codex
  server=$TARGET/dist/index.js
  cat <<EOF

toolshelf: point each app at the shared server
==============================================
  Server  http://127.0.0.1:$HTTP_PORT/mcp   (set up by ./install.sh --http)
  Token   $TOKEN_FILE
          The apps read it themselves: never paste it into any config.

How the apps connect: Claude Code talks to the server directly. Every other
app starts a small "bridge" (toolshelf --bridge) that passes its requests on
to the server; the work itself happens in the one server.

Do the steps for the apps you use, in any order. Lines indented by 4 spaces
are what you copy or run.
EOF
  step "STEP 1  Claude Code: every config (the default, and myclaude's)"
  cat <<EOF
a) Run, in this folder:
    ./install.sh --http --register
   Or the same by hand. Default config:
    claude mcp remove toolshelf -s user
    claude mcp add-json toolshelf $(sq "$(claude_http_json claude)") --scope user
   myclaude ($PERSONAL):
    CLAUDE_CONFIG_DIR=$(sq "$PERSONAL") claude mcp remove toolshelf -s user
    CLAUDE_CONFIG_DIR=$(sq "$PERSONAL") claude mcp add-json toolshelf $(sq "$(claude_http_json myclaude)") --scope user
b) Check (expect "Type: http" and "Status: ✔ Connected"):
    claude mcp get toolshelf
    CLAUDE_CONFIG_DIR=$(sq "$PERSONAL") claude mcp get toolshelf
c) Start a new session and type /mcp: toolshelf is listed. Sessions already
   open keep their own copy of toolshelf until you restart them.
EOF
  step "STEP 2  Codex: the CLI and Codex in the ChatGPT app (one file for both)"
  cat <<EOF
a) Run (the first line may say there's nothing to remove; that's fine):
    $cx mcp remove toolshelf
    $cx mcp add toolshelf -- $(sq "$NODE_BIN/node") $(sq "$server") --bridge --client codex
b) Open ~/.codex/config.toml. At the end of the [mcp_servers.toolshelf] section
   that a) wrote (after its command = and args = lines), add:
    default_tools_approval_mode = "approve"
    tool_timeout_sec = 3600
   and right after that section, add this one:
    [mcp_servers.toolshelf.tools.run]
    approval_mode = "prompt"
   Read-only tools then run without asking, run asks each time (as in Claude
   Code), and builds get an hour. a) drops these lines: add them again
   whenever you repeat a).
c) Check: the args end with "--bridge --client codex", and there's no token
   (none is needed: the bridge reads the token file).
    $cx mcp get toolshelf
d) Quit and reopen the ChatGPT app; start Codex CLI sessions again.
EOF
  claude_app_steps 3 bridge_entry claude-app
  step "LAST STEP  Cursor (Grok Build)"
  cat <<EOF
a) Quit the app. Open ~/.cursor/mcp.json. Inside "mcpServers": { … }, replace
   the "toolshelf" entry, or add it. If the file doesn't exist, create it as
   { "mcpServers": { <the entry> } }.
$(bridge_entry cursor)
b) Check:
$(json_check "$HOME/.cursor/mcp.json")
c) Open the app. If it asks whether to allow toolshelf, allow it.
EOF
  step "IF SOMETHING DOESN'T WORK"
  cat <<EOF
Is the server answering? (expect {"status":"ok",…})
    curl -s --noproxy '*' http://127.0.0.1:$HTTP_PORT/health
Its log:
    tail -50 ~/.local/state/toolshelf/http.log
Restart it (running calls finish first):
    ./install.sh --http-restart
Undo everything (back to one toolshelf per app session):
    ./install.sh --http-uninstall
    ./install.sh --register
    ./install.sh --print-config
Other ways to connect (the token in an app's config; not recommended):
README.md, "Other ways to connect".
EOF
}
if $PRINT_ONLY; then
  if $HTTP; then print_config_http; else print_config; fi
  exit 0
fi
if [ "$HTTP_ACTION" = restart ]; then
  [ -f "$TARGET/INSTALLED" ] || die "no toolshelf install at $TARGET"
  http_setup
  exit 0
fi
# Registrations point at the node path; when it changes, they all need redoing.
OLD_NODE=$(sed -n 's/^node=//p' "$TARGET/INSTALLED" 2>/dev/null || true)

echo "==> Installing to $TARGET"
echo "    components: $COMPONENTS"
echo "    manifest:   $MANIFEST"
echo "    node:       $NODE_VER"

# --- Stage ------------------------------------------------------------------
mkdir -p "$(dirname "$TARGET")"
STAGE=$(mktemp -d "$(dirname "$TARGET")/.toolshelf-mcp.stage.XXXXXX")
trap 'rm -rf "$STAGE"' EXIT

echo "==> Copying source to staging"
for f in package.json package-lock.json tsconfig.json README.md install.sh src config launchd bin test; do
  cp -R "$SRC/$f" "$STAGE/"
done

echo "==> Building"
(
  cd "$STAGE"
  npm ci --prefer-offline --no-audit --no-fund --loglevel=error
  npm run --silent build
)

if $RUN_TESTS; then
  echo "==> Tests (fake \$HOME; your manifest, logs and caches are not touched)"
  (cd "$STAGE" && node --test --test-reporter=dot test/*.test.mjs) \
    || die "tests failed; nothing was installed (details: cd $SRC && npm test)"
fi
(
  cd "$STAGE"
  rm -rf test
  npm prune --omit=dev --no-audit --no-fund --loglevel=error
)

echo "==> Smoke test"
INIT='{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"install.sh","version":"0"}}}'
{ echo "$INIT"; sleep 1; } | node "$STAGE/dist/index.js" | grep -q '"name":"toolshelf"' \
  || die "smoke test failed: server did not answer initialize"

# --- Record what was installed ---------------------------------------------
REV=$(git -C "$SRC" describe --always --dirty 2>/dev/null || echo "not-a-git-repo")
{
  echo "source=$SRC"
  echo "revision=$REV"
  echo "node=$NODE_BIN/node"
  echo "components=$COMPONENTS"
  echo "manifest=$MANIFEST"
  echo "installed=$(date '+%Y-%m-%d %H:%M:%S')"
} > "$STAGE/INSTALLED"

# --- Swap into place --------------------------------------------------------
if [ -d "$TARGET" ]; then
  rm -rf "$TARGET.old"
  mv "$TARGET" "$TARGET.old"
fi
mv "$STAGE" "$TARGET"
trap - EXIT
rm -rf "$TARGET.old"
echo "==> Installed $REV to $TARGET"

# --- The shared server: install it (--http), or restart it when it's loaded ---
if $HTTP; then
  http_setup
elif agent_loaded; then
  echo "==> The shared server ($SERVICE) is loaded: restarting it on the new code"
  http_setup
fi

# --- Register ---------------------------------------------------------------
if $REGISTER; then
  command -v claude >/dev/null 2>&1 || die "claude CLI not found; register manually (see README)"
  # Every Claude Code config on this machine: the default (~/.claude, MCP list in
  # ~/.claude.json) and the personal one used by `myclaude`
  # (CLAUDE_CONFIG_DIR=~/.config/claude-personal).
  # With --http: the shared server, token from the headers helper (CONFIG label).
  register() {
    claude mcp remove toolshelf -s user >/dev/null 2>&1 || true
    if $HTTP; then
      claude mcp add-json toolshelf "$(claude_http_json "$1")" --scope user
    else
      claude mcp add toolshelf -s user \
        -e "COMPONENTS=$COMPONENTS" -e "COMPONENTS_MANIFEST=$MANIFEST" \
        -- "$NODE_BIN/node" "$TARGET/dist/index.js"
    fi
  }
  how=stdio
  if $HTTP; then how="HTTP, the shared server"; fi
  echo "==> Registering in Claude Code (default config; $how)"
  (unset CLAUDE_CONFIG_DIR; register claude)
  if [ -d "$PERSONAL" ]; then
    echo "==> Registering in Claude Code ($PERSONAL; $how)"
    (CLAUDE_CONFIG_DIR=$PERSONAL; export CLAUDE_CONFIG_DIR; register myclaude)
  fi
else
  echo "Register in Claude Code (once, or after changing the default node or paths): ./install.sh --register"
fi

# Other apps: by hand. Show how on the first install and when the node path changed.
pc=--print-config
if $HTTP; then pc="--print-config --http"; fi
if [ "$OLD_NODE" != "$NODE_BIN/node" ]; then
  echo ""
  [ -n "$OLD_NODE" ] && echo "!!  The node path changed ($OLD_NODE → $NODE_BIN/node): re-register every app."
  if $HTTP; then print_config_http; else print_config; fi
else
  echo "Other apps (Codex / ChatGPT, Claude app, Cursor): ./install.sh $pc"
fi

echo "==> Done: toolshelf $REV is installed."

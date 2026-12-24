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
#   --print-config [APP...]
#                      only print how to connect other apps, with this
#                      machine's paths; with --http, to the shared server.
#                      No APP: one line per app (connected or not). APP: the
#                      steps for claude-code, codex, claude-app, cursor,
#                      antigravity, or all
#   --skip-tests       don't run the test suite before installing (it runs in a
#                      fake $HOME and takes a few seconds; a failure aborts)
#   --http             also run toolshelf as one shared local server (launchd
#                      agents com.toolshelf.mcp.a/.b, http://127.0.0.1:7341/mcp);
#                      installs them, or hands over to the new code at once
#                      (running calls finish on the old server)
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
APPS=""          # --print-config APP...: whose steps to print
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
    claude-code|codex|claude-app|cursor|antigravity|all) APPS="$APPS $1" ;;
    *)              usage >&2; exit 2 ;;
  esac
  shift
done
if [ -n "$APPS" ] && ! $PRINT_ONLY; then
  die "app names ($APPS ) go with --print-config"
fi
if [ -n "$HTTP_ACTION" ]; then
  if $HTTP || $REGISTER || $PRINT_ONLY; then
    die "--http-$HTTP_ACTION doesn't build or register: use it alone (with --prefix/--components/--manifest)"
  fi
fi

# --- The shared --http server's launchd agent ---------------------------------
# Test hooks (never set them for a real install): TOOLSHELF_LAUNCH_AGENTS (the
# LaunchAgents dir), TOOLSHELF_LAUNCHCTL (a fake launchctl), TOOLSHELF_HTTP_WAIT_SEC.
#
# Two agents take turns: com.toolshelf.mcp.a and .b. An install starts the idle
# one on the new code (it waits for the port), then sends SIGTERM to the one
# serving: that one closes its listening socket at once (the new one binds it
# within ~50 ms) and finishes its running calls on its open connections. So new
# calls never wait for old ones. Both restart only after a failed exit
# (KeepAlive SuccessfulExit=false); at login both start and the second steps
# aside (src/http.ts). com.toolshelf.mcp (one agent) is the layout before that:
# the first install moves off it.
LABEL=com.toolshelf.mcp
LAUNCH_AGENTS=${TOOLSHELF_LAUNCH_AGENTS:-$HOME/Library/LaunchAgents}
LAUNCHCTL=${TOOLSHELF_LAUNCHCTL:-launchctl}
HTTP_PORT=${TOOLSHELF_HTTP_PORT:-7341}
DRAIN=${TOOLSHELF_HTTP_DRAIN_SEC:-900}
GUI=gui/$(id -u)
TOKEN_FILE=${TOOLSHELF_TOKEN_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/toolshelf/token}

plist_of() { echo "$LAUNCH_AGENTS/$1.plist"; }
loaded() { "$LAUNCHCTL" print "$GUI/$1" >/dev/null 2>&1; }
# The pid launchd runs for a label, or nothing when it isn't running.
running_pid() { "$LAUNCHCTL" print "$GUI/$1" 2>/dev/null | sed -n 's/^[[:space:]]*pid = \([0-9][0-9]*\).*/\1/p' | head -n 1; }
agent_loaded() { loaded "$LABEL.a" || loaded "$LABEL.b" || loaded "$LABEL"; }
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
    if [ "$waited" -gt 0 ] && [ $((waited % 30)) -eq 0 ]; then
      echo "    still waiting for the new server: ${waited}s so far (at most $((limit - waited))s more)"
    fi
    sleep 1
    waited=$((waited + 1))
  done
  die "the server did not answer on http://127.0.0.1:$HTTP_PORT/health after ${limit}s; see $LOG and: $LAUNCHCTL print $GUI/${NEW:-$LABEL.a}"
}

http_uninstall() {
  for l in "$LABEL.a" "$LABEL.b" "$LABEL"; do
    if loaded "$l"; then
      echo "==> Stopping $l (its running calls finish first, up to ${DRAIN}s)"
      "$LAUNCHCTL" bootout "$GUI/$l" || die "launchctl bootout $l failed"
    fi
    p=$(plist_of "$l")
    if [ -f "$p" ]; then
      rm -f "$p"
      echo "==> Removed $p"
    fi
  done
  echo "    The token stays in $TOKEN_FILE (delete it to make a new one on the next start)."
  echo "    Back to stdio: ./install.sh --register, and restore the 'command' entries in Codex and Cursor (--print-config)."
}

# Render the agent for label $1 from the installed copy into its plist.
write_plist() {
  p=$(plist_of "$1")
  node "$TARGET/dist/launchd.js" --label "$1" \
    --template "$TARGET/launchd/$LABEL.plist.in" --node "$NODE_BIN/node" \
    --server "$TARGET/dist/index.js" --components "$COMPONENTS" --manifest "$MANIFEST" > "$p.new" \
    || { rm -f "$p.new"; die "could not write the launchd agent $1"; }
  mv "$p.new" "$p"
  chmod 644 "$p"
}

# Write both agents and start the new code: the idle agent takes over the port
# from the serving one, which finishes its running calls (see the top).
http_setup() {
  [ -f "$TARGET/dist/launchd.js" ] || die "$TARGET has no dist/launchd.js: install first (./install.sh --http)"
  state=${XDG_STATE_HOME:-$HOME/.local/state}
  LOG=$state/toolshelf/http.log
  mkdir -p "$LAUNCH_AGENTS" "$state/toolshelf"
  write_plist "$LABEL.a"
  write_plist "$LABEL.b"

  h=$(health)
  OLD_PID=$(health_field "$h" pid)
  active=$(health_field "$h" active)
  # Which agent serves now (none: first install, or the single agent).
  CUR=""
  for s in a b; do
    if [ -n "$OLD_PID" ] && [ "$(running_pid "$LABEL.$s")" = "$OLD_PID" ]; then CUR=$s; fi
  done
  NEW_SLOT=a
  if [ "$CUR" = a ]; then NEW_SLOT=b; fi
  NEW=$LABEL.$NEW_SLOT

  # The idle agent may still be running: an earlier install's server finishing
  # its calls, or (no server answered) one that is just starting.
  n=0
  while [ -n "$(running_pid "$NEW")" ]; do
    p=$(health_field "$(health)" pid)
    if [ -n "$p" ] && [ "$p" = "$(running_pid "$NEW")" ]; then
      # It is the one serving now: use the other agent.
      CUR=$NEW_SLOT OLD_PID=$p
      if [ "$NEW_SLOT" = a ]; then NEW_SLOT=b; else NEW_SLOT=a; fi
      NEW=$LABEL.$NEW_SLOT
      continue
    fi
    [ "$n" -lt "$((DRAIN + 120))" ] || die "$NEW is still running after $((DRAIN + 120))s: $LAUNCHCTL print $GUI/$NEW"
    if [ $((n % 30)) -eq 0 ]; then
      echo "    waiting for $NEW: the server of an earlier install is still finishing its calls"
    fi
    sleep 1
    n=$((n + 1))
  done

  # Load it fresh (it's stopped, so bootout is instant): the new definition and code.
  if loaded "$NEW"; then "$LAUNCHCTL" bootout "$GUI/$NEW" || die "launchctl bootout $NEW failed"; fi
  echo "==> Starting $NEW on the new code"
  "$LAUNCHCTL" bootstrap "$GUI" "$(plist_of "$NEW")" || die "launchctl bootstrap $NEW failed"

  # Hand over: the serving server closes its port, the new one binds it.
  if [ -n "$CUR" ]; then
    echo "==> Handing over from $LABEL.$CUR (pid $OLD_PID)"
    "$LAUNCHCTL" kill TERM "$GUI/$LABEL.$CUR" || die "launchctl kill TERM $LABEL.$CUR failed"
  fi
  if loaded "$LABEL"; then
    echo "==> Moving off the single agent $LABEL: two agents take turns from now on"
    # bootout returns when it has finished its calls: let that happen in the background.
    nohup "$LAUNCHCTL" bootout "$GUI/$LABEL" >/dev/null 2>&1 &
  fi
  rm -f "$(plist_of "$LABEL")"
  if [ -n "$active" ] && [ "$active" -gt 0 ]; then
    echo "    $active call(s) running on pid $OLD_PID finish there; new calls go to the new server."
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
# --- Which apps, and are they connected? --------------------------------------
# --print-config alone prints one line per app (connected or not) and how to
# show one app's steps; --print-config APP... prints only those steps.
APP_NAMES="claude-code codex claude-app cursor antigravity"
AG_CONFIG=$HOME/.gemini/config/mcp_config.json   # the Antigravity app's MCP file
app_found() {
  case $1 in
    claude-code) [ -e "$HOME/.claude.json" ] || [ -d "$HOME/.claude" ] ;;
    codex)       [ -d "$HOME/.codex" ] || [ -n "$codex" ] ;;
    claude-app)  claude_apps | cut -f1 | while IFS= read -r d; do [ -d "$d" ] && echo y; done | grep -q y ;;
    cursor)      [ -d "$HOME/.cursor" ] ;;
    antigravity) [ -d "$HOME/.gemini/config" ] ;;
  esac
}
# A JSON config's "toolshelf" entry: none | own (its own toolshelf) | shared
json_state() {
  if [ ! -s "$1" ]; then echo none; return 0; fi
  "$NODE_BIN/node" -e 'let t; try { t = JSON.parse(require("fs").readFileSync(process.argv[1], "utf-8"));
      t = (t.mcpServers || {}).toolshelf } catch { t = undefined }
    console.log(!t ? "none" : (t.url || (t.args || []).includes("--bridge")) ? "shared" : "own")' "$1"
}
toml_state() {
  if [ ! -f "$1" ] || ! grep -q '^\[mcp_servers\.toolshelf\]' "$1"; then echo none; return 0; fi
  if sed -n '/^\[mcp_servers\.toolshelf\]/,/^\[/p' "$1" | grep -q -- '--bridge'; then echo shared; else echo own; fi
}
state_word() {
  case $1 in
    none)   echo "not set up" ;;
    shared) if $HTTP; then echo "done (shared server)"; else echo "uses the shared server"; fi ;;
    own)    if $HTTP; then echo "old: own toolshelf, redo"; else echo "done"; fi ;;
  esac
}
app_state() {  # APP: one line, e.g. "done (shared server)" or "claude: done; myclaude: not set up"
  if ! app_found "$1"; then echo "-  (not found on this Mac)"; return 0; fi
  case $1 in
    claude-code)
      s="claude: $(state_word "$(json_state "$HOME/.claude.json")")"
      if [ -d "$PERSONAL" ]; then s="$s; myclaude: $(state_word "$(json_state "$PERSONAL/.claude.json")")"; fi
      echo "$s" ;;
    codex)       state_word "$(toml_state "$HOME/.codex/config.toml")" ;;
    claude-app)
      claude_apps | while IFS="$(printf '\t')" read -r dir label; do
        [ -d "$dir" ] || continue
        printf '%s: %s\n' "${dir##*/}" "$(state_word "$(json_state "$dir/claude_desktop_config.json")")"
      done | awk 'NR > 1 { printf "; " } { printf "%s", $0 } END { print "" }' ;;
    cursor)      state_word "$(json_state "$HOME/.cursor/mcp.json")" ;;
    antigravity) state_word "$(json_state "$AG_CONFIG")" ;;
  esac
}
app_title() {
  case $1 in
    claude-code) echo "Claude Code (CLI), every config" ;;
    codex)       echo "Codex CLI + Codex in the ChatGPT app" ;;
    claude-app)  echo "Claude app (Chat / Cowork)" ;;
    cursor)      echo "Cursor (Grok Build)" ;;
    antigravity) echo "Antigravity (the app)" ;;
  esac
}

print_header() {
  if $HTTP; then
    cat <<EOF

toolshelf: connect your apps to the shared server
=================================================
  Server  http://127.0.0.1:$HTTP_PORT/mcp   (set up by ./install.sh --http)
  Token   $TOKEN_FILE
          The apps read it themselves: never paste it into any config.
EOF
  else
    cat <<EOF

toolshelf: register it in your apps (one toolshelf per app session)
===================================================================
EOF
  fi
}

print_menu() {
  find_codex
  print_header
  pc="./install.sh --print-config"
  if $HTTP; then pc="$pc --http"; fi
  echo ""
  printf '  %-12s %-38s %s\n' APP "" NOW
  for a in $APP_NAMES; do
    printf '  %-12s %-38s %s\n' "$a" "$(app_title "$a")" "$(app_state "$a")"
  done
  cat <<EOF

Show the steps for the apps you want (one, several, or all):
    $pc antigravity
    $pc codex cursor
    $pc all
EOF
}

# --- The steps, one app at a time ---------------------------------------------
# Each prints its own numbered step(s); N is the next step number.
steps_claude_code() {
  if ! $HTTP; then
    step "STEP $N  Claude Code: every config (the default, and myclaude's)"
    cat <<EOF
Run, in this folder (registers both configs):
    ./install.sh --register
EOF
    N=$((N + 1)); return 0
  fi
  step "STEP $N  Claude Code: every config (the default, and myclaude's)"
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
  N=$((N + 1))
}

steps_codex() {
  if $HTTP; then
    step "STEP $N  Codex: the CLI and Codex in the ChatGPT app (one file for both)"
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
  else
    step "STEP $N  Codex: the CLI and Codex in the ChatGPT app"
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
  fi
  N=$((N + 1))
}

steps_claude_app() {
  if $HTTP; then claude_app_steps "$N" bridge_entry claude-app; else claude_app_steps "$N" stdio_entry ""; fi
  N=$((N + $(claude_apps | wc -l)))
}

# The app's entry: the bridge for the shared server, else its own toolshelf.
app_entry() {  # CLIENT-LABEL
  if $HTTP; then bridge_entry "$1"; else stdio_entry; fi
}

steps_cursor() {
  step "STEP $N  Cursor (Grok Build)"
  cat <<EOF
a) Quit the app. Open ~/.cursor/mcp.json. Inside "mcpServers": { … }, replace
   the "toolshelf" entry, or add it. If the file doesn't exist, create it as
   { "mcpServers": { <the entry> } }.
$(app_entry cursor)
b) Check:
$(json_check "$HOME/.cursor/mcp.json")
c) Open the app. If it asks whether to allow toolshelf, allow it.
EOF
  N=$((N + 1))
}

steps_antigravity() {
  step "STEP $N  Antigravity (the app)"
  cat <<EOF
a) Quit the app (⌘Q). Open this file in an editor (it may be empty):
    $AG_CONFIG
   Inside "mcpServers": { … }, replace the "toolshelf" entry, or add it. If the
   file is empty or missing, write { "mcpServers": { <the entry> } }.
$(app_entry antigravity)
b) Check:
$(json_check "$AG_CONFIG")
c) Open the app. In a new conversation, ask it to call toolshelf's
   list_components. The app has no MCP screen to check it in. (The older
   Antigravity IDE and the agy CLI keep their settings elsewhere.)
EOF
  N=$((N + 1))
}

print_footer() {
  if $HTTP; then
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
    ./install.sh --print-config all
Other ways to connect (the token in an app's config; not recommended):
README.md, "Other ways to connect".
EOF
  else
    cat <<EOF

Old entries: remove any server that points at the retired MyComponentsMCP
(Codex: $cx mcp list, then $cx mcp remove <name>; the apps: delete it from the JSON).
EOF
  fi
}

print_steps() {  # APP... (or all)
  find_codex
  server=$TARGET/dist/index.js
  want=" $* "
  case $want in *" all "*) want=" $APP_NAMES " ;; esac
  print_header
  echo "Lines indented by 4 spaces are what you copy or run."
  N=1
  for a in $APP_NAMES; do   # always in this order, whatever order they were asked in
    case $want in
      *" $a "*) case $a in
                  claude-code) steps_claude_code ;; codex) steps_codex ;;
                  claude-app) steps_claude_app ;; cursor) steps_cursor ;;
                  antigravity) steps_antigravity ;;
                esac ;;
    esac
  done
  print_footer
}

if $PRINT_ONLY; then
  if [ -z "$APPS" ]; then print_menu; else print_steps $APPS; fi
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
  echo "==> The shared server ($LABEL) is loaded: moving it to the new code"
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

# Other apps: by hand. Show which are connected on the first install and when
# the node path changed (every entry names that path); the steps are one
# command away.
pc=--print-config
if $HTTP; then pc="--print-config --http"; fi
if [ "$OLD_NODE" != "$NODE_BIN/node" ]; then
  echo ""
  if [ -n "$OLD_NODE" ]; then
    echo "!!  The node path changed ($OLD_NODE → $NODE_BIN/node): redo every app below, \"done\" ones too."
  fi
  print_menu
else
  echo "Other apps (Codex, Claude app, Cursor, Antigravity): ./install.sh $pc"
fi

echo "==> Done: toolshelf $REV is installed."

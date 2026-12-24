# toolshelf-mcp

An MCP server that exposes your approved developer components
(`~/Components/<Tool>/<Version>/`) to AI agents: Claude Code, Codex, Copilot,
or any MCP client. Server name: `toolshelf`.

The approved list is the manifest `~/.config/components/components.conf`
(source: `zshrc/configured/DotFiles/config/components/components.conf`).
Agents only see versions listed there. The server re-reads it on every call,
so editing it needs no rebuild or restart.

Full design & runbooks: `~/Projects/Personal/zshrc/configured/Docs/AgentComponents.md`.

## Tools

| Tool | Description |
|------|-------------|
| `list_components` | Approved components/versions + on-disk health (broken, on-disk-but-unapproved) |
| `get_component_versions` | Approved versions for one component |
| `get_defaults` | `default` / `autoload` versions from the manifest |
| `get_component_env` | Shell exports (`JAVA_HOME`, `PATH`, …) for `{tool: version}`; agents prefix commands with them |
| `resolve_toolsrc` | A project's `.toolsrc` → exports + the `tools` map for `run` |
| `run` | Run a command in the macOS sandbox with approved versions: project-only writes (cwd must be a project: .git, package.json, pom.xml, … or an empty .toolshelf), sandbox-only caches, localhost/proxy-only network, secrets unreadable, minimal env, blocklist, timeout, log file. Temp files go in `$TMPDIR` (private per run; `/tmp` isn't writable), and the reply carries a note whenever the sandbox refused something, even on exit 0. Nothing outlives a run: processes it left running (a test's daemons, a background job) are stopped when it ends and named in the reply (`src/leftovers.ts`). The sandbox Go build cache is cleared when it passes 10 GB (`TOOLSHELF_GOCACHE_MAX_GB`), checked at most hourly while no run is going (`src/gocache.ts`) |
| `run` (`mode: "docker"`) | Untrusted code: a throwaway container from the one requested tool's pinned image (manifest `docker=`), project at `/work`, nothing else from the host, no caches between runs. `network: "none"` (default) or `"proxy"`: an internal per-run network whose only exit is a pinned forwarder to the zero-trust proxy. Needs Colima running |
| `request_component` | Record a request for an unapproved version (`components_requests` in zsh). Never installs |
| `colima_status` | Colima / Docker / k8s status |
| `colima_start` / `colima_stop` / `colima_restart` / `colima_delete` / `docker_context_use_colima` | Return the command for the user to run (never executed) |

There is deliberately no install/upgrade tool.

Version matching: exact, or a unique prefix on a segment boundary
(`17` → `17`, `3.9` → `3.9.12`; `2` never matches `25`). Empty version = manifest default.

## Install

Like the dotfiles, the source repo is never run directly. `install.sh` copies it
to a staging dir, builds there with the manifest's **default Node**, runs the
test suite and a smoke test, then swaps it into the install dir. A failed build
or test leaves the live install untouched (`--skip-tests` to bypass).

```bash
./install.sh                                  # install / update to ~/Components/toolshelf-mcp
./install.sh --register                       # also (re)register in Claude Code, user scope
./install.sh --prefix ~/opt/toolshelf-mcp     # install somewhere else
./install.sh --components /Volumes/Dev/Components --manifest ~/dev/components.conf --register
./install.sh --help
```

| Option | Default |
|--------|---------|
| `--prefix DIR` | `<components>/toolshelf-mcp` (env `TOOLSHELF_HOME`) |
| `--components DIR` | env `COMPONENTS`, else `~/Components` |
| `--manifest FILE` | env `COMPONENTS_MANIFEST`, else `~/.config/components/components.conf` |
| `--register` | off |
| `--skip-tests` | off: tests run before every install |
| `--print-config [APP…]` | alone: one line per app (Claude Code, Codex, Claude app, Cursor, Antigravity) saying whether it's connected; with apps (`codex cursor`, or `all`): only their steps. Then exits; with `--http`, for the shared server |
| `--http` | also install or restart the shared server's launchd agent (below) |
| `--http-restart` | no build: rewrite the agent from this shell's env and restart the server |
| `--http-uninstall` | no build: stop and remove the agent; the token is kept |

Safety:
- The installer refuses an install dir inside the source tree, `/`, `$HOME`, or
  the components root itself.
- It only replaces an existing non-empty dir if that dir is a previous install,
  meaning it has an `INSTALLED` file.

`<prefix>/INSTALLED` records the source revision, node, paths and date.
`--register` passes `COMPONENTS` and `COMPONENTS_MANIFEST` to the server, so
non-default layouts work at runtime. It registers **Claude Code**: the default
config and `~/.config/claude-personal` (`myclaude`), via `claude mcp add`.

**Other apps you register by hand**, so you see every change to their
configs. `./install.sh --print-config` lists the apps and which are
connected; `./install.sh --print-config <app>…` (or `all`) prints their steps,
with this machine's paths:
- **Codex** (the CLI, and Codex in the ChatGPT app; both use
  `~/.codex/config.toml`): one `codex mcp add …` command. It uses the
  ChatGPT app's bundled `codex` when none is on PATH.
- **Claude app** (Chat / Cowork): the JSON for `mcpServers` in
  `~/Library/Application Support/Claude/claude_desktop_config.json`.
- **Cursor:** the same JSON, for `~/.cursor/mcp.json`.
- **Antigravity** (the app): the same JSON, for `~/.gemini/config/mcp_config.json`
  (the path the app's code names; the older IDE and the `agy` CLI use others).

Install prints this on the first install and whenever the node path changes,
because every registration points at that absolute path. Restart each app
after changing it. Re-run it after changing the default `node`
in the manifest, because the registration points at that node's absolute path.

## One shared server (--http)

Each stdio registration starts its own toolshelf process per app session, and
an old process keeps running old code until the app reconnects (its replies
then say "reconnect toolshelf"). With `--http`, toolshelf runs once, as a
launchd agent, and every install restarts it, so every app is on the current
code.

```bash
./install.sh --http                 # install + start (or restart) the agent
./install.sh --print-config --http  # how to point each app at it
./install.sh --http --register      # Claude Code, both configs, over HTTP
curl -s 127.0.0.1:7341/health       # {"status":"ok","active":0,"pid":…}
./install.sh --http-restart         # after changing the proxy: no build
./install.sh --http-uninstall       # back to stdio: then --register
```

- **Server:** `dist/index.js --http`, stateless Streamable HTTP on
  `http://127.0.0.1:7341/mcp` (`--port` / `TOOLSHELF_HTTP_PORT`).
- **Agents:** two that take turns, `~/Library/LaunchAgents/com.toolshelf.mcp.a.plist`
  and `.b.plist`, made from `launchd/com.toolshelf.mcp.plist.in`. They set
  `RunAtLoad`, `KeepAlive` = restart only after a failed exit
  (`SuccessfulExit false`) and `ProcessType Interactive`, and log to
  `~/.local/state/toolshelf/http.log`. Their environment (proxy, OTLP endpoint,
  non-default paths) is taken from the shell that runs `install.sh`, never from
  the calling app.
- **Install = handover, no waiting:** `install.sh` starts the idle agent on the
  new code (it retries the port every 50 ms), then sends SIGTERM to the one
  serving. That one closes its listening socket at once, so the new one serves
  new calls within ~50 ms, and finishes its running calls on their open
  connections (up to `TOOLSHELF_HTTP_DRAIN_SEC`, default 900 s). It exits 0
  when another server holds the port (launchd leaves it stopped), else 1
  (launchd starts it again: a stray SIGTERM never leaves no server). At login
  both start; the second steps aside after `TOOLSHELF_HTTP_TAKEOVER_SEC` (30)
  and exits 0. If the idle agent is still finishing an earlier install's calls,
  `install.sh` waits for it. The first install moves off the old single agent
  `com.toolshelf.mcp` (booted out in the background: its calls finish).
- **Security:**
  - 127.0.0.1 only, and the `Host` header must name it.
  - Requests that carry an `Origin` header (web pages) are refused.
  - Every `/mcp` request needs the bearer token in `~/.config/toolshelf/token`
    (0600, made on first start). Sandboxed `run`s can't read it.
- **No app config holds the token:**
  - Claude Code connects over HTTP with `headersHelper` = `bin/toolshelf-headers`,
    which reads the file on every connect.
  - Codex (CLI and ChatGPT app), the Claude app and Cursor start
    `dist/index.js --bridge --client NAME`, a stdio → HTTP forwarder that reads
    the token file itself.
- **Rotate the token:** delete the file, then `./install.sh --http-restart`.
- **Setting up each app:** `./install.sh --print-config --http` shows which
  apps use the shared server; `… --print-config --http <app>…` prints numbered
  steps with this Mac's paths. It finds every Claude desktop app
  (`Application Support/Claude*`); one other than `Claude` gets
  `--config <its suffix>`, e.g. `Claude-Personal` → `--config personal`, so
  telemetry can tell them apart.

### Other ways to connect (not recommended)

Both put the token somewhere besides the token file:

- **Codex CLI without the bridge:** in `[mcp_servers.toolshelf]`, set
  `url = "http://127.0.0.1:7341/mcp"`, `bearer_token_env_var = "TOOLSHELF_TOKEN"`
  and `http_headers = { "X-Toolshelf-Client" = "codex" }`, then export
  `TOOLSHELF_TOKEN` in the shell that starts codex. The ChatGPT app reads the
  same file but not your shell's environment, so it then fails with 401.
- **Cursor over HTTP:** `"url"` plus `"headers": {"Authorization": "Bearer <token>"}`
  in `~/.cursor/mcp.json`, which writes the token into that file. Whether
  Cursor expands `${env:VAR}` there is unverified.

Design and rollback: dotfiles `Docs/AgentComponents.md`, "toolshelf as one
local server".

## Development

```bash
npm install
npm run build    # tsc → dist/ (gitignored)
npm run dev      # tsc --watch
npm test         # tsc + node --test test/*.test.mjs (~3 s, no extra dependencies)
```

Tests use Node's built-in runner and run against `dist/`. Each file builds a
throwaway `$HOME` (`test/helpers.mjs`) with its own manifest, fake components,
blocklist and state, so your real ones are never read or written.

| File | Covers |
|------|--------|
| `manifest.test.mjs` | parsing, every rejection rule, digest pinning |
| `versions.test.mjs` | default/exact/prefix matching (`2` ≠ `25`), ambiguity, disk health, `envFor` |
| `blocklist.test.mjs` | fail-closed loading, matching, `blocked.jsonl` records |
| `project.test.mjs` | what counts as a project (markers, private dirs, symlinks), `.toolsrc`, proxy |
| `sandbox.test.mjs` | real `sandbox-exec` runs: writes, secrets, env, network, `$TMPDIR`, timeout, tail, logs, leftovers stopped |
| `leftovers.test.mjs` | finding a run's leftover processes (recorded descendants, its temp folder), SIGSTOP, then SIGTERM, then SIGKILL; process tests need a terminal (`/bin/ps` is setuid) |
| `gocache.test.mjs` | the Go build cache size limit: kept under it, cleared over it (read-only folders too), never while a run is going |
| `docker.test.mjs` | docker mode against a fake `docker` CLI: the container is removed whenever a run ends, even when `docker kill` fails on a timeout |
| `server.test.mjs` | the MCP server over stdio: tools, blocked `run`, `request_component`, the sandbox note |
| `http.test.mjs` | `--http`: token, Host/Origin/auth refusals, `/health`, MCP over HTTP, `--bridge`, SIGTERM drain |
| `launchd.test.mjs` | the launchd agent's rendering: env from install time, escaping, `plutil -lint` |
| `install-http.test.mjs` | `install.sh --http-restart/--http-uninstall` against a fake `launchctl` (two agents, draining, the old single agent) and LaunchAgents dir |
| `handover.test.mjs` | two real servers on one port: the new one takes over on SIGTERM, the old exits 0; the second at login steps aside; a stray SIGTERM exits 1 |
| `print-config.test.mjs` | `--print-config` (stdio and `--http`), the app table and choosing apps, quoting, the headers helper, no token printed |
| `stale.test.mjs` | the "reconnect toolshelf" note after an install |

The real-sandbox tests skip themselves when they run inside toolshelf's own
sandbox (an agent's `run`), since `sandbox-exec` can't nest; run `npm test`
from a terminal for the full suite.

## Environment

| Var | Default |
|-----|---------|
| `COMPONENTS_MANIFEST` | `~/.config/components/components.conf` |
| `COMPONENTS` | `~/Components` |
| `TOOLSHELF_AGENTS_MD` | `$XDG_CONFIG_HOME/agents/AGENTS.md`, the agent rules sent as server instructions (missing → short fallback) |
| `TOOLSHELF_BLOCKLIST` | `$XDG_CONFIG_HOME/agents/blocklist.txt` (missing → every run refused) |
| `TOOLSHELF_CACHE` | `$XDG_CACHE_HOME/toolshelf` (sandbox-only caches) |
| `TOOLSHELF_STATE` | `$XDG_STATE_HOME/toolshelf` (run logs, profiles, requests, `blocked.jsonl`: blocklist hits, same format as the dotfiles guard hook) |
| `TOOLSHELF_PROXY` | `$https_proxy`, else `http://127.0.0.1:3128` (must be localhost) |
| `TOOLSHELF_HOME` (install.sh only, same as `--prefix`) | `<components>/toolshelf-mcp` |
| `TOOLSHELF_OTLP_ENDPOINT` | `http://127.0.0.1:4318` (OTLP/HTTP, e.g. a local SigNoz); `off` disables telemetry |
| `TOOLSHELF_HTTP_PORT` | `7341` (`--http`, `--bridge`, install.sh's `/health` checks) |
| `TOOLSHELF_HTTP_DRAIN_SEC` | `900`: how long SIGTERM waits for running calls; the agent's `ExitTimeOut` is this + 60 |
| `TOOLSHELF_TOKEN_FILE` | `$XDG_CONFIG_HOME/toolshelf/token` |
| `TOOLSHELF_BRIDGE_RETRY_SEC` | `30`: how long `--bridge` retries while the server restarts |

## Telemetry

Each `run` becomes a trace, sent as OTLP/HTTP JSON by `src/telemetry.ts`. It's
about 300 lines with no dependencies, and doesn't use the OTel SDK. Exports
are fire-and-forget with a 2 s timeout, so with no collector running the data
is dropped and nothing slows down.

- **Spans:** `toolshelf.run` contains `toolshelf.check` (manifest and
  blocklist), then either `sandbox.prepare` and `sandbox.exec`, or
  `docker.check`, `docker.network_setup`, `docker.exec` and `docker.cleanup`.
  - **Attributes:** mode, network, project (the folder name), command and
    program (`toolshelf.command.name`), tools, `process.exit.code`, timed
    out, output truncated, sandbox denied, image.
  - **Status:** an error status when the run failed or was blocked.
- **Events:** `toolshelf.blocked`, a log record per blocklist hit, linked to its
  trace.
- **Resource:** `service.name=toolshelf`, plus `agent.client`, the MCP
  client's name (`claude-code`, `codex-mcp-client`, …). For Claude Code there
  is also `agent.config=claude|myclaude`, taken from `CLAUDE_CONFIG_DIR`.
- **Joining the agent's trace:** if a client sends a W3C `traceparent` in the
  request's `_meta`, the run becomes a child of the agent's own span.
- **Never sent:** command output. It stays in the run log on disk.

Tests set `TOOLSHELF_OTLP_ENDPOINT=off` and use their own receiver
(`test/telemetry.test.mjs`).

## Other agents

Registration snippets for Claude Code, VS Code (Copilot) and Codex are in `config/`.
Always use the absolute node path, because each agent's PATH is different.

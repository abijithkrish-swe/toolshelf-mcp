#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { appendFileSync, mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";

import {
  loadManifest,
  findTool,
  versionsOf,
  locate,
  unlistedOnDisk,
  envFor,
  resolveVersion,
  type Manifest,
  type VersionEntry,
} from "./components.js";
import { loadBlocklist, matchBlocklist, recordBlocked } from "./blocklist.js";
import { guideActive } from "./mode.js";
import { readToolsrc } from "./toolsrc.js";
import { summarizeLeftovers } from "./leftovers.js";
import { ANDROID_SDK, DEFAULT_TAIL_KB, androidEnv, runSandboxed, sandboxDenied, validateProject } from "./sandbox.js";
import { runDocker } from "./docker.js";
import { execAttrs } from "./sandbox.js";
import { REQUESTS_PATH, cliEnv, colimaMountInotify } from "./paths.js";
import { loadInstructions } from "./instructions.js";
import { commandName, flush, setClient, startSpan, type Span } from "./telemetry.js";
import { staleNotice } from "./stale.js";
import * as O from "./observability.js";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

/**
 * A toolshelf MCP server with every tool registered. stdio mode builds one;
 * HTTP mode (http.ts, stateless) builds one per request, so concurrent
 * clients never share JSON-RPC state.
 */
export function buildServer(): McpServer {
const server = new McpServer(
  {
    name: "toolshelf",
    version: "2.0.0",
  },
  // The rules reach every client this way, even ones that never load AGENTS.md
  { instructions: loadInstructions() },
);

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

// Every reply ends with the "reconnect me" note once a newer toolshelf is installed.
const text = (t: string): ToolResult => ({ content: [{ type: "text", text: t + staleNotice() }] });
const fail = (t: string): ToolResult => ({ content: [{ type: "text", text: t + staleNotice() }], isError: true });

/** Load the manifest fresh and run fn; any error becomes an MCP error result. */
function withManifest(fn: (m: Manifest) => ToolResult): ToolResult {
  try {
    return fn(loadManifest());
  } catch (err: unknown) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

function flags(v: VersionEntry): string {
  const f = [
    v.isDefault && "default",
    v.autoload && "autoload",
    v.onPath && "onpath",
    v.docker && "docker",
  ].filter(Boolean);
  return f.length ? ` (${f.join(", ")})` : "";
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

// ---------------------------------------------------------------------------
// Tool: list_components
// ---------------------------------------------------------------------------

server.tool(
  "list_components",
  "List the approved developer components and versions from the user's manifest, " +
    "with on-disk health. Only these versions may be used. Never install or upgrade " +
    "tools yourself — ask the user.",
  async () =>
    withManifest((m) => {
      const lines: string[] = [];
      for (const tool of m.tools) {
        const versions = versionsOf(m, tool);
        const extra = unlistedOnDisk(m, tool);
        if (versions.length === 0 && extra.length === 0) continue;

        const ok: string[] = [];
        const broken: string[] = [];
        for (const v of versions) {
          const loc = locate(tool, v.version);
          if ("problem" in loc) broken.push(`${v.version}: ${loc.problem}`);
          else ok.push(v.version + flags(v));
        }
        lines.push(`${tool.name}: ${ok.join(", ") || "(none usable)"}`);
        for (const b of broken) lines.push(`  ! broken ${b}`);
        if (extra.length) lines.push(`  ? on disk but not approved: ${extra.join(", ")}`);
      }
      return text(lines.join("\n") || `No components in ${m.path}.`);
    }),
);

// ---------------------------------------------------------------------------
// Tool: get_component_versions
// ---------------------------------------------------------------------------

server.tool(
  "get_component_versions",
  "List approved versions for one component (e.g. jdk, maven, node, go, redis, mysql).",
  { tool: z.string().describe("Component name, e.g. jdk, maven, gradle, node, go, python, redis, mysql") },
  async ({ tool }) =>
    withManifest((m) => {
      const def = findTool(m, tool);
      if (!def) {
        return fail(`Unknown component "${tool}". Available: ${m.tools.map((t) => t.name).join(", ")}`);
      }
      const versions = versionsOf(m, def);
      if (versions.length === 0) return text(`No approved ${def.name} versions.`);
      return text(`${def.name}: ${versions.map((v) => v.version + flags(v)).join(", ")}`);
    }),
);

// ---------------------------------------------------------------------------
// Tool: get_defaults
// ---------------------------------------------------------------------------

server.tool(
  "get_defaults",
  "Show default component versions (used when no version is given). " +
    "'autoload' ones are also activated in the user's interactive login shell; " +
    "'onpath' ones only have their binaries on the login PATH (not activated). " +
    "Agent shells get none of these: use get_component_env.",
  async () =>
    withManifest((m) => {
      const lines = m.versions
        .filter((v) => v.isDefault || v.autoload || v.onPath)
        .map((v) => `${v.tool}: ${v.version}${flags(v)}`);
      return text(lines.join("\n") || "No defaults configured.");
    }),
);

// ---------------------------------------------------------------------------
// Tool: get_component_env
// ---------------------------------------------------------------------------

server.tool(
  "get_component_env",
  "Get shell exports (JAVA_HOME, PATH, ...) that activate approved component versions. " +
    "Prefix your shell command with them, e.g. `<exports> && mvn -v`. " +
    "Use this instead of the user's use_* shell functions, which don't work in agent shells. " +
    "Each command runs in a fresh shell, so include the exports every time.",
  {
    tools: z
      .record(z.string(), z.string())
      .describe('Map of component → version, e.g. {"jdk": "17", "maven": ""}. Empty version = default.'),
  },
  async ({ tools }) =>
    withManifest((m) => {
      const env = envFor(m, tools);
      const exports = env.vars.map(([k, v]) => `export ${k}=${shq(v)}`);
      if (env.path.length) exports.push(`export PATH=${shq(env.path.join(":"))}:"$PATH"`);
      const picked = env.selected.map((s) => `${s.tool} ${s.version}`).join(", ");
      return text(`# ${picked}\n${exports.join("\n")}`);
    }),
);

// ---------------------------------------------------------------------------
// Tool: resolve_toolsrc
// ---------------------------------------------------------------------------

server.tool(
  "resolve_toolsrc",
  "Read a project's .toolsrc (the versions it pins) and return the matching shell exports " +
    "plus the `tools` map to pass to `run`. Prefer this over guessing versions.",
  { dir: z.string().describe("Project directory containing .toolsrc") },
  async ({ dir }) =>
    withManifest((m) => {
      const project = validateProject(dir);
      const rc = readToolsrc(project);
      if (!rc) return text(`No .toolsrc in ${project}. Use get_defaults / get_component_env instead.`);
      const env = envFor(m, rc.tools);
      const exports = env.vars.map(([k, v]) => `export ${k}=${shq(v)}`);
      if (env.path.length) exports.push(`export PATH=${shq(env.path.join(":"))}:"$PATH"`);
      // ANDROID_NDK= picks an NDK in Android Studio's SDK (run applies it too)
      if (rc.androidNdk) {
        for (const [k, v] of Object.entries(androidEnv(ANDROID_SDK, rc.androidNdk))) exports.push(`export ${k}=${shq(v)}`);
      }
      const notes = [
        rc.shellOnly.length && `# not applied (shell-only, run toolup yourself): ${rc.shellOnly.join(", ")}`,
        rc.unknown.length && `# unknown keys ignored: ${rc.unknown.join(", ")}`,
        rc.ios &&
          `# IOS=${rc.ios}: sandboxed runs here may use Xcode's caches and the Simulator` +
            (rc.ios === "device" ? ", code signing (keychain, provisioning profiles) and connected iPhones" : ""),
      ].filter(Boolean);
      const tools = Object.fromEntries(env.selected.map((s) => [s.tool, s.version]));
      return text(
        [
          `# ${rc.path}: ${env.selected.map((s) => `${s.tool} ${s.version}`).join(", ") || "(no tools)"}`,
          ...notes,
          ...exports,
          "",
          `tools for run: ${JSON.stringify(tools)}`,
        ].join("\n"),
      );
    }),
);

// ---------------------------------------------------------------------------
// Tool: run
// ---------------------------------------------------------------------------

server.tool(
  "run",
  "Run a shell command in a macOS sandbox with approved component versions. " +
    "Writes are limited to the project dir and sandbox-only caches; network goes only through " +
    "the local proxy; credentials, shell history and ~/Library are unreadable; the environment " +
    "is minimal (no inherited secrets). Installing or upgrading tools is blocked. " +
    "If `tools` is omitted, the project's .toolsrc is used (if any). Returns exit code, " +
    "the last ~8 KB of output and a full log path (read the log for more). Prefer quiet build " +
    "flags (mvn -q, gradle -q, npm --silent, cargo -q) and one `run` for a multi-step task. " +
    "Use `run` for builds, tests and scripts, not to edit files (use your edit tools), and don't " +
    "pipe output through tail/head (use tail_kb).",
  {
    command: z
      .string()
      .describe(
        "Shell command, run with zsh -c in the project dir. Temp files go in $TMPDIR (private to this " +
          "run, deleted after); /tmp is not writable in the sandbox.",
      ),
    cwd: z.string().describe("Project directory (absolute or ~/...), at least two levels under $HOME"),
    tools: z
      .record(z.string(), z.string())
      .optional()
      .describe('Components to activate, e.g. {"jdk": "17", "maven": ""}. Omit to use .toolsrc.'),
    timeout_seconds: z
      .number()
      .int()
      .min(1)
      .max(3600)
      .optional()
      .describe("Kill the command after this many seconds (default 600)"),
    tail_kb: z
      .number()
      .int()
      .min(1)
      .max(64)
      .optional()
      .describe(`KB of output to return, from the end (default ${DEFAULT_TAIL_KB}). The full log is always saved.`),
    mode: z
      .enum(["sandbox", "docker"])
      .optional()
      .describe(
        'sandbox (default): macOS sandbox with the approved host tools. docker: for untrusted code — ' +
          "a throwaway container from the one requested tool's pinned image, project mounted at /work, " +
          "nothing else from the host. Needs Colima running. File-change events don't reach containers " +
          "(Colima runs with --mount-inotify=false): a watch or hot-reload mode must poll.",
      ),
    network: z
      .enum(["none", "proxy"])
      .optional()
      .describe(
        'docker mode only. none (default): no network. proxy: only the zero-trust proxy is reachable ' +
          "(enforced), e.g. to download dependencies.",
      ),
  },
  async (args, extra) => {
    // One trace per run (Docs: dotfiles Docs/Observability.md). It joins the
    // agent's trace when the client sends a W3C traceparent in _meta.
    const span = startSpan("toolshelf.run", extra?._meta?.traceparent);
    span.set({
      "toolshelf.mode": args.mode ?? "sandbox",
      "toolshelf.network": args.mode === "docker" ? (args.network ?? "none") : "proxy",
      "toolshelf.project": basename(args.cwd.replace(/\/+$/, "")),
      "toolshelf.command": args.command,
      "toolshelf.command.name": commandName(args.command),
      "toolshelf.timeout_s": args.timeout_seconds ?? 600,
    });
    // Long builds: a progress heartbeat every 30 s when the client asked for
    // progress, so it knows the run is alive (and clients that reset their
    // tool timeout on progress don't give up on a 20-minute Gradle build).
    const token = extra?._meta?.progressToken;
    const started = Date.now();
    const beat =
      token === undefined
        ? undefined
        : setInterval(() => {
            const s = Math.round((Date.now() - started) / 1000);
            extra
              .sendNotification({
                method: "notifications/progress",
                params: { progressToken: token, progress: s, message: `running for ${s}s: ${commandName(args.command)}` },
              })
              .catch(() => undefined);
          }, 30_000);
    try {
      const result = await runTool(args, span);
      if (result.isError) span.error(result.content[0]?.text.split("\n")[0] ?? "error");
      else span.ok();
      return result;
    } finally {
      if (beat) clearInterval(beat);
      span.end();
      void flush();
    }
  },
);

type RunArgs = {
  command: string;
  cwd: string;
  tools?: Record<string, string>;
  timeout_seconds?: number;
  tail_kb?: number;
  mode?: "sandbox" | "docker";
  network?: "none" | "proxy";
};

async function runTool(
  { command, cwd, tools, timeout_seconds, tail_kb, mode, network }: RunArgs,
  span: Span,
): Promise<ToolResult> {
  let m: Manifest;
  try {
    const blocked = await span.within("toolshelf.check", (s) => {
      m = loadManifest();
      if (network && mode !== "docker") return fail('network applies only to mode "docker"');
      // Docker runs are isolated from the host's tools, so the blocklist
      // (which protects them) applies to sandbox mode only.
      const rule = mode === "docker" ? undefined : matchBlocklist(loadBlocklist(), command);
      // Guide mode (the user's toolshelf_mode): note it for the morning report
      // and run it anyway, unless the rule is [always].
      if (rule && !rule.always && guideActive(cwd)) {
        recordBlocked(rule, command, cwd, true);
        span.set({ "toolshelf.guide_allowed": true, "toolshelf.block_reason": rule.reason });
        span.event("toolshelf.guide_allowed", `Allowed in guide mode: ${rule.reason}`, {
          "toolshelf.block_reason": rule.reason,
          "toolshelf.command": command,
          "toolshelf.command.name": commandName(command),
          "toolshelf.project": basename(cwd.replace(/\/+$/, "")),
          "toolshelf.source": "run",
        });
        return undefined;
      }
      if (rule) {
        recordBlocked(rule, command, cwd);
        s.error("blocked");
        span.set({ "toolshelf.blocked": true, "toolshelf.block_reason": rule.reason });
        span.event("toolshelf.blocked", `Blocked: ${rule.reason}`, {
          "toolshelf.block_reason": rule.reason,
          "toolshelf.command": command,
          "toolshelf.command.name": commandName(command),
          "toolshelf.project": basename(cwd.replace(/\/+$/, "")),
          "toolshelf.source": "run",
        });
        return fail(
          `Blocked: ${rule.reason}.\nThis command was not run. If the user wants it, they run it ` +
            `themselves; for a missing tool version use request_component.`,
        );
      }
      return undefined;
    });
    if (blocked) return blocked;
  } catch (err: unknown) {
    return fail(err instanceof Error ? err.message : String(err));
  }

  let selection = tools;
  let source = "tools argument";
  if (!selection) {
    try {
      const rc = readToolsrc(validateProject(cwd));
      selection = rc?.tools ?? {};
      source = rc ? rc.path : "no .toolsrc (system tools only)";
    } catch (err: unknown) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }
  span.set({ "toolshelf.tools_source": source.startsWith("/") ? ".toolsrc" : source });

  try {
    const base = {
      command,
      cwd,
      tools: selection,
      timeoutSec: timeout_seconds ?? 600,
      tailChars: (tail_kb ?? DEFAULT_TAIL_KB) * 1024,
      span,
    };
    const r =
      mode === "docker"
        ? await runDocker(m!, { ...base, network: network ?? "none" })
        : await runSandboxed(m!, base);
    span.set({
      "toolshelf.tools": r.selected.map((s) => `${s.tool} ${s.version}`).join(", "),
      ...execAttrs(r),
    });
    if (mode === "docker") source += `; docker, network ${network ?? "none"}`;
    const status = r.timedOut
      ? `TIMED OUT after ${timeout_seconds ?? 600}s`
      : r.exitCode !== null
        ? `exit ${r.exitCode}`
        : `killed by ${r.signal}`;
    const denied = mode !== "docker" && sandboxDenied(r.logPath);
    if (denied) span.set({ "toolshelf.sandbox_denied": true });
    const header = [
      `${status} in ${(r.durationMs / 1000).toFixed(1)}s`,
      `tools: ${r.selected.map((s) => `${s.tool} ${s.version}`).join(", ") || "(none)"} [${source}]`,
      `log: ${r.logPath}`,
      r.truncated
        ? `(showing the last ${tail_kb ?? DEFAULT_TAIL_KB} KB; read the log for the rest, or pass a larger tail_kb)`
        : "",
      denied
        ? "note: the sandbox blocked a file operation (\"operation not permitted\" in the log), even if " +
          "the exit code looks fine. Writes are allowed only in the project and $TMPDIR (not /tmp, not ~)."
        : "",
      r.leftovers?.length
        ? `note: the run left ${r.leftovers.length} process(es) running (${summarizeLeftovers(r.leftovers)}); ` +
          "toolshelf stopped them. Nothing outlives a run: stop background processes in the test itself, " +
          "and ask the user to start long-running servers."
        : "",
    ].filter(Boolean);
    const result = { content: [{ type: "text" as const, text: `${header.join("\n")}\n\n${r.tail}${staleNotice()}` }] };
    return r.exitCode === 0 ? result : { ...result, isError: true };
  } catch (err: unknown) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// Tool: request_component
// ---------------------------------------------------------------------------

server.tool(
  "request_component",
  "Ask the user to approve/install a component version that isn't in the manifest. " +
    "This only records the request (the user reviews it with `components_requests`); it never " +
    "installs anything. Tell the user you made the request.",
  {
    tool: z.string().describe("Component name, e.g. jdk, node, python (may be a new tool type)"),
    version: z.string().describe("Version needed, e.g. 21 or 3.12.4"),
    reason: z.string().describe("Why it is needed (project, error message, requirement)"),
    project: z.string().optional().describe("Project directory it is for"),
  },
  async ({ tool, version, reason, project }) =>
    withManifest((m) => {
      const def = findTool(m, tool);
      if (def) {
        try {
          const v = resolveVersion(m, def, version);
          return text(`${def.name} ${v.version} is already approved; use it via get_component_env or run.`);
        } catch {
          /* not approved — record the request */
        }
      }
      mkdirSync(dirname(REQUESTS_PATH), { recursive: true });
      const entry = { ts: new Date().toISOString(), tool, version, reason, project: project ?? null };
      appendFileSync(REQUESTS_PATH, JSON.stringify(entry) + "\n");
      return text(
        `Recorded request: ${tool} ${version}. It is NOT installed. Tell the user; they review ` +
          `requests with \`components_requests\` and decide.`,
      );
    }),
);

// ---------------------------------------------------------------------------
// Tool: colima_status
// ---------------------------------------------------------------------------

server.tool(
  "colima_status",
  "Show Colima/Docker status: VM state, Docker context, Kubernetes context, and running containers.",
  async () => {
    // Each command runs directly and in parallel (no interactive zsh per call).
    const [status, list, context, kube, ps] = await Promise.all([
      cmd("colima", ["status"]),
      cmd("colima", ["list"]),
      cmd("docker", ["context", "show"]),
      cmd("kubectl", ["config", "current-context"]),
      cmd("docker", ["ps", "--format", "table {{.Names}}\t{{.Status}}\t{{.Ports}}"]),
    ]);
    const sections = [
      `Colima:\n${status.ok ? colimaMsgs(status.out) : `not running (${colimaMsgs(status.out) || "colima not found"})`}`,
      ...(list.out ? [`Instances:\n${list.out}`] : []),
      `Docker context: ${context.ok ? context.out : "none"}`,
      `Kubernetes context: ${kube.ok ? kube.out : "none"}`,
      `Containers:\n${ps.ok ? ps.out : "Docker not reachable"}`,
      inotifyNote(),
    ];
    return text(sections.filter(Boolean).join("\n\n"));
  },
);

// ---------------------------------------------------------------------------
// Tool: colima_start
// ---------------------------------------------------------------------------

server.tool(
  "colima_start",
  "Start Colima VM with Docker and Kubernetes. Returns the shell command to run.",
  {
    kubernetes: z.boolean().optional().describe("Include --kubernetes flag (default: true, matching user's costart alias)"),
  },
  async ({ kubernetes }) => {
    const k8s = kubernetes !== false;
    // Same flags as the user's costart / costart_lite: file watching off (it kept dockerd at ~120% CPU).
    const command = k8s ? "colima start --kubernetes --mount-inotify=false" : "colima start --kubernetes=false --mount-inotify=false";
    return {
      content: [{
        type: "text",
        text: `Run this command in the terminal:\n\n${command}\n\nThis will start the Colima VM with Docker${k8s ? " and Kubernetes" : ""} runtime.`,
      }],
    };
  },
);

// ---------------------------------------------------------------------------
// Tool: colima_stop
// ---------------------------------------------------------------------------

server.tool(
  "colima_stop",
  "Stop Colima VM. Returns the shell command to run.",
  async () => {
    return {
      content: [{
        type: "text",
        text: "Run this command in the terminal:\n\ncolima stop\n\nThis will stop the Colima VM and Docker/Kubernetes runtime.",
      }],
    };
  },
);

// ---------------------------------------------------------------------------
// Tool: colima_restart
// ---------------------------------------------------------------------------

server.tool(
  "colima_restart",
  "Restart Colima VM. Returns the shell command to run.",
  async () => {
    return {
      content: [{
        type: "text",
        text: "Run this command in the terminal:\n\ncolima restart\n\nThis will restart the Colima VM.",
      }],
    };
  },
);

// ---------------------------------------------------------------------------
// Tool: colima_delete
// ---------------------------------------------------------------------------

server.tool(
  "colima_delete",
  "Delete the Colima VM entirely (all images and volumes inside are lost). Returns the shell command to run.",
  async () => {
    return {
      content: [{
        type: "text",
        text: "Run this command in the terminal:\n\ncolima delete -f\n\n⚠️  This will DESTROY the Colima VM. All Docker images and volumes inside are lost.",
      }],
    };
  },
);

// ---------------------------------------------------------------------------
// Tools: telemetry_query, telemetry_schema, telemetry_config (observability.ts)
// ---------------------------------------------------------------------------

const backendArg = z.enum(["openobserve", "signoz"]).default("openobserve")
  .describe("openobserve (the user's main store) or signoz (while it still runs)");
async function obs(fn: () => Promise<string>): Promise<ToolResult> {
  try {
    return text(await fn());
  } catch (err: unknown) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

server.tool(
  "telemetry_query",
  "Run one read-only SQL query on the user's telemetry (AI agents' usage, toolshelf runs). " +
    "OpenObserve: DataFusion SQL; one stream per agent for logs and traces (\"claude\", \"codex\", \"cursor\", " +
    "\"antigravity\", \"toolshelf\", \"other\"; quote names), one stream per metric (claude_code_cost_usage…); " +
    "attribute dots become underscores; time column _timestamp (µs). Use telemetry_schema for fields. " +
    "SigNoz: ClickHouse SQL on signoz_logs/signoz_traces/signoz_metrics. Returns rows as TSV.",
  {
    sql: z.string().describe("One SELECT (or WITH … SELECT) statement"),
    backend: backendArg,
    type: z.enum(["logs", "metrics", "traces"]).default("logs").describe("OpenObserve: the stream type queried"),
    from: z.string().optional().describe("Start: -7d, -24h, -30m, now or an ISO date (default: 24 h before `to`)"),
    to: z.string().optional().describe("End (default now)"),
    limit: z.number().int().min(1).max(1000).default(100).describe("Max rows returned"),
  },
  async (a) => obs(async () => O.formatRows(await O.query(a))),
);

server.tool(
  "telemetry_schema",
  "OpenObserve: list the streams of a type, or one stream's fields and types.",
  {
    backend: backendArg,
    type: z.enum(["logs", "metrics", "traces"]).default("logs"),
    stream: z.string().optional().describe("A stream name for its fields; omit to list streams"),
  },
  async ({ backend, type, stream }) => obs(() => O.schema(backend, type, stream)),
);

server.tool(
  "telemetry_config",
  "List, read, or create/update dashboards and alerts in OpenObserve or SigNoz (e.g. to copy a dashboard " +
    "the user built in one into the other). put creates one, or updates the one with the same title. " +
    "Deleting isn't possible here: tell the user which one to delete in the UI.",
  {
    backend: backendArg,
    kind: z.enum(["dashboard", "alert"]),
    action: z.enum(["list", "get", "put"]),
    id: z.string().optional().describe("For get: the id from list, or the dashboard's link from the UI"),
    definition: z.string().optional().describe("For put: the JSON definition as the backend stores it " +
      "(OpenObserve dashboard: the v8 object with title and tabs; SigNoz: its dashboard data or rule)"),
    definition_file: z.string().optional().describe("For put, instead of definition: absolute path of a .json " +
      "file with it (e.g. a generated dashboard), so large definitions don't pass through the conversation"),
  },
  async ({ backend, kind, action, id, definition, definition_file }) => obs(async () => {
    if (action === "list") {
      const items = await O.list(backend, kind);
      return items.length ? items.map((i) => `${i.id}\t${i.title}${i.extra ? `\t(${i.extra})` : ""}`).join("\n") : `No ${kind}s.`;
    }
    if (action === "get") {
      if (!id) throw new O.ObsError("get needs an id (from list)");
      return JSON.stringify(await O.get(backend, kind, id), null, 1);
    }
    if (definition_file) {
      if (definition) throw new O.ObsError("give definition or definition_file, not both");
      definition = O.readDefinitionFile(definition_file);
    }
    if (!definition) throw new O.ObsError("put needs a definition (JSON) or a definition_file");
    let def: unknown;
    try { def = JSON.parse(definition); } catch (e) { throw new O.ObsError(`definition isn't valid JSON: ${e instanceof Error ? e.message : e}`); }
    if (!def || typeof def !== "object" || Array.isArray(def)) throw new O.ObsError("definition must be a JSON object");
    return O.put(backend, kind, def as Record<string, unknown>);
  }),
);

// ---------------------------------------------------------------------------
// Tool: docker_context_use_colima
// ---------------------------------------------------------------------------

server.tool(
  "docker_context_use_colima",
  "Switch Docker CLI to use the Colima context. Returns the shell command to run.",
  async () => {
    return {
      content: [{
        type: "text",
        text: "Run this command in the terminal:\n\ndocker context use colima\n\nThis ensures the Docker CLI targets the Colima runtime.",
      }],
    };
  },
);

// ---------------------------------------------------------------------------
// colima logs as `time=… level=info msg="…"`; keep just the messages
function colimaMsgs(s: string): string {
  return s.replace(/^.*?msg="(.*)"\s*$/gm, "  $1");
}

/** What agents must know about file-change events in containers (Colima's mountInotify). */
function inotifyNote(): string {
  const on = colimaMountInotify();
  if (on === false) {
    return "File watching: off (--mount-inotify=false). Files sync, but containers get no change events: " +
      "a watch or hot-reload mode inside a container must poll (e.g. CHOKIDAR_USEPOLLING=1, Vite server.watch.usePolling).";
  }
  if (on === true) {
    return "File watching: on (mountInotify: true). It watches all of ~ and costs dockerd CPU on every file change; " +
      "ask the user to restart Colima with costart_lite (turns it off) when hot-reload isn't needed.";
  }
  return "";
}

// ---------------------------------------------------------------------------
// Helper: run a CLI directly (PATH + Homebrew), output = stdout+stderr
// ---------------------------------------------------------------------------

async function cmd(bin: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { timeout: 10_000, env: cliEnv() });
    return { ok: true, out: (stdout + stderr).trim() };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string };
    return { ok: false, out: `${e.stdout ?? ""}${e.stderr ?? ""}`.trim() };
  }
}

return server;
} // buildServer

// ---------------------------------------------------------------------------
// Start: stdio (default, one process per client) or --http (one shared
// local server, http.ts). Docs/AgentComponents.md, "toolshelf as one local server".
// ---------------------------------------------------------------------------

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--bridge")) {
    const { runBridge, bridgeOptionsFrom } = await import("./bridge.js");
    await runBridge(bridgeOptionsFrom(argv));
    return;
  }
  if (argv.includes("--http")) {
    const { serveHttp, httpOptionsFrom } = await import("./http.js");
    await serveHttp(buildServer, httpOptionsFrom(argv));
    return;
  }
  const server = buildServer();
  const transport = new StdioServerTransport();
  // Label telemetry with the client (claude-code, codex-mcp-client, cursor …)
  server.server.oninitialized = () => {
    const c = server.server.getClientVersion();
    setClient(c?.name, c?.version);
  };
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});

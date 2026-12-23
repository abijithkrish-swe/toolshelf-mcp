import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// ---------------------------------------------------------------------------
// The launchd agent that keeps the shared --http server running
// (~/Library/LaunchAgents/com.toolshelf.mcp.a.plist and .b.plist: two agents
// take turns, see install.sh). install.sh --http renders
// launchd/com.toolshelf.mcp.plist.in with this file, once per agent:
//
//   node dist/launchd.js --label L --template F --node N --server S --components C --manifest M
//
// prints the plist on stdout. Pure functions, so tests check the rendering
// without touching launchd.
//
// The environment is toolshelf's own, fixed at install time: proxy, telemetry
// endpoint and paths come from the shell that runs install.sh, never from the
// app that calls the server. PATH is a fixed baseline; `run` builds each tool's
// PATH from the manifest anyway.
// Docs/AgentComponents.md, "toolshelf as one local server".
// ---------------------------------------------------------------------------

export const LABEL = "com.toolshelf.mcp";
export const BASE_PATH = "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin";
/** Extra seconds launchd waits after the drain time before SIGKILL. */
const EXIT_MARGIN_SEC = 60;

/** The two agents that take turns (install.sh, "Two agents take turns"). */
export const SLOT_LABELS = [`${LABEL}.a`, `${LABEL}.b`];

export interface PlistInput {
  /** com.toolshelf.mcp.a or .b; default .a. */
  label?: string;
  node: string;
  server: string;
  home: string;
  components: string;
  manifest: string;
  /** The install-time environment to take proxy, telemetry and XDG values from. */
  env: Record<string, string | undefined>;
}

export interface PlistValues {
  label: string;
  node: string;
  server: string;
  log: string;
  exitTimeout: number;
  environment: Record<string, string>;
}

const xmlEscape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Drain time from the environment: the server's default (900 s) when unset or bad. */
export function drainSec(env: Record<string, string | undefined>): number {
  const n = Number(env.TOOLSHELF_HTTP_DRAIN_SEC);
  return Number.isInteger(n) && n > 0 ? n : 900;
}

/** What goes into the plist, from install.sh's paths and environment. */
export function plistValues(i: PlistInput): PlistValues {
  const e = i.env;
  const set = (v: string | undefined) => (v && v.trim() ? v : undefined);
  const environment: Record<string, string> = { HOME: i.home, PATH: BASE_PATH };
  const add = (k: string, v: string | undefined) => {
    if (set(v)) environment[k] = v as string;
  };
  // Only when not the server's defaults: fewer places for paths to drift.
  if (i.components !== join(i.home, "Components")) add("COMPONENTS", i.components);
  if (i.manifest !== join(i.home, ".config", "components", "components.conf")) add("COMPONENTS_MANIFEST", i.manifest);
  for (const [k, def] of [["XDG_CONFIG_HOME", ".config"], ["XDG_CACHE_HOME", ".cache"], ["XDG_STATE_HOME", ".local/state"]]) {
    if (set(e[k]) && e[k] !== join(i.home, def)) add(k, e[k]);
  }
  for (const k of ["TOOLSHELF_PROXY", "https_proxy", "http_proxy", "no_proxy", "TOOLSHELF_OTLP_ENDPOINT", "TOOLSHELF_HTTP_PORT", "TOOLSHELF_HTTP_DRAIN_SEC"]) {
    add(k, e[k]);
  }
  const state = set(e.XDG_STATE_HOME) ?? join(i.home, ".local", "state");
  return {
    label: i.label ?? SLOT_LABELS[0],
    node: i.node,
    server: i.server,
    log: join(state, "toolshelf", "http.log"),
    exitTimeout: drainSec(e) + EXIT_MARGIN_SEC,
    environment,
  };
}

/** Fill the template. Every value is XML-escaped. */
export function renderPlist(template: string, v: PlistValues): string {
  const envXml = Object.keys(v.environment)
    .sort()
    .map((k) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v.environment[k])}</string>`)
    .join("\n");
  const subs: Record<string, string> = {
    "@LABEL@": xmlEscape(v.label),
    "@NODE@": xmlEscape(v.node),
    "@SERVER@": xmlEscape(v.server),
    "@LOG@": xmlEscape(v.log),
    "@EXIT_TIMEOUT@": String(v.exitTimeout),
    "@ENVIRONMENT@": envXml,
  };
  const out = template.replace(/@[A-Z_]+@/g, (m) => {
    if (!(m in subs)) throw new Error(`unknown placeholder ${m} in the plist template`);
    return subs[m];
  });
  return out;
}

// --- CLI (install.sh) --------------------------------------------------------

function cli(argv: string[]): void {
  const val = (flag: string) => {
    const i = argv.indexOf(flag);
    const v = i >= 0 ? argv[i + 1] : undefined;
    if (!v) throw new Error(`launchd.js: ${flag} is required`);
    return v;
  };
  const template = readFileSync(val("--template"), "utf-8");
  const li = argv.indexOf("--label");
  const label = li >= 0 ? argv[li + 1] : SLOT_LABELS[0];
  if (!SLOT_LABELS.includes(label)) throw new Error(`launchd.js: --label must be one of ${SLOT_LABELS.join(", ")}`);
  const values = plistValues({
    label,
    node: val("--node"),
    server: val("--server"),
    components: val("--components"),
    manifest: val("--manifest"),
    home: process.env.HOME ?? "",
    env: process.env,
  });
  if (!values.environment.HOME) throw new Error("launchd.js: HOME is not set");
  process.stdout.write(renderPlist(template, values));
}

const self = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : "";
if (import.meta.url === self) {
  try {
    cli(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

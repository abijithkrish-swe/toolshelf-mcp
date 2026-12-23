import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// XDG locations used by the server (env overrides first, then XDG, then default)
// ---------------------------------------------------------------------------

const HOME = homedir();

const xdg = (name: string, fallback: string) => process.env[name] || join(HOME, fallback);

export const XDG_CONFIG_HOME = xdg("XDG_CONFIG_HOME", ".config");
export const XDG_CACHE_HOME = xdg("XDG_CACHE_HOME", ".cache");
export const XDG_STATE_HOME = xdg("XDG_STATE_HOME", ".local/state");

/** Commands agents must never run (shared with the Claude Code hook). */
export const BLOCKLIST_PATH =
  process.env.TOOLSHELF_BLOCKLIST || join(XDG_CONFIG_HOME, "agents", "blocklist.txt");

/** Guide/bouncer mode, written only by the user's `toolshelf_mode` (zsh). Read when used. */
export function modePath(): string {
  return process.env.TOOLSHELF_MODE_FILE || join(process.env.XDG_CONFIG_HOME || join(HOME, ".config"), "agents", "mode");
}

/** The agent rules (dotfiles DotFiles/config/agents/AGENTS.md), sent as server instructions. */
export const AGENTS_MD_PATH =
  process.env.TOOLSHELF_AGENTS_MD || join(XDG_CONFIG_HOME, "agents", "AGENTS.md");

/** Sandbox-only caches (m2, gradle, npm, cargo, go) — never the user's own. */
export const CACHE_ROOT = process.env.TOOLSHELF_CACHE || join(XDG_CACHE_HOME, "toolshelf");

/** Run logs, generated sandbox profiles, component requests. */
export const STATE_ROOT = process.env.TOOLSHELF_STATE || join(XDG_STATE_HOME, "toolshelf");

export const REQUESTS_PATH = join(STATE_ROOT, "requests.jsonl");

/**
 * Colima's home, for the colima_* tools. Apps start this server without the
 * user's shell variables, so a COLIMA_HOME set in zsh (e.g. ~/.config/colima)
 * is missing here. colima then looks in ~/.colima and reports "not running"
 * for a running VM. Use the XDG location when it holds the `default` profile
 * and ~/.colima doesn't. (A bare ~/.colima/_lima appears as soon as colima
 * runs once without COLIMA_HOME, so "~/.colima exists" proves nothing.)
 * Read when called, so tests can change the env.
 */
/**
 * Colima's `mountInotify` (file-change events passed into containers), from
 * the default profile's colima.yaml. undefined when there's no config.
 */
export function colimaMountInotify(): boolean | undefined {
  const home = process.env.HOME || homedir();
  const dir = colimaHome() ?? join(home, ".colima");
  try {
    const m = /^mountInotify:\s*(true|false)\s*$/m.exec(readFileSync(join(dir, "default", "colima.yaml"), "utf-8"));
    return m ? m[1] === "true" : undefined;
  } catch {
    return undefined;
  }
}

export function colimaHome(): string | undefined {
  if (process.env.COLIMA_HOME) return process.env.COLIMA_HOME;
  const home = process.env.HOME || homedir();
  const xdgColima = join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "colima");
  return existsSync(join(xdgColima, "default")) && !existsSync(join(home, ".colima", "default"))
    ? xdgColima
    : undefined;
}

/**
 * The docker CLI's config folder, for the same reason: zsh exports
 * DOCKER_CONFIG=~/.config/docker, which holds `currentContext: colima`.
 * Without it the CLI reads ~/.docker, falls back to the default context
 * (/var/run/docker.sock) and `docker info` fails although Colima runs.
 * Codex starts MCP servers with only a few variables, so this happened there.
 */
export function dockerConfig(): string | undefined {
  if (process.env.DOCKER_CONFIG) return process.env.DOCKER_CONFIG;
  const home = process.env.HOME || homedir();
  const xdgDocker = join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "docker");
  return existsSync(join(xdgDocker, "config.json")) && !existsSync(join(home, ".docker", "config.json"))
    ? xdgDocker
    : undefined;
}

/** process.env plus PATH (Homebrew), COLIMA_HOME and DOCKER_CONFIG when the app didn't pass them. */
export function cliEnv(): Record<string, string> {
  const PATH = [process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin"].filter(Boolean).join(":");
  const colima = colimaHome();
  const dockerCfg = dockerConfig();
  return {
    ...(process.env as Record<string, string>),
    PATH,
    ...(colima ? { COLIMA_HOME: colima } : {}),
    ...(dockerCfg ? { DOCKER_CONFIG: dockerCfg } : {}),
  };
}

export { HOME };

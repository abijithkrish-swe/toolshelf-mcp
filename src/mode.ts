import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HOME, modePath } from "./paths.js";

// ---------------------------------------------------------------------------
// Guard mode, shared with the dotfiles' guard.sh. ~/.config/agents/mode:
//   mode=guide          (anything else, or no file: bouncer)
//   until=<epoch secs>  (guide mode ends then; expired = bouncer)
//   project=<dir>       (repeatable; none = every project)
// In guide mode a blocklist rule that isn't [always] doesn't stop a run: the
// run goes ahead and is logged for the user's morning report. Agents can't
// write the file (~/.config/agents is denied to them) or run toolshelf_mode.
// ---------------------------------------------------------------------------

export interface Mode {
  guide: boolean;
  until?: number;
  projects: string[];
}

export function readMode(): Mode {
  let text: string;
  try {
    text = readFileSync(modePath(), "utf-8");
  } catch {
    return { guide: false, projects: [] };
  }
  const kv: Record<string, string> = {};
  const projects: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\w+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    if (m[1] === "project") projects.push(m[2].replace(/\/+$/, ""));
    else kv[m[1]] = m[2];
  }
  const until = /^\d+$/.test(kv.until ?? "") ? Number(kv.until) : undefined;
  const guide = kv.mode === "guide" && until !== undefined && until > Date.now() / 1000;
  return { guide, until, projects };
}

/** Is guide mode on for this cwd (~/… allowed)? */
export function guideActive(cwd: string, mode: Mode = readMode()): boolean {
  if (!mode.guide) return false;
  if (mode.projects.length === 0) return true;
  const dir = (cwd === "~" ? HOME : cwd.startsWith("~/") ? join(HOME, cwd.slice(2)) : cwd).replace(/\/+$/, "");
  return mode.projects.some((p) => dir === p || dir.startsWith(p + "/"));
}

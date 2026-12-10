import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BLOCKLIST_PATH, STATE_ROOT } from "./paths.js";

// ---------------------------------------------------------------------------
// Blocklist — commands agents must never run. Format per line:
//   <regex> ## [always] <reason>
// [always] (optional): enforced in guide mode too; other rules are only noted
// in guide mode (see mode.ts). A missing or invalid blocklist refuses every
// run (fail closed).
// ---------------------------------------------------------------------------

export interface BlockRule {
  pattern: RegExp;
  reason: string;
  line: number;
  /** "## [always] …": enforced in guide mode too */
  always: boolean;
}

export class BlocklistError extends Error {}

export function loadBlocklist(): BlockRule[] {
  if (!existsSync(BLOCKLIST_PATH)) {
    throw new BlocklistError(
      `Blocklist not found at ${BLOCKLIST_PATH}; refusing to run commands. ` +
        `Deploy dotfiles (install_copy.sh deploy) or set TOOLSHELF_BLOCKLIST.`,
    );
  }
  const rules: BlockRule[] = [];
  const errors: string[] = [];
  readFileSync(BLOCKLIST_PATH, "utf-8")
    .split("\n")
    .forEach((raw, i) => {
      const line = raw.trim();
      if (!line || line.startsWith("#")) return;
      const sep = line.indexOf(" ## ");
      const source = (sep >= 0 ? line.slice(0, sep) : line).trim();
      let reason = sep >= 0 ? line.slice(sep + 4).trim() : "blocked by policy";
      const always = reason.startsWith("[always]");
      if (always) reason = reason.slice("[always]".length).trim();
      try {
        rules.push({ pattern: new RegExp(source), reason, line: i + 1, always });
      } catch (err) {
        errors.push(`line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  if (errors.length) {
    throw new BlocklistError(`Invalid blocklist ${BLOCKLIST_PATH}:\n  ${errors.join("\n  ")}`);
  }
  return rules;
}

/**
 * The rule the command matches, or undefined. An [always] rule wins over an
 * earlier ordinary one, so guide mode can't let it through by accident.
 */
export function matchBlocklist(rules: BlockRule[], command: string): BlockRule | undefined {
  const hits = rules.filter((r) => r.pattern.test(command));
  return hits.find((r) => r.always) ?? hits[0];
}

/** Where blocked commands are logged, one JSON object per line (shared with guard.sh). */
export const BLOCKED_LOG = join(STATE_ROOT, "blocked.jsonl");

/**
 * Log a blocked `run`, same record shape as the Claude Code guard hook, for
 * toolshelf_report. In guide mode the run went ahead: guide=true,
 * action=allowed (the morning report lists these). Best effort: a logging
 * failure never changes the decision.
 */
export function recordBlocked(rule: BlockRule, command: string, cwd: string, allowedInGuide = false): void {
  try {
    mkdirSync(STATE_ROOT, { recursive: true });
    const rec = {
      ...(allowedInGuide ? { action: "allowed" } : {}),
      command: command.slice(0, 2000),
      cwd,
      ...(allowedInGuide ? { guide: true } : {}),
      match: command.match(rule.pattern)?.[0] ?? "",
      reason: rule.reason,
      source: "run",
      ts: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    };
    appendFileSync(BLOCKED_LOG, JSON.stringify(rec) + "\n");
  } catch {
    // ignore
  }
}

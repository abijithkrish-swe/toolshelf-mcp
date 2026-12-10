import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// "I'm out of date" notice. Every app starts its own toolshelf process and
// keeps it until reconnected, so after ./install.sh old processes go on with
// old code: a fixed bug comes back and looks like a new one (Cursor's Xcode
// build, 2026-12-11). Each reply checks whether this process's own file
// changed on disk since it started (install.sh swaps the install dir), and if
// so ends with a note telling the agent, and so the user, to reconnect.
// ---------------------------------------------------------------------------

/** A checker for one file: true once its mtime differs from when it was made. */
export function staleChecker(file: string): () => boolean {
  const mtime = (): number | undefined => {
    try {
      return statSync(file).mtimeMs;
    } catch {
      return undefined; // mid-swap or removed: not proof of a newer version
    }
  };
  const started = mtime();
  return () => {
    const now = mtime();
    return started !== undefined && now !== undefined && now !== started;
  };
}

const startedAt = new Date();
const isStale = staleChecker(fileURLToPath(new URL("./index.js", import.meta.url)));
let restartsItself = false;

/**
 * The shared --http server: install.sh restarts it once running calls end, and
 * clients reconnect on their own (stateless), so a reconnect wouldn't help.
 */
export function setRestartsItself(): void {
  restartsItself = true;
}

/** The note for a process whose install was replaced. */
export function staleText(httpServer: boolean, started: Date): string {
  if (httpServer) {
    return (
      `\n\n[toolshelf] A newer toolshelf was installed after this server started ` +
      `(${started.toLocaleString()}). The shared server restarts on the new version as soon as ` +
      `running calls finish; nothing to do.`
    );
  }
  return (
    `\n\n[toolshelf] A newer toolshelf was installed after this connection started ` +
    `(${started.toLocaleString()}). This reply came from the old version. Tell the user to ` +
    `reconnect toolshelf: /mcp in Claude Code, toggle it in Cursor's MCP settings, restart Codex.`
  );
}

/** The note to append to a reply, or "" while this process is current. */
export function staleNotice(): string {
  return isStale() ? staleText(restartsItself, startedAt) : "";
}

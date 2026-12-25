// Observability backends for agents: read telemetry, and read or write
// dashboard and alert definitions, in OpenObserve or SigNoz. Agents never
// hold a credential; toolshelf reads it from a file in ~/.config/toolshelf
// (hidden from runs by the sandbox, and from agents' own shells by the guard).
//
// What agents can do is limited by the endpoints called here, not by the
// key (OpenObserve's open-source edition has no roles):
//   query    SELECT through the search endpoint (OpenObserve: read-only by
//            design; SigNoz: ClickHouse SQL, so only one SELECT/WITH statement
//            without table functions that reach files or the network)
//   schema   stream / field names
//   list, get, put   dashboards and alerts (put = create, or update by title)
// Never: delete anything, change streams, retention, users or settings.
// Every call is logged to <state>/observability.jsonl (for toolshelf_report).
//
// Credentials (created by the user, never by agents):
//   ~/.config/toolshelf/openobserve-agents   "Basic base64(user:token)" (oo_setup --agent-token)
//   ~/.config/toolshelf/signoz-key           a SigNoz service-account API key
// URLs: TOOLSHELF_OO_URL (http://127.0.0.1:5080), TOOLSHELF_OO_ORG (default),
//       TOOLSHELF_SIGNOZ_URL (http://127.0.0.1:18080).

import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, relative } from "node:path";
import { STATE_ROOT, XDG_CONFIG_HOME } from "./paths.js";

export type Backend = "openobserve" | "signoz";
export type Kind = "dashboard" | "alert";
export type StreamType = "logs" | "metrics" | "traces";

export const MAX_ROWS = 1000;
const TIMEOUT_MS = 30_000;

function credFile(name: string): string {
  return join(process.env.TOOLSHELF_CRED_DIR || join(XDG_CONFIG_HOME, "toolshelf"), name);
}
const ooUrl = () => (process.env.TOOLSHELF_OO_URL || "http://127.0.0.1:5080").replace(/\/+$/, "");
const ooOrg = () => process.env.TOOLSHELF_OO_ORG || "default";
const szUrl = () => (process.env.TOOLSHELF_SIGNOZ_URL || "http://127.0.0.1:18080").replace(/\/+$/, "");

export class ObsError extends Error {}

const MAX_DEFINITION_BYTES = 4 * 1024 * 1024;

/**
 * A definition from a .json file under the home folder (e.g. a generated
 * dashboard), so large ones don't pass through the conversation. Never from
 * the folders that hold keys: what's read is sent to a backend, and a
 * dashboard can be read back.
 */
export function readDefinitionFile(path: string): string {
  if (!isAbsolute(path)) throw new ObsError("definition_file must be an absolute path");
  let real: string;
  try { real = realpathSync(path); } catch { throw new ObsError(`definition_file: no such file: ${path}`); }
  const home = realpathSync(homedir());
  const inside = (dir: string) => { const r = relative(dir, real); return r !== "" && !r.startsWith("..") && !isAbsolute(r); };
  const keyDirs = [join(XDG_CONFIG_HOME, "secrets"), join(XDG_CONFIG_HOME, "toolshelf"), join(homedir(), ".ssh"), dirname(credFile("x"))]
    .map((d) => { try { return realpathSync(d); } catch { return d; } });
  if (!inside(home)) throw new ObsError("definition_file must be inside your home folder");
  if (keyDirs.some(inside)) throw new ObsError("definition_file can't be in a folder that holds keys");
  if (extname(real).toLowerCase() !== ".json") throw new ObsError("definition_file must be a .json file");
  const st = statSync(real);
  if (!st.isFile()) throw new ObsError("definition_file isn't a regular file");
  if (st.size > MAX_DEFINITION_BYTES) throw new ObsError("definition_file is larger than 4 MB");
  return readFileSync(real, "utf-8");
}

function readCred(backend: Backend): string {
  const file = credFile(backend === "openobserve" ? "openobserve-agents" : "signoz-key");
  if (!existsSync(file)) {
    throw new ObsError(
      backend === "openobserve"
        ? `No OpenObserve key for agents (${file}). Ask the user to run: oo_setup --agent-token`
        : `No SigNoz key for agents (${file}). Ask the user to create a service-account key in SigNoz ` +
          `(Settings → Service accounts) and save it there (mode 600).`,
    );
  }
  const v = readFileSync(file, "utf-8").trim();
  if (!v) throw new ObsError(`${file} is empty`);
  return v;
}

function headers(backend: Backend): Record<string, string> {
  const c = readCred(backend);
  return backend === "openobserve"
    ? { Authorization: c, "Content-Type": "application/json" }
    : { "SIGNOZ-API-KEY": c, "Content-Type": "application/json" };
}

async function call(backend: Backend, method: string, url: string, body?: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: headers(backend),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof ObsError) throw err;
    throw new ObsError(`${backend} isn't answering at ${new URL(url).origin} (${err instanceof Error ? err.message : err})`);
  }
  const txt = await res.text();
  let data: unknown = txt;
  try { data = txt ? JSON.parse(txt) : null; } catch { /* keep text */ }
  if (!res.ok) {
    const msg = typeof data === "object" && data && "message" in data ? String((data as { message: unknown }).message)
      : typeof data === "object" && data && "error" in data ? JSON.stringify((data as { error: unknown }).error)
      : String(txt).slice(0, 300);
    throw new ObsError(`${backend} ${method} ${new URL(url).pathname}: HTTP ${res.status} ${msg}`);
  }
  return data;
}

// --- time ranges ---------------------------------------------------------------

/** "now", "-7d", "-24h", "-30m", or an ISO date/time → epoch ms. */
export function parseTime(s: string | undefined, fallbackMs: number, now = Date.now()): number {
  if (!s || s.trim() === "") return fallbackMs;
  const t = s.trim();
  if (t === "now") return now;
  const rel = /^-(\d+)\s*([mhdw])$/.exec(t);
  if (rel) {
    const n = Number(rel[1]);
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[rel[2] as "m" | "h" | "d" | "w"];
    return now - n * unit;
  }
  const ms = Date.parse(t);
  if (Number.isNaN(ms)) throw new ObsError(`Unreadable time "${s}": use now, -7d, -24h, -30m or an ISO date`);
  return ms;
}

// --- SQL guard (SigNoz: ClickHouse) -----------------------------------------------

const CH_TABLE_FUNCS = /\b(url|urlCluster|s3|s3Cluster|gcs|azureBlobStorage|hdfs|file|remote|remoteSecure|cluster|clusterAllReplicas|mysql|postgresql|mongodb|redis|sqlite|jdbc|odbc|executable|input|deltaLake|iceberg|hudi)\s*\(/i;

/** One read-only statement, or the reason it isn't. */
export function checkSelect(sql: string): string | undefined {
  const s = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").trim().replace(/;\s*$/, "");
  if (!/^(select|with)\b/i.test(s)) return "only SELECT (or WITH … SELECT) queries are allowed";
  // Judge the statement without its string literals: a regex like '(&&|;)'
  // or a value like 'drop' is data, not SQL.
  const bare = s.replace(/'(?:[^'\\]|\\.)*'/g, "''");
  if (bare.includes(";")) return "only one statement is allowed";
  if (/\b(insert|alter|drop|truncate|delete|update|create|rename|attach|detach|optimize|grant|revoke|kill|system|set)\b\s/i.test(bare))
    return "the query contains a statement keyword that changes data or settings";
  if (CH_TABLE_FUNCS.test(s)) return "table functions that read files or the network aren't allowed";
  return undefined;
}

// --- audit log -----------------------------------------------------------------

function audit(entry: Record<string, unknown>): void {
  try {
    mkdirSync(STATE_ROOT, { recursive: true });
    appendFileSync(join(STATE_ROOT, "observability.jsonl"), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
  } catch { /* logging must never break a call */ }
}

async function logged<T>(entry: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  try {
    const r = await fn();
    audit({ ...entry, ok: true });
    return r;
  } catch (err) {
    audit({ ...entry, ok: false, error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
    throw err;
  }
}

// --- query ---------------------------------------------------------------------

export interface QueryArgs {
  backend: Backend;
  sql: string;
  from?: string;
  to?: string;
  type?: StreamType;
  limit?: number;
}

/** Rows (array of objects). */
export async function query(a: QueryArgs): Promise<Record<string, unknown>[]> {
  const now = Date.now();
  const end = parseTime(a.to, now, now);
  const start = parseTime(a.from, end - 86_400_000, now);
  if (start >= end) throw new ObsError("from must be before to");
  const limit = Math.min(Math.max(a.limit ?? 100, 1), MAX_ROWS);
  return logged({ backend: a.backend, action: "query", sql: a.sql.slice(0, 2000) }, async () => {
    if (a.backend === "openobserve") {
      const data = (await call("openobserve", "POST", `${ooUrl()}/api/${ooOrg()}/_search?type=${a.type ?? "logs"}`, {
        query: { sql: a.sql, start_time: start * 1000, end_time: end * 1000, from: 0, size: limit },
      })) as { hits?: Record<string, unknown>[] };
      return (data.hits ?? []).slice(0, limit);
    }
    const why = checkSelect(a.sql);
    if (why) throw new ObsError(`Refused: ${why}.`);
    const data = (await call("signoz", "POST", `${szUrl()}/api/v5/query_range`, {
      schemaVersion: "v1", start, end, requestType: "raw",
      compositeQuery: { queries: [{ type: "clickhouse_sql", spec: { name: "A", query: a.sql, disabled: false } }] },
    })) as { data?: { data?: { results?: { rows?: { data?: Record<string, unknown> }[] }[] } } };
    const rows = data.data?.data?.results?.[0]?.rows ?? [];
    return rows.map((r) => r.data ?? (r as Record<string, unknown>)).slice(0, limit);
  });
}

// --- schema --------------------------------------------------------------------

/** Streams of a type, or one stream's fields. OpenObserve only. */
export async function schema(backend: Backend, type: StreamType = "logs", stream?: string): Promise<string> {
  if (backend !== "openobserve") {
    throw new ObsError("schema is for OpenObserve. For SigNoz, query system.columns or the attribute maps with telemetry_query.");
  }
  return logged({ backend, action: "schema", type, stream }, async () => {
    if (!stream) {
      const d = (await call(backend, "GET", `${ooUrl()}/api/${ooOrg()}/streams?type=${type}`)) as {
        list?: { name: string; stats?: { doc_num?: number; doc_time_min?: number; doc_time_max?: number } }[];
      };
      const list = d.list ?? [];
      if (!list.length) return `No ${type} streams.`;
      return list.map((s) => `${s.name}${s.stats?.doc_num !== undefined ? `  (${s.stats.doc_num} records)` : ""}`).sort().join("\n");
    }
    const d = (await call(backend, "GET", `${ooUrl()}/api/${ooOrg()}/streams/${encodeURIComponent(stream)}/schema?type=${type}`)) as {
      schema?: { name: string; type: string }[];
    };
    const fields = d.schema ?? [];
    if (!fields.length) return `${stream}: no fields (no data yet, or no such ${type} stream).`;
    return fields.map((f) => `${f.name}  ${f.type}`).join("\n");
  });
}

// --- dashboards and alerts -------------------------------------------------------

interface Item { id: string; title: string; extra?: string }

/** A SigNoz list reply: { data: [...] }, { data: { dashboards|items|list: [...] } } or [...]. */
function szRows(d: unknown): Record<string, unknown>[] {
  const pick = (v: unknown): Record<string, unknown>[] | undefined => (Array.isArray(v) ? (v as Record<string, unknown>[]) : undefined);
  const o = (d ?? {}) as Record<string, unknown>;
  const data = (o.data ?? {}) as Record<string, unknown>;
  return pick(d) ?? pick(o.data) ?? pick(data.dashboards) ?? pick(data.items) ?? pick(data.list) ?? pick(o.dashboards) ?? [];
}

/** A dashboard id, or a SigNoz/OpenObserve UI link containing one. */
export function idFrom(s: string): string {
  const t = s.trim();
  const m = /\/dashboards?\/([A-Za-z0-9-]{6,})/.exec(t) ?? /[?&]dashboard=([A-Za-z0-9-]{6,})/.exec(t);
  return m ? m[1] : t;
}

/** OpenObserve wraps a dashboard as { v8: {...}, version, hash }. */
function ooDash(d: Record<string, unknown>): { body: Record<string, unknown>; hash?: string } {
  const v = typeof d.version === "number" ? d.version : 8;
  const body = (d[`v${v}`] ?? d.v8 ?? d) as Record<string, unknown>;
  return { body, hash: typeof d.hash === "string" ? d.hash : undefined };
}

export async function list(backend: Backend, kind: Kind): Promise<Item[]> {
  return logged({ backend, action: "list", kind }, async () => {
    if (backend === "openobserve") {
      if (kind === "dashboard") {
        const d = (await call(backend, "GET", `${ooUrl()}/api/${ooOrg()}/dashboards`)) as { dashboards?: Record<string, unknown>[] };
        return (d.dashboards ?? []).map((x) => {
          const { body } = ooDash(x);
          return { id: String(body.dashboardId ?? ""), title: String(body.title ?? "") };
        });
      }
      const d = (await call(backend, "GET", `${ooUrl()}/api/v2/${ooOrg()}/alerts`)) as { list?: Record<string, unknown>[] };
      return (d.list ?? []).map((x) => ({ id: String(x.alert_id ?? x.id ?? ""), title: String(x.name ?? ""), extra: x.enabled === false ? "disabled" : undefined }));
    }
    if (kind === "dashboard") {
      // SigNoz 0.149 keeps dashboards on /api/v2 (its UI reads, creates and
      // saves there); v1 answers with an empty list. The list's shape isn't
      // documented, so read the common ones.
      let rows: Record<string, unknown>[] = [];
      for (const path of ["/api/v2/dashboards", "/api/v1/dashboards"]) {
        try {
          rows = szRows(await call(backend, "GET", `${szUrl()}${path}`));
        } catch (err) {
          if (err instanceof ObsError && /HTTP (404|405)/.test(err.message)) continue;
          throw err;
        }
        if (rows.length) break;
      }
      return rows.map((x) => {
        const inner = (x.data ?? x.spec ?? {}) as Record<string, unknown>;
        return { id: String(x.id ?? x.uuid ?? ""), title: String(inner.title ?? (inner.display as Record<string, unknown> | undefined)?.name ?? x.title ?? x.name ?? "") };
      });
    }
    const d = (await call(backend, "GET", `${szUrl()}/api/v1/rules`)) as { data?: { rules?: Record<string, unknown>[] } };
    return (d.data?.rules ?? []).map((x) => ({ id: String(x.id ?? ""), title: String(x.alert ?? x.name ?? ""), extra: x.disabled ? "disabled" : undefined }));
  });
}

/** The definition, as the backend stores it (OpenObserve dashboards: the inner v8 object). */
export async function get(backend: Backend, kind: Kind, idOrLink: string): Promise<unknown> {
  const id = idFrom(idOrLink);
  return logged({ backend, action: "get", kind, id }, async () => {
    if (backend === "openobserve") {
      if (kind === "dashboard") return ooDash((await call(backend, "GET", `${ooUrl()}/api/${ooOrg()}/dashboards/${encodeURIComponent(id)}`)) as Record<string, unknown>).body;
      return call(backend, "GET", `${ooUrl()}/api/v2/${ooOrg()}/alerts/${encodeURIComponent(id)}`);
    }
    const d = (await call(backend, "GET", kind === "dashboard"
      ? `${szUrl()}/api/v2/dashboards/${encodeURIComponent(id)}`
      : `${szUrl()}/api/v1/rules/${encodeURIComponent(id)}`)) as { data?: unknown };
    return d.data ?? d;
  });
}

function titleOf(backend: Backend, kind: Kind, def: Record<string, unknown>): string {
  const t = kind === "dashboard" ? def.title : backend === "signoz" ? (def.alert ?? def.name) : def.name;
  if (typeof t !== "string" || !t.trim()) {
    throw new ObsError(`The ${kind} needs a ${kind === "dashboard" ? "title" : backend === "signoz" ? "alert (name)" : "name"}`);
  }
  return t;
}

/** Create, or update the one with the same title. Returns what happened. */
export async function put(backend: Backend, kind: Kind, def: Record<string, unknown>): Promise<string> {
  const title = titleOf(backend, kind, def);
  return logged({ backend, action: "put", kind, title }, async () => {
    const same = (await list(backend, kind)).filter((i) => i.title === title);
    if (same.length > 1) throw new ObsError(`${same.length} ${kind}s are titled "${title}"; ask the user which to keep`);
    const id = same[0]?.id;
    if (backend === "openobserve") {
      if (kind === "dashboard") {
        if (!id) {
          await call(backend, "POST", `${ooUrl()}/api/${ooOrg()}/dashboards?folder=default`, { version: 8, ...def });
          return `created dashboard "${title}"`;
        }
        const cur = ooDash((await call(backend, "GET", `${ooUrl()}/api/${ooOrg()}/dashboards/${encodeURIComponent(id)}`)) as Record<string, unknown>);
        await call(backend, "PUT", `${ooUrl()}/api/${ooOrg()}/dashboards/${encodeURIComponent(id)}?folder=default${cur.hash ? `&hash=${encodeURIComponent(cur.hash)}` : ""}`,
          { version: 8, ...def, dashboardId: id });
        return `updated dashboard "${title}" (${id})`;
      }
      if (!id) {
        await call(backend, "POST", `${ooUrl()}/api/v2/${ooOrg()}/alerts?folder=default`, def);
        return `created alert "${title}"`;
      }
      await call(backend, "PUT", `${ooUrl()}/api/v2/${ooOrg()}/alerts/${encodeURIComponent(id)}`, { ...def, id });
      return `updated alert "${title}" (${id})`;
    }
    if (kind === "dashboard") {
      if (!id) { await call(backend, "POST", `${szUrl()}/api/v2/dashboards`, def); return `created dashboard "${title}"`; }
      await call(backend, "PUT", `${szUrl()}/api/v2/dashboards/${encodeURIComponent(id)}`, def);
      return `updated dashboard "${title}" (${id})`;
    }
    if (!id) { await call(backend, "POST", `${szUrl()}/api/v2/rules`, def); return `created alert "${title}"`; }
    await call(backend, "PUT", `${szUrl()}/api/v2/rules/${encodeURIComponent(id)}`, def);
    return `updated alert "${title}" (${id})`;
  });
}

/** Rows as a compact table for the agent (TSV, values cut at 200 chars). */
export function formatRows(rows: Record<string, unknown>[], maxBytes = 24_000): string {
  if (!rows.length) return "(no rows)";
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const cell = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v))
    .replace(/[\t\n]/g, " ").slice(0, 200);
  const lines = [cols.join("\t")];
  let size = lines[0].length;
  for (const r of rows) {
    const l = cols.map((c) => cell(r[c])).join("\t");
    size += l.length + 1;
    if (size > maxBytes) { lines.push(`… ${rows.length - lines.length + 1} more rows cut (lower limit or select fewer columns)`); break; }
    lines.push(l);
  }
  return lines.join("\n");
}

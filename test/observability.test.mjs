// telemetry_* tools (observability.ts). A fake OpenObserve and SigNoz on
// local ports check the requests sent; if the openobserve binary is on PATH
// (toolshelf run with tools {"openobserve": ""}), the real one is used too.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DIST, setupHome } from "./helpers.mjs";

const { home, cleanup } = setupHome();
after(cleanup);
const credDir = join(home, ".config", "toolshelf");
mkdirSync(credDir, { recursive: true });
process.env.TOOLSHELF_CRED_DIR = credDir;
const O = await import(`${DIST}/observability.js`);

// --- fake backends ---------------------------------------------------------------
const seen = [];
let dashboards = [];   // OpenObserve: { v8, version, hash }
let rules = [];        // SigNoz
const fake = createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const url = new URL(req.url, "http://x");
  seen.push({ method: req.method, path: url.pathname, search: url.search, auth: req.headers.authorization, key: req.headers["signoz-api-key"], body: body ? JSON.parse(body) : undefined });
  const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  const p = url.pathname;
  if (p === "/api/default/_search") return send(200, { hits: [{ agent: "claude", n: 3 }, { agent: "codex", n: 1 }] });
  if (p === "/api/default/streams") return send(200, { list: [{ name: "codex", stats: { doc_num: 4 } }, { name: "claude", stats: { doc_num: 9 } }] });
  if (p === "/api/default/streams/claude/schema") return send(200, { schema: [{ name: "_timestamp", type: "Int64" }, { name: "cost_usd", type: "Float64" }] });
  if (p === "/api/default/dashboards" && req.method === "GET") return send(200, { dashboards });
  if (p === "/api/default/dashboards" && req.method === "POST") {
    const b = JSON.parse(body); const id = String(dashboards.length + 1);
    dashboards.push({ version: 8, hash: "h" + id, v8: { ...b, dashboardId: id } }); return send(200, dashboards.at(-1));
  }
  const m = /^\/api\/default\/dashboards\/(\w+)$/.exec(p);
  if (m && req.method === "GET") { const d = dashboards.find((x) => x.v8.dashboardId === m[1]); return d ? send(200, d) : send(404, { message: "no" }); }
  if (m && req.method === "PUT") {
    const d = dashboards.find((x) => x.v8.dashboardId === m[1]);
    if (url.searchParams.get("hash") !== d.hash) return send(409, { message: "conflict" });
    d.v8 = JSON.parse(body); d.hash += "'"; return send(200, d);
  }
  if (p === "/api/v2/dashboards" && req.method === "GET") return send(200, { status: "success", data: { dashboards: [{ id: "d-123456", data: { title: "AI usage" } }] } });
  if (p === "/api/v2/dashboards/d-123456") return send(200, { status: "success", data: { id: "d-123456", data: { title: "AI usage", widgets: [] } } });
  if (p === "/api/v1/dashboards") return send(200, { status: "success", data: [] });
  if (p === "/api/v1/rules") return send(200, { data: { rules } });
  if (p === "/api/v2/rules" && req.method === "POST") { rules.push({ id: "r1", ...JSON.parse(body) }); return send(200, { data: rules.at(-1) }); }
  if (p === "/api/v5/query_range") return send(200, { data: { data: { results: [{ rows: [{ data: { day: "2026-12-25", cost: 1.5 } }] }] } } });
  if (p === "/api/default/fail") return send(500, { message: "boom" });
  send(404, { message: `no route ${req.method} ${p}` });
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${fake.address().port}`;
process.env.TOOLSHELF_OO_URL = base;
process.env.TOOLSHELF_SIGNOZ_URL = base;
after(() => fake.close());
const last = () => seen.at(-1);

// --- pure helpers ------------------------------------------------------------------
test("parseTime: relative, now, ISO, fallback, garbage", () => {
  const now = Date.UTC(2026, 11, 25, 12);
  assert.equal(O.parseTime("now", 0, now), now);
  assert.equal(O.parseTime("-7d", 0, now), now - 7 * 86_400_000);
  assert.equal(O.parseTime("-30m", 0, now), now - 1_800_000);
  assert.equal(O.parseTime("2026-12-01T00:00:00Z", 0, now), Date.UTC(2026, 11, 1));
  assert.equal(O.parseTime(undefined, 42, now), 42);
  assert.throws(() => O.parseTime("yesterday-ish", 0, now), /Unreadable time/);
});

test("checkSelect: SELECT/WITH pass; writes, several statements, table functions refused", () => {
  assert.equal(O.checkSelect("SELECT 1"), undefined);
  assert.equal(O.checkSelect("  with a as (select 1) select * from a;"), undefined);
  assert.equal(O.checkSelect("SELECT 'insert into x' AS s"), undefined, "keywords inside strings are fine");
  assert.equal(O.checkSelect("SELECT replaceRegexpOne(c, '^(\\\\s*cd\\\\s+\\\\S+\\\\s*(&&|;)\\\\s*)+', '') FROM t"), undefined, "a ; inside a string is fine");
  assert.match(O.checkSelect("SELECT ';'; DROP TABLE x"), /one statement/);
  assert.equal(O.checkSelect("-- note\nSELECT count() FROM signoz_logs.distributed_logs_v2"), undefined);
  assert.match(O.checkSelect("DROP TABLE x"), /only SELECT/);
  assert.match(O.checkSelect("SELECT 1; DROP TABLE x"), /one statement/);
  assert.match(O.checkSelect("WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x"), /changes data/);
  assert.match(O.checkSelect("SELECT * FROM url('http://evil/x', CSV)"), /table functions/);
  assert.match(O.checkSelect("SELECT * FROM file('/etc/passwd')"), /table functions/);
});

test("formatRows: TSV with a header, union of columns, cut when large", () => {
  assert.equal(O.formatRows([]), "(no rows)");
  assert.equal(O.formatRows([{ a: 1 }, { a: 2, b: "x\ty" }]), "a\tb\n1\t\n2\tx y");
  const big = Array.from({ length: 500 }, (_, i) => ({ i, s: "z".repeat(100) }));
  assert.match(O.formatRows(big, 2000), /more rows cut/);
});

// --- credentials ---------------------------------------------------------------------
test("no key file: a clear message naming the user's command; nothing sent", async () => {
  const before = seen.length;
  await assert.rejects(O.query({ backend: "openobserve", sql: "SELECT 1" }), /oo_setup --agent-token/);
  await assert.rejects(O.list("signoz", "dashboard"), /service-account key in SigNoz/);
  assert.equal(seen.length, before);
});

test("keys are sent as each backend expects", async () => {
  writeFileSync(join(credDir, "openobserve-agents"), "Basic dGVzdDp0b2tlbg==\n", { mode: 0o600 });
  writeFileSync(join(credDir, "signoz-key"), "sz-key-123\n", { mode: 0o600 });
  await O.query({ backend: "openobserve", sql: "SELECT 1" });
  assert.equal(last().auth, "Basic dGVzdDp0b2tlbg==");
  await O.list("signoz", "alert");
  assert.equal(last().key, "sz-key-123");
});

// --- query ---------------------------------------------------------------------------
test("OpenObserve query: search endpoint, type, µs time range, limit", async () => {
  const rows = await O.query({ backend: "openobserve", sql: 'SELECT agent, count(*) AS n FROM "claude"', type: "metrics", from: "2026-12-01T00:00:00Z", to: "2026-12-02T00:00:00Z", limit: 1 });
  assert.deepEqual(rows, [{ agent: "claude", n: 3 }]);
  assert.equal(last().path, "/api/default/_search");
  assert.equal(last().search, "?type=metrics");
  assert.equal(last().body.query.start_time, Date.UTC(2026, 11, 1) * 1000);
  assert.equal(last().body.query.end_time, Date.UTC(2026, 11, 2) * 1000);
  assert.equal(last().body.query.size, 1);
});

test("SigNoz query: clickhouse_sql through query_range; a write is refused before sending", async () => {
  const rows = await O.query({ backend: "signoz", sql: "SELECT toDate(now()) AS day, 1.5 AS cost" });
  assert.deepEqual(rows, [{ day: "2026-12-25", cost: 1.5 }]);
  assert.equal(last().body.compositeQuery.queries[0].type, "clickhouse_sql");
  const n = seen.length;
  await assert.rejects(O.query({ backend: "signoz", sql: "ALTER TABLE x DELETE WHERE 1" }), /Refused/);
  assert.equal(seen.length, n);
});

test("from after to is refused", async () => {
  await assert.rejects(O.query({ backend: "openobserve", sql: "SELECT 1", from: "now", to: "-1d" }), /before/);
});

// --- schema --------------------------------------------------------------------------
test("schema: stream list (sorted, with counts) and one stream's fields", async () => {
  assert.equal(await O.schema("openobserve", "logs"), "claude  (9 records)\ncodex  (4 records)");
  assert.equal(await O.schema("openobserve", "logs", "claude"), "_timestamp  Int64\ncost_usd  Float64");
  await assert.rejects(O.schema("signoz"), /for OpenObserve/);
});

// --- dashboards and alerts -------------------------------------------------------------
test("put dashboard: creates, then updates the same title with the current hash", async () => {
  dashboards = [];
  assert.match(await O.put("openobserve", "dashboard", { title: "AI usage", tabs: [] }), /created/);
  assert.equal(last().body.version, 8);
  assert.match(await O.put("openobserve", "dashboard", { title: "AI usage", tabs: [{ tabId: "t" }] }), /updated .*\(1\)/);
  assert.equal(last().method, "PUT");
  assert.equal(new URLSearchParams(last().search).get("hash"), "h1");
  assert.equal(dashboards.length, 1);
  assert.deepEqual(dashboards[0].v8.tabs, [{ tabId: "t" }]);
  assert.deepEqual(await O.list("openobserve", "dashboard"), [{ id: "1", title: "AI usage" }]);
  assert.equal((await O.get("openobserve", "dashboard", "1")).title, "AI usage");
});

test("put refuses a missing title and duplicate titles", async () => {
  await assert.rejects(O.put("openobserve", "dashboard", { tabs: [] }), /needs a title/);
  dashboards.push({ version: 8, hash: "x", v8: { title: "AI usage", dashboardId: "9" } });
  await assert.rejects(O.put("openobserve", "dashboard", { title: "AI usage" }), /2 dashboards are titled/);
  dashboards = [];
});

test("SigNoz dashboards: listed and read on /api/v2; a UI link works as the id", async () => {
  assert.deepEqual(await O.list("signoz", "dashboard"), [{ id: "d-123456", title: "AI usage" }]);
  const d = await O.get("signoz", "dashboard", "http://localhost:18080/dashboard/d-123456?relativeTime=1h");
  assert.equal(last().path, "/api/v2/dashboards/d-123456");
  assert.equal(d.data.title, "AI usage");
});

test("readDefinitionFile: a .json under home; never key folders, other types or outside home", () => {
  const dir = mkdtempSync(join(homedir(), ".ts-def-test-"));
  try {
    const ok = join(dir, "dash.json");
    writeFileSync(ok, '{"title":"x"}');
    assert.equal(O.readDefinitionFile(ok), '{"title":"x"}');
    assert.throws(() => O.readDefinitionFile("dash.json"), /absolute/);
    writeFileSync(join(dir, "dash.txt"), "{}");
    assert.throws(() => O.readDefinitionFile(join(dir, "dash.txt")), /\.json/);
    assert.throws(() => O.readDefinitionFile(join(dir, "missing.json")), /no such file/);
    const outside = join(tmpdir(), `ts-def-${process.pid}.json`);
    writeFileSync(outside, "{}");
    try { assert.throws(() => O.readDefinitionFile(outside), /home folder/); } finally { rmSync(outside, { force: true }); }
    // a link from home into the key folder is followed and refused
    const credDir = process.env.TOOLSHELF_CRED_DIR;
    mkdirSync(credDir, { recursive: true });
    writeFileSync(join(credDir, "k.json"), "{}");
    symlinkSync(join(credDir, "k.json"), join(dir, "link.json"));
    assert.throws(() => O.readDefinitionFile(join(dir, "link.json")), /holds keys|home folder/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("idFrom: links from either UI, or a bare id", () => {
  assert.equal(O.idFrom("http://localhost:18080/dashboard/019b-abcd-ef01"), "019b-abcd-ef01");
  assert.equal(O.idFrom("http://localhost:5080/web/dashboards/view?org_identifier=default&dashboard=7542224844390137856"), "7542224844390137856");
  assert.equal(O.idFrom(" 7542224844390137856 "), "7542224844390137856");
});

test("SigNoz alert put uses v2 rules and the alert name", async () => {
  rules = [];
  assert.match(await O.put("signoz", "alert", { alert: "Daily cost", ruleType: "threshold_rule" }), /created alert "Daily cost"/);
  assert.equal(last().path, "/api/v2/rules");
});

test("HTTP errors come back readable", async () => {
  process.env.TOOLSHELF_OO_ORG = "fail";
  await assert.rejects(O.list("openobserve", "dashboard"), /HTTP 404/);
  delete process.env.TOOLSHELF_OO_ORG;
});

test("every call is logged to observability.jsonl, failures with the error", () => {
  const log = readFileSync(join(process.env.TOOLSHELF_STATE, "observability.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(log.some((e) => e.action === "query" && e.ok && e.sql.includes("SELECT")));
  assert.ok(log.some((e) => e.action === "put" && e.title === "AI usage" && e.ok));
  assert.ok(log.some((e) => e.ok === false && /Refused/.test(e.error)));
  assert.ok(!JSON.stringify(log).includes("dGVzdDp0b2tlbg"), "the key is never logged");
});

// --- the real OpenObserve, when available -------------------------------------------------
const ooBin = (process.env.PATH || "").split(":").map((d) => join(d, "openobserve")).find(existsSync);
test("real OpenObserve: schema, query, dashboard create + update", { skip: ooBin ? false : "openobserve not on PATH (run through toolshelf with tools openobserve)" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oo-"));
  const port = 26000 + Math.floor(Math.random() * 1000);
  const env = { ...process.env, ZO_DATA_DIR: dir, ZO_HTTP_ADDR: "127.0.0.1", ZO_GRPC_ADDR: "127.0.0.1", ZO_HTTP_PORT: String(port), ZO_GRPC_PORT: String(port + 1),
    ZO_ROOT_USER_EMAIL: "a@example.com", ZO_ROOT_USER_PASSWORD: "Test#Pass123", ZO_TELEMETRY: "false", ZO_MMDB_DISABLE_DOWNLOAD: "true", ZO_MODEL_PRICING_ENABLED: "false" };
  const p = spawn(ooBin, [], { cwd: dir, env, stdio: "ignore" });
  try {
    const url = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 60; i++) { try { if ((await fetch(`${url}/healthz`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 1000)); }
    const auth = "Basic " + Buffer.from("a@example.com:Test#Pass123").toString("base64");
    writeFileSync(join(credDir, "openobserve-agents"), auth);
    process.env.TOOLSHELF_OO_URL = url;
    const now = Date.now() * 1000;
    await fetch(`${url}/api/default/claude/_json`, { method: "POST", headers: { Authorization: auth, "Content-Type": "application/json" },
      body: JSON.stringify([{ _timestamp: now, event_name: "api_request", cost_usd: 0.5 }, { _timestamp: now, event_name: "api_request", cost_usd: 0.25 }]) });
    await new Promise((r) => setTimeout(r, 2000));
    assert.match(await O.schema("openobserve", "logs"), /claude/);
    assert.match(await O.schema("openobserve", "logs", "claude"), /cost_usd/);
    const rows = await O.query({ backend: "openobserve", sql: 'SELECT sum(cost_usd) AS c FROM "claude"', from: "-1h" });
    assert.equal(rows[0].c, 0.75);
    const dash = { title: "probe", description: "", tabs: [{ tabId: "default", name: "Default", panels: [] }], variables: { list: [] } };
    assert.match(await O.put("openobserve", "dashboard", dash), /created/);
    assert.match(await O.put("openobserve", "dashboard", { ...dash, description: "v2" }), /updated/);
    const items = await O.list("openobserve", "dashboard");
    assert.equal(items.filter((i) => i.title === "probe").length, 1);
    assert.equal((await O.get("openobserve", "dashboard", items[0].id)).description, "v2");
    assert.deepEqual(await O.list("openobserve", "alert"), []);
  } finally {
    p.kill(); process.env.TOOLSHELF_OO_URL = base;
    rmSync(dir, { recursive: true, force: true });
  }
});

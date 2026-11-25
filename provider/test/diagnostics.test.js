// Diagnostics, end to end: a real hub and a real backend over a socket. The
// provider can read a hub's logs only after the hub's owner sends them, and
// what is sent carries no business detail.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, stat, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openPglite } from "../src/db.js";
import { testDb } from "./db.js";
import { list as records } from "../src/records.js";
import { createTenants } from "../src/tenants.js";
import { createDiagnostics, KEEP_DAYS } from "../src/diagnostics.js";
import { createApp as createBackend } from "../src/app.js";
import { serve } from "../../shared/server.js";
import { openDb } from "../../hub/src/db.js";
import { Registry } from "../../hub/src/registry.js";
import { Auth } from "../../hub/src/auth.js";
import { Site } from "../../hub/src/site.js";
import { ProviderLink } from "../../hub/src/provider.js";
import { createApp as createHub } from "../../hub/src/app.js";
import { startLogbook, tail } from "../../hub/src/logbook.js";

const JSON_TYPE = { "content-type": "application/json" };
const OP = { "x-test-operator": "1", ...JSON_TYPE };
const PASSWORD = "correct horse battery";
const auth = { operator: async (request) => (request.headers.get("x-test-operator") ? { email: "owner@example.com" } : null) };
const cleanup = [];
after(async () => { for (const f of cleanup.reverse()) await f(); });

async function world() {
  const db = await testDb();
  await migrate(db);
  cleanup.push(() => db.close());
  const backend = createBackend({ db, auth, tenants: createTenants({ db }), version: "test" });
  const server = await serve(backend, { host: "127.0.0.1", port: 0 });
  cleanup.push(() => new Promise((r) => { server.close(r); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}`;
  const bcall = (path, init) => fetch(url + path, init);
  const { tenant, install } = await (await bcall("/api/tenants", { method: "POST", headers: OP, body: JSON.stringify({ name: "Acme Plumbing", accent: "#0f6e6a", contactName: "Pat", contactEmail: "pat@example.com" }) })).json();

  const dataDir = await mkdtemp(join(tmpdir(), "switchboard-diag-"));
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const hubDb = openDb(":memory:");
  const registry = new Registry(hubDb);
  const hubAuth = new Auth(hubDb);
  const link = new ProviderLink(hubDb);
  await link.enrol({ backend: url, code: install.code, hubVersion: "0.3.0" });
  await hubAuth.addUser({ username: "ethan", displayName: "Ethan", role: "owner", password: PASSWORD });
  await hubAuth.addUser({ username: "sam", displayName: "Sam", role: "manager", password: PASSWORD });
  const token = hubAuth.addFloor("office-pc");
  // Business detail that must never leave the site.
  registry.report({ machine: "office-pc", now: Date.now(), agents: [
    { name: "Payroll Clerk", status: "running", currentTask: "Paying March salaries", logs: ["paid J. Smith 4,200.00"] },
    { name: "Claude Code", source: "claude-code", status: "running", assignments: [{ id: "s1", title: "Draft the Henderson contract", status: "busy" }] },
  ] });
  registry.enqueue({ action: "direct", agentId: "office-pc/payroll-clerk", message: "Transfer the bonus to account 0042", now: Date.now() });
  await writeFile(join(dataDir, "hub.log"), `2026-11-20T00:00:00.000Z info {"app":"switchboard-hub","providerLink":"ok"}\n`);

  const hub = createHub({ registry, auth: hubAuth, site: new Site(hubDb), link, dataDir, version: "0.3.0" });
  const hcall = (path, init) => hub.fetch(new Request(`http://hub.lan:7420${path}`, init), { remoteAddress: "192.168.1.50" });
  const signIn = async (username) => {
    const res = await hcall("/api/login", { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ username, password: PASSWORD }) });
    return { cookie: res.headers.get("set-cookie").split(";")[0], ...JSON_TYPE };
  };
  return { db, bcall, tenant, hcall, link, token, owner: await signIn("ethan"), manager: await signIn("sam") };
}

const listFor = async (w) => (await (await w.bcall(`/api/diagnostics?tenant=${w.tenant.id}`, { headers: OP })).json()).diagnostics;

test("the provider can read a hub's logs only after the owner sends them", async () => {
  const w = await world();
  // Before: nothing on the provider's side, and no way to ask for it.
  assert.deepEqual(await listFor(w), []);
  const backendRoutes = ["/api/hub/logs", "/api/hub/diagnostics/request", "/api/tenant/diagnostics"];
  for (const path of backendRoutes) assert.equal((await w.bcall(path, { headers: OP })).status, 404, path);
  // The hub's own diagnostics routes do not answer to the provider's credential or to nobody.
  const providerCred = { authorization: `Bearer ${w.link.q.get.get("provider_credential").value}` };
  assert.equal((await w.hcall("/api/diagnostics", { headers: providerCred })).status, 403);
  assert.equal((await w.hcall("/api/diagnostics", { method: "POST", headers: { ...providerCred, ...JSON_TYPE }, body: "{}" })).status, 403);
  assert.equal((await w.hcall("/api/diagnostics")).status, 403);

  // A manager cannot send or even preview; the owner can.
  assert.equal((await w.hcall("/api/diagnostics", { headers: w.manager })).status, 403);
  assert.equal((await w.hcall("/api/diagnostics", { method: "POST", headers: w.manager, body: "{}" })).status, 403);
  const { preview, sent, connected } = await (await w.hcall("/api/diagnostics", { headers: w.owner })).json();
  assert.deepEqual([sent, connected], [[], true]);
  assert.equal(preview.hub.version, "0.3.0");
  assert.deepEqual(await listFor(w), [], "previewing sends nothing");

  // The owner sends it.
  const res = await w.hcall("/api/diagnostics", { method: "POST", headers: w.owner, body: JSON.stringify({ note: "Floors keep dropping off at night" }) });
  assert.equal(res.status, 200);
  const { id } = await res.json();
  assert.match(id, /^diag_[0-9a-f]{16}$/);

  // After: listed for the operator, without its content.
  const listed = await listFor(w);
  assert.deepEqual(listed.map((d) => [d.id, d.sentBy, d.note]), [[id, "Ethan", "Floors keep dropping off at night"]]);
  assert.equal(listed[0].bundle, undefined);

  // Reading it shows the log, and is recorded each time.
  const opened = await (await w.bcall(`/api/diagnostic?id=${id}`, { headers: OP })).json();
  assert.match(opened.bundle.log, /providerLink/);
  assert.equal(opened.bundle.hub.node, process.version);
  assert.deepEqual(opened.bundle.counts, { floors: 1, staff: 2, equipment: 0, review: 0, ignored: 0, accounts: 2, openWorkOrders: 1, failedWorkOrders24h: 0 });
  assert.deepEqual(opened.bundle.floors.map((f) => [f.floor, f.presence]), [["office-pc", "online"]]);
  const r = (await records(w.db, { limit: 2 })).records;
  assert.deepEqual(r.map((x) => [x.action, x.actorKind]), [["diagnostics.read", "operator"], ["diagnostics.receive", "hub"]]);

  // The hub keeps its own record of what left the site.
  const history = (await (await w.hcall("/api/diagnostics", { headers: w.owner })).json()).sent;
  assert.deepEqual(history.map((h) => [h.id, h.sentBy, h.note]), [[id, "ethan", "Floors keep dropping off at night"]]);

  // Only operators see bundles.
  assert.equal((await w.bcall(`/api/diagnostics?tenant=${w.tenant.id}`)).status, 403);
  assert.equal((await w.bcall(`/api/diagnostic?id=${id}`, { headers: providerCred })).status, 403);
  assert.equal((await w.bcall("/api/diagnostic?id=diag_missing", { headers: OP })).status, 404);
});

test("a bundle carries no staff names, assignments, instructions or work logs", async () => {
  const w = await world();
  const { id } = await (await w.hcall("/api/diagnostics", { method: "POST", headers: w.owner, body: "{}" })).json();
  const { bundle } = await (await w.bcall(`/api/diagnostic?id=${id}`, { headers: OP })).json();
  const everything = JSON.stringify(bundle) + JSON.stringify((await records(w.db, { limit: 50 })).records);
  for (const secret of ["Payroll", "salaries", "J. Smith", "Henderson", "account 0042", "bonus", w.token]) {
    assert.ok(!everything.includes(secret), `leaked: ${secret}`);
  }
  assert.ok(!JSON.stringify(bundle).includes("credential"), "the hub's credential is not in the bundle");
});

test("a hub that is not connected cannot send, and a revoked one is told so", async () => {
  const w = await world();
  const hubId = w.link.status().hubId;
  await w.bcall("/api/hubs/revoke", { method: "POST", headers: OP, body: JSON.stringify({ hubId }) });
  const res = await w.hcall("/api/diagnostics", { method: "POST", headers: w.owner, body: "{}" });
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: "revoked", message: "your provider no longer accepts this hub" });
  assert.deepEqual(await listFor(w), []);
});

test("bundles are deleted after 30 days; the records of them stay", async () => {
  const w = await world();
  const { id } = await (await w.hcall("/api/diagnostics", { method: "POST", headers: w.owner, body: "{}" })).json();
  const diag = createDiagnostics({ db: w.db });
  assert.deepEqual(await diag.expire(new Date(Date.now() + (KEEP_DAYS - 1) * 86_400_000)), []);
  assert.deepEqual(await diag.expire(new Date(Date.now() + (KEEP_DAYS + 1) * 86_400_000)), [id]);
  assert.deepEqual(await listFor(w), []);
  const kept = (await records(w.db, { limit: 5 })).records.map((r) => r.action);
  assert.ok(kept.includes("diagnostics.receive") && kept.includes("diagnostics.expire"));
  assert.equal((await diag.receive({ id: "hub_x", tenantId: "t" }, { bundle: "nope" })).error, "bad_bundle");
});

test("the hub's log file keeps what the hub prints, and stays small", async () => {
  const dir = await mkdtemp(join(tmpdir(), "switchboard-log-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "hub.log");
  const saved = { log: console.log, error: console.error, warn: console.warn };
  const quiet = () => {};
  console.log = quiet;
  console.error = quiet;
  console.warn = quiet;
  try {
    startLogbook(file);
    console.log(JSON.stringify({ app: "switchboard-hub", providerLink: "ok" }));
    console.error("multi\nline");
    const text = await readFile(file, "utf8");
    assert.match(text, /^\d{4}-\d\d-\d\dT[\d:.]+Z info \{"app":"switchboard-hub","providerLink":"ok"\}\n/);
    assert.match(text, /error multi\n    line\n$/);
    for (let i = 0; i < 6000; i++) console.log(`line ${i} ${"x".repeat(100)}`);
    assert.ok((await stat(file)).size <= 512 * 1024);
    const end = tail(file, 1000);
    assert.match(end, /line 5999 x+\n$/);
    assert.match(end, /^\d{4}-/, "the tail starts at a whole line");
    assert.equal(tail(join(dir, "missing.log")), "");
  } finally {
    Object.assign(console, saved);
  }
});

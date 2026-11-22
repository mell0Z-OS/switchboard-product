// Remote support, end to end: a real hub and a real backend over a socket.
// A session cannot start without the owner's grant, does only what its level
// allows (checked on both sides), ends on time or when the owner says, and
// leaves a record on both sides.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { migrate, openPglite } from "../src/db.js";
import { testDb } from "./db.js";
import { list as records } from "../src/records.js";
import { createTenants } from "../src/tenants.js";
import { createSupport } from "../src/support.js";
import { createApp as createBackend } from "../src/app.js";
import { serve } from "../../shared/server.js";
import { openDb } from "../../hub/src/db.js";
import { Registry } from "../../hub/src/registry.js";
import { Auth } from "../../hub/src/auth.js";
import { Site } from "../../hub/src/site.js";
import { ProviderLink } from "../../hub/src/provider.js";
import { createApp as createHub } from "../../hub/src/app.js";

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
  const time = { now: Date.now() };
  const clock = () => time.now;
  const relay = createSupport({ db, clock, pollMs: 300, answerMs: 3000 });
  const backend = createBackend({ db, auth, tenants: createTenants({ db }), support: relay, version: "test" });
  const server = await serve(backend, { host: "127.0.0.1", port: 0 });
  cleanup.push(() => new Promise((r) => { server.close(r); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}`;
  const bpost = (path, body, headers = OP) => fetch(url + path, { method: "POST", headers, body: JSON.stringify(body) });
  const { tenant, install } = await (await bpost("/api/tenants", { name: "Acme Plumbing", accent: "#0f6e6a", contactName: "Pat", contactEmail: "pat@example.com" })).json();
  // The ceiling defaults to off. These tests are about a grant the operator allowed.
  await db.query("UPDATE tenants SET support = 'act' WHERE id = $1", [tenant.id]);

  const hubDb = openDb(":memory:");
  const registry = new Registry(hubDb);
  const hubAuth = new Auth(hubDb);
  const link = new ProviderLink(hubDb);
  await link.enrol({ backend: url, code: install.code, hubVersion: "0.4.0" });
  await hubAuth.addUser({ username: "ethan", displayName: "Ethan", role: "owner", password: PASSWORD });
  await hubAuth.addUser({ username: "sam", displayName: "Sam", role: "manager", password: PASSWORD });
  hubAuth.addFloor("office-pc");
  registry.report({ machine: "office-pc", now: Date.now(), agents: [{ name: "filekeeper-bot", status: "running", can: ["direct", "stop", "restart"] }] });
  const hub = createHub({ registry, auth: hubAuth, site: new Site(hubDb), link, version: "0.4.0", clock });
  const hcall = (path, init) => hub.fetch(new Request(`http://hub.lan:7420${path}`, init), { remoteAddress: "192.168.1.50" });
  const signIn = async (username) => {
    const res = await hcall("/api/login", { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ username, password: PASSWORD }) });
    return { cookie: res.headers.get("set-cookie").split(";")[0], ...JSON_TYPE };
  };
  const owner = await signIn("ethan");

  // What an operator does: ask through the relay while the hub's poll loop runs.
  const ask = async (grantId, method, path, body) => {
    const pending = bpost("/api/support/request", { grantId, method, path, body });
    const answer = pending.then(async (r) => ({ status: r.status, body: await r.json() }));
    for (let i = 0; i < 20; i++) {
      await hub.support.poll();
      const done = await Promise.race([answer, new Promise((r) => setTimeout(() => r(null), 20))]);
      if (done) return done;
    }
    return answer;
  };
  const grant = async (level, minutes = 30) => (await (await hcall("/api/support", { method: "POST", headers: owner, body: JSON.stringify({ level, minutes }) })).json());
  const sessions = async () => (await (await fetch(`${url}/api/support?tenant=${tenant.id}`, { headers: OP })).json()).sessions;
  const hubView = async () => (await (await hcall("/api/support", { headers: owner })).json());
  return { db, time, url, bpost, tenant, hcall, owner, manager: await signIn("sam"), registry, ask, grant, sessions, hubView, hub };
}

test("a hub cannot open support above the tenant's ceiling", async () => {
  const w = await world();
  const attempt = async (level) => {
    const res = await w.hcall("/api/support", { method: "POST", headers: w.owner, body: JSON.stringify({ level, minutes: 30 }) });
    return { status: res.status, body: await res.json() };
  };
  const end = () => w.hcall("/api/support/end", { method: "POST", headers: w.owner, body: "{}" });
  for (const ceiling of ["off", "diagnostics"]) {
    await w.db.query("UPDATE tenants SET support = $2 WHERE id = $1", [w.tenant.id, ceiling]);
    for (const level of ["view", "act"]) {
      const out = await attempt(level);
      assert.equal(out.body.error, "support_not_allowed", ceiling);
      assert.match(out.body.message, /not enabled remote support/);
    }
  }
  await w.db.query("UPDATE tenants SET support = 'view' WHERE id = $1", [w.tenant.id]);
  const act = await attempt("act");
  assert.equal(act.body.error, "support_not_allowed");
  const view = await attempt("view");
  assert.match(view.body.id, /^sup_/);
  await end();
  await w.db.query("UPDATE tenants SET support = 'act' WHERE id = $1", [w.tenant.id]);
  assert.match((await attempt("view")).body.id, /^sup_/);
  await end();
  assert.match((await attempt("act")).body.id, /^sup_/);
});

test("no grant, no session: the provider cannot start one", async () => {
  const w = await world();
  assert.deepEqual(await w.sessions(), []);
  const res = await w.bpost("/api/support/request", { grantId: "sup_0000000000000000", method: "GET", path: "/api/agents" });
  assert.deepEqual([res.status, (await res.json()).error], [403, "no_open_grant"]);
  // Without a grant the hub does not even ask the provider for requests.
  let asked = 0;
  const realPoll = w.hub.support.link.supportPoll.bind(w.hub.support.link);
  w.hub.support.link.supportPoll = (id) => { asked += 1; return realPoll(id); };
  await w.hub.support.poll();
  assert.equal(asked, 0);
  // Opening a session is the hub's call, with the hub's own credential.
  const forged = await w.bpost("/api/hub/support/open", { id: "sup_1111111111111111", level: "act", expiresAt: Date.now() + 60_000 }, JSON_TYPE);
  assert.equal(forged.status, 401);
});

test("only the owner grants, and only for a set level and length", async () => {
  const w = await world();
  const asManager = await w.hcall("/api/support", { method: "POST", headers: w.manager, body: JSON.stringify({ level: "view", minutes: 30 }) });
  assert.equal(asManager.status, 403);
  assert.equal((await w.grant("admin")).error, "bad_level");
  assert.equal((await w.grant("view", 600)).error, "bad_length");
  const g = await w.grant("view", 60);
  assert.match(g.id, /^sup_[0-9a-f]{16}$/);
  assert.equal((await w.grant("act")).error, "already_open");
  // Managers see that support is open.
  const seen = await (await w.hcall("/api/support", { headers: w.manager })).json();
  assert.equal(seen.active.level, "view");
});

test("a view session reads the Staff page and nothing more, refused on both sides", async () => {
  const w = await world();
  const { id } = await w.grant("view");
  const agents = await w.ask(id, "GET", "/api/agents");
  assert.equal(agents.status, 200);
  assert.deepEqual(agents.body.agents.map((a) => a.name), ["filekeeper-bot"]);

  const order = await w.ask(id, "POST", "/api/commands", { action: "direct", agentId: "office-pc/filekeeper-bot", message: "hello" });
  assert.deepEqual([order.status, order.body.error], [403, "not_in_grant"]);
  assert.equal((await w.registry.history(Date.now())).commands.length, 0);

  // Even if the provider's side were bypassed, the hub refuses on its own.
  const realPoll = w.hub.support.link.supportPoll.bind(w.hub.support.link);
  const replies = [];
  w.hub.support.link.supportPoll = async () => ({ requests: [{ reqId: "req_x", method: "POST", path: "/api/commands", body: { action: "stop", agentId: "office-pc/filekeeper-bot" }, operator: "mallory@example.com" }] });
  const realReply = w.hub.support.link.supportReply.bind(w.hub.support.link);
  w.hub.support.link.supportReply = async (b) => { replies.push(b); return realReply(b); };
  await w.hub.support.poll();
  w.hub.support.link.supportPoll = realPoll;
  assert.deepEqual([replies[0].status, replies[0].body.error], [403, "not_in_grant"]);
  assert.equal((await w.registry.history(Date.now())).commands.length, 0);
});

test("an act session gives instructions as provider support, and risky ones wait for the owner", async () => {
  const w = await world();
  const { id } = await w.grant("act");
  const plain = await w.ask(id, "POST", "/api/commands", { action: "direct", agentId: "office-pc/filekeeper-bot", message: "How far along are you?" });
  assert.equal(plain.status, 200);
  assert.equal(plain.body.held, false);
  const risky = await w.ask(id, "POST", "/api/commands", { action: "stop", agentId: "office-pc/filekeeper-bot" });
  assert.equal(risky.body.held, true, "support has a manager's standing");
  const orders = (await w.registry.history(Date.now())).commands;
  assert.deepEqual(orders.map((c) => [c.action, c.sentByName, c.state]), [
    ["stop", "Provider support (owner@example.com)", "pending"],
    ["direct", "Provider support (owner@example.com)", "queued"],
  ]);
  const profile = await w.ask(id, "POST", "/api/profile", { id: "office-pc/filekeeper-bot", kind: "staff", title: "File Clerk" });
  assert.equal(profile.status, 200);

  // Never reachable, even with act: sign-offs, floors, diagnostics, support itself.
  for (const [method, path] of [["POST", "/api/signoff"], ["POST", "/api/floors/code"], ["GET", "/api/diagnostics"], ["POST", "/api/diagnostics"], ["POST", "/api/support/end"], ["GET", "/api/support"], ["POST", "/api/logout"]]) {
    const r = await w.ask(id, method, path, {});
    assert.equal(r.status, 403, `${method} ${path}`);
  }
});

test("a session ends on time or when the owner ends it, on both sides", async () => {
  const w = await world();
  const first = await w.grant("view", 30);
  assert.equal((await w.ask(first.id, "GET", "/api/floors")).status, 200);
  await (await w.hcall("/api/support/end", { method: "POST", headers: w.owner, body: "{}" })).json();
  assert.equal((await w.ask(first.id, "GET", "/api/floors")).body.error, "no_open_grant");
  assert.equal((await w.hubView()).active, null);

  const second = await w.grant("view", 30);
  w.time.now += 30 * 60_000 + 1;
  assert.equal((await w.ask(second.id, "GET", "/api/floors")).body.error, "no_open_grant");
  assert.equal((await w.hubView()).active, null);
  const list = await w.sessions();
  assert.deepEqual(list.map((s) => [s.open, s.endReason]), [[false, "expired"], [false, "ended by the owner"]]);
});

test("every session leaves a record on both sides", async () => {
  const w = await world();
  const { id } = await w.grant("act", 60);
  await w.ask(id, "GET", "/api/agents");
  await w.ask(id, "POST", "/api/signoff", { id: "x", approve: true });

  // The hub: who granted, until when, and each request support made.
  const hubSide = await w.hubView();
  assert.equal(hubSide.active.grantedBy, "ethan");
  // The sign-off attempt never reached the hub: the provider's side refused it first.
  assert.deepEqual(hubSide.active.log.map((l) => [l.operator, l.method, l.path, l.status]), [
    ["owner@example.com", "GET", "/api/agents", 200],
  ]);

  // The provider: the opening, each request (and refusal), and the end.
  await w.hcall("/api/support/end", { method: "POST", headers: w.owner, body: "{}" });
  const actions = (await records(w.db, { limit: 10 })).records.map((r) => [r.action, r.actorKind]);
  assert.deepEqual(actions.slice(0, 4), [
    ["support.end", "hub"],
    ["support.refused", "operator"],
    ["support.request", "operator"],
    ["support.open", "hub"],
  ]);
});

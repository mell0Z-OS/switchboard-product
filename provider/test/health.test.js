// Site health: check-ins, quiet-site alerts, and a real hub's provider link.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate, openPglite } from "../src/db.js";
import { testDb } from "./db.js";
import { list } from "../src/records.js";
import { createTenants } from "../src/tenants.js";
import { createHealth } from "../src/health.js";
import { createApp } from "../src/app.js";
import { serve } from "../../shared/server.js";
import { openDb } from "../../hub/src/db.js";
import { ProviderLink } from "../../hub/src/provider.js";

const LAN = { remoteAddress: "203.0.113.9" };
const JSON_TYPE = { "content-type": "application/json" };
const OP = { "x-test-operator": "1", ...JSON_TYPE };
const MIN = 60_000;
const auth = { operator: async (request) => (request.headers.get("x-test-operator") ? { email: "owner@example.com" } : null) };

// Each test gets its own database, so hubs from one do not go quiet in another.
async function backend({ quietAfterMin = 10 } = {}) {
  const db = await testDb();
  await migrate(db);
  // A little ahead of the wall clock, so enrolment (stamped by the database) is in the past.
  const time = { now: Date.now() + 1000 };
  const clock = () => time.now;
  const tenants = createTenants({ db });
  const health = createHealth({ db, quietAfterMin, clock });
  const app = createApp({ db, auth, tenants, health, version: "test", clock });
  const call = (path, init) => app.fetch(new Request(`https://console.example${path}`, init), LAN);
  const post = (path, body, headers = OP) => call(path, { method: "POST", headers, body: JSON.stringify(body) });
  const enrol = async (name) => {
    const { tenant, install } = await (await post("/api/tenants", { name, accent: "#0f6e6a", contactName: "Pat", contactEmail: "pat@example.com" })).json();
    const hub = await (await post("/api/hub/enrol", { code: install.code, hubVersion: "0.1.0" }, JSON_TYPE)).json();
    return { tenant, hubId: hub.hubId, as: { authorization: `Bearer ${hub.credential}`, ...JSON_TYPE } };
  };
  const overview = async () => (await call("/api/health", { headers: OP })).json();
  const tenantStatus = async (id) => (await (await call("/api/tenants", { headers: OP })).json()).tenants.find((t) => t.id === id).status;
  const actions = async (n) => (await list(db, { limit: n })).records.map((r) => r.action);
  return { db, app, call, post, enrol, overview, tenantStatus, actions, health, time };
}

let open = [];
after(async () => { for (const db of open) await db.close(); });
const fresh = async (opts) => { const b = await backend(opts); open.push(b.db); return b; };

test("a check-in needs the hub's credential and keeps only a version and two counts", async () => {
  const b = await fresh();
  const hub = await b.enrol("Acme Plumbing");
  assert.equal((await b.post("/api/hub/checkin", { floors: 3, staff: 6 }, JSON_TYPE)).status, 401);
  assert.equal((await b.post("/api/hub/checkin", { floors: 3, staff: 6 }, { authorization: "Bearer nope-nope-nope-nope-nope-nope", ...JSON_TYPE })).status, 401);
  assert.equal((await b.call("/api/health")).status, 403);

  const res = await b.post("/api/hub/checkin", {
    hubVersion: "0.2.0", floors: 3, staff: 6,
    staffNames: ["Claude", "Filekeeper"], instruction: "send the payroll file", logs: ["secret line"],
  }, hub.as);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).quietAfterMin, 10);

  const row = (await b.db.query("SELECT * FROM hubs WHERE id = $1", [hub.hubId])).rows[0];
  assert.deepEqual([row.hub_version, row.floor_count, row.staff_count], ["0.2.0", 3, 6]);
  const everything = JSON.stringify((await b.db.query("SELECT * FROM hubs")).rows) + JSON.stringify((await list(b.db, { limit: 50 })).records);
  for (const leaked of ["Claude", "payroll", "secret line"]) assert.ok(!everything.includes(leaked), leaked);

  // Nonsense counts and versions are dropped, not stored.
  await b.post("/api/hub/checkin", { hubVersion: "<script>", floors: -1, staff: "many" }, hub.as);
  const after_ = (await b.db.query("SELECT * FROM hubs WHERE id = $1", [hub.hubId])).rows[0];
  assert.deepEqual([after_.hub_version, after_.floor_count, after_.staff_count], ["0.2.0", null, null]);
});

test("a hub that goes quiet raises one alert, and checking in again clears it", async () => {
  const b = await fresh();
  const hub = await b.enrol("Acme Plumbing");
  await b.post("/api/hub/checkin", { floors: 2, staff: 4 }, hub.as);
  assert.deepEqual(await b.health.sweep(), []);
  let view = await b.overview();
  assert.deepEqual([view.hubs[0].state, view.hubs[0].floors, view.hubs[0].staff, view.alerts.length], ["Live", 2, 4, 0]);
  assert.equal(await b.tenantStatus(hub.tenant.id), "Live");

  // The hub is unplugged. Just under the threshold: nothing yet.
  b.time.now += 10 * MIN - 1000;
  assert.deepEqual(await b.health.sweep(), []);
  b.time.now += 2000;
  assert.deepEqual(await b.health.sweep(), [hub.hubId]);
  // Sweeping again does not pile up alerts.
  assert.deepEqual(await b.health.sweep(), []);
  assert.equal((await b.db.query("SELECT count(*)::int AS n FROM alerts")).rows[0].n, 1);

  view = await b.overview();
  assert.deepEqual([view.hubs[0].state, view.alerts.length, view.alerts[0].tenant], ["Quiet", 1, "Acme Plumbing"]);
  assert.ok(view.alerts[0].quietSince);
  assert.equal(await b.tenantStatus(hub.tenant.id), "Quiet");
  const opened = (await list(b.db, { limit: 1 })).records[0];
  assert.deepEqual([opened.action, opened.actorKind, opened.target], ["alert.open", "backend", hub.hubId]);

  // Plugged back in.
  b.time.now += 5 * MIN;
  await b.post("/api/hub/checkin", { floors: 2, staff: 4 }, hub.as);
  view = await b.overview();
  assert.deepEqual([view.hubs[0].state, view.alerts.length], ["Live", 0]);
  assert.equal((await b.actions(1))[0], "alert.close");
  assert.equal(await b.tenantStatus(hub.tenant.id), "Live");

  // And it can go quiet again later, as a new alert.
  b.time.now += 11 * MIN;
  assert.deepEqual(await b.health.sweep(), [hub.hubId]);
  assert.equal((await b.db.query("SELECT count(*)::int AS n FROM alerts")).rows[0].n, 2);
});

test("a hub that enrolled but never checked in is flagged too; one with no floors is not Live", async () => {
  const b = await fresh();
  const silent = await b.enrol("Silent Co");
  const empty = await b.enrol("Empty Co");
  await b.post("/api/hub/checkin", { floors: 0, staff: 0 }, empty.as);
  let view = await b.overview();
  assert.deepEqual(view.hubs.map((h) => [h.tenant, h.state]), [["Empty Co", "Live"], ["Silent Co", "Waiting for first check-in"]]);
  // A hub with no floors is alive but the tenant is not Live yet.
  assert.equal(await b.tenantStatus(empty.tenant.id), "Enrolled");
  assert.equal(await b.tenantStatus(silent.tenant.id), "Enrolled");

  b.time.now += 11 * MIN;
  await b.post("/api/hub/checkin", { floors: 0, staff: 0 }, empty.as);
  assert.deepEqual(await b.health.sweep(), [silent.hubId]);
  view = await b.overview();
  // Quiet hubs sort first.
  assert.deepEqual(view.hubs.map((h) => [h.tenant, h.state]), [["Silent Co", "Quiet"], ["Empty Co", "Live"]]);
});

test("a revoked hub cannot check in, is not flagged, and leaves no alert open", async () => {
  const b = await fresh();
  const hub = await b.enrol("Acme Plumbing");
  await b.post("/api/hub/checkin", { floors: 1, staff: 1 }, hub.as);
  b.time.now += 11 * MIN;
  assert.deepEqual(await b.health.sweep(), [hub.hubId]);

  await b.post("/api/hubs/revoke", { hubId: hub.hubId });
  assert.equal((await b.post("/api/hub/checkin", { floors: 1, staff: 1 }, hub.as)).status, 401);
  assert.deepEqual(await b.health.sweep(), []);
  const view = await b.overview();
  assert.deepEqual([view.hubs.length, view.alerts.length], [0, 0]);
  assert.equal((await b.db.query("SELECT count(*)::int AS n FROM alerts WHERE closed_at IS NULL")).rows[0].n, 0);
  b.time.now += 60 * MIN;
  assert.deepEqual(await b.health.sweep(), []);
});

test("the quiet threshold is a setting", async () => {
  const b = await fresh({ quietAfterMin: 2 });
  const hub = await b.enrol("Acme Plumbing");
  await b.post("/api/hub/checkin", { floors: 1, staff: 1 }, hub.as);
  b.time.now += 2 * MIN + 1000;
  assert.deepEqual(await b.health.sweep(), [hub.hubId]);
  assert.equal((await b.overview()).quietAfterMin, 2);
});

test("a real hub checks in over a socket, and learns when it has been revoked", async () => {
  const b = await fresh();
  const server = await serve(b.app, { host: "127.0.0.1", port: 0 });
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const { install } = await (await b.post("/api/tenants", { name: "Acme Plumbing", accent: "#0f6e6a", contactName: "Pat", contactEmail: "pat@example.com" })).json();
    const hubDb = openDb(":memory:");
    const link = new ProviderLink(hubDb);
    assert.equal(await link.checkin({ hubVersion: "0.1.0", floors: 1, staff: 1 }), "not_enrolled");
    const { hubId } = await link.enrol({ backend: url, code: install.code, hubVersion: "0.1.0" });

    assert.equal(await link.checkin({ hubVersion: "0.1.0", floors: 3, staff: 5 }), "ok");
    const view = await b.overview();
    assert.deepEqual([view.hubs[0].id, view.hubs[0].state, view.hubs[0].floors, view.hubs[0].staff, view.hubs[0].version], [hubId, "Live", 3, 5, "0.1.0"]);

    const offline = new ProviderLink(hubDb, { fetchImpl: () => Promise.reject(new Error("down")) });
    assert.equal(await offline.checkin({ hubVersion: "0.1.0", floors: 3, staff: 5 }), "unreachable");
    await b.post("/api/hubs/revoke", { hubId });
    assert.equal(await link.checkin({ hubVersion: "0.1.0", floors: 3, staff: 5 }), "revoked");
    assert.equal(link.status().enrolled, false);
    await new Promise((r) => { server.close(r); server.closeAllConnections(); });
    assert.equal(await link.checkin({ hubVersion: "0.1.0", floors: 3, staff: 5 }), "not_enrolled");
    hubDb.close();
  } finally {
    if (server.listening) await new Promise((r) => { server.close(r); server.closeAllConnections(); });
  }
});

// Tenants and enrolment, including a real hub enrolling against the backend
// over a socket.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate, openPglite } from "../src/db.js";
import { testDb } from "./db.js";
import { list } from "../src/records.js";
import { createTenants, newCode, normaliseCode } from "../src/tenants.js";
import { createApp } from "../src/app.js";
import { serve } from "../../shared/server.js";
import { openDb } from "../../hub/src/db.js";
import { ProviderLink } from "../../hub/src/provider.js";
import { Site } from "../../hub/src/site.js";

const OPERATOR = "owner@example.com";
const LAN = { remoteAddress: "203.0.113.9" };
const JSON_TYPE = { "content-type": "application/json" };
const ACME = { name: "Acme Plumbing", accent: "#0F6E6A", contactName: "Pat Doe", contactEmail: "Pat@Acme.example" };

let db;
before(async () => {
  db = await testDb();
  await migrate(db);
});
after(() => db.close());

// Operator auth is covered in provider.test.js; here every caller with the
// header is the operator, and everyone else is nobody.
const auth = { operator: async (request) => (request.headers.get("x-test-operator") ? { email: OPERATOR } : null) };
const OP = { "x-test-operator": "1", ...JSON_TYPE };

function backend(opts = {}) {
  const time = { now: Date.now() };
  const tenants = createTenants({ db, publicUrl: "https://switchboard.example.com", ...opts });
  const app = createApp({ db, auth, tenants, version: "test", clock: () => time.now });
  const call = (path, init, info = LAN) => app.fetch(new Request(`https://console.example${path}`, init), info);
  const post = (path, body, headers = OP, info = LAN) => call(path, { method: "POST", headers, body: JSON.stringify(body) }, info);
  return { app, call, post, time };
}

const actions = async (n) => (await list(db, { limit: n })).records.map((r) => r.action);

test("the installer is served publicly and names this backend as its source", async () => {
  const { call } = backend();
  const res = await call("/install.sh");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /shellscript/);
  const script = await res.text();
  assert.match(script, /^#!\/bin\/sh\n/);
  assert.ok(!script.includes("@BACKEND@"));
  assert.match(script, /BACKEND="https:\/\/console\.example"/);
  const named = createApp({ db, auth, version: "test", publicUrl: "https://switchboard.example.com" });
  const again = await (await named.fetch(new Request("http://127.0.0.1:7430/install.sh"), LAN)).text();
  assert.match(again, /BACKEND="https:\/\/switchboard\.example\.com"/);
  assert.match(again, /curl -fsSL https:\/\/switchboard\.example\.com\/install\.sh \| sudo sh -s -- hub --code/);
});

test("install codes are typeable and forgiving about how they are typed", () => {
  const code = newCode();
  assert.match(code, /^([2-9A-HJKMNP-Z]{5}-){4}[2-9A-HJKMNP-Z]{5}$/);
  assert.equal(normaliseCode(code.toLowerCase().replaceAll("-", " ")), code);
  assert.equal(normaliseCode(` ${code} `), code);
  for (const bad of ["", "ABCDE", code + "2", code.replace(/.$/, "0"), null, 42]) assert.equal(normaliseCode(bad), null);
  assert.notEqual(newCode(), code);
});

test("only an operator can create or read tenants", async () => {
  const { call, post } = backend();
  assert.equal((await post("/api/tenants", ACME, JSON_TYPE)).status, 403);
  assert.equal((await call("/api/tenants")).status, 403);
  assert.equal((await call("/api/tenant?id=x")).status, 403);
  assert.equal((await post("/api/tenant/code", { tenantId: "x" }, JSON_TYPE)).status, 403);
  assert.equal((await post("/api/tenant", { tenantId: "x", name: "Nope" }, JSON_TYPE)).status, 403);
  assert.equal((await post("/api/tenant/archive", { tenantId: "x" }, JSON_TYPE)).status, 403);
  assert.equal((await post("/api/hubs/revoke", { hubId: "x" }, JSON_TYPE)).status, 403);
});

test("a new tenant needs a name, a real accent colour and a contact", async () => {
  const { post } = backend();
  const cases = [
    [{ ...ACME, name: "  " }, "name_required"],
    [{ ...ACME, accent: "teal" }, "accent_invalid"],
    [{ ...ACME, accent: "#12345" }, "accent_invalid"],
    [{ ...ACME, contactName: "" }, "contact_name_required"],
    [{ ...ACME, contactEmail: "pat" }, "contact_email_invalid"],
    [{ ...ACME, logo: "data:image/svg+xml;base64,PHN2Zz4=" }, "logo_invalid"],
    [{ ...ACME, logo: "https://example.com/logo.png" }, "logo_invalid"],
  ];
  for (const [body, error] of cases) {
    const res = await post("/api/tenants", body);
    assert.equal(res.status, 400, error);
    assert.equal((await res.json()).error, error);
  }
});

test("creating a tenant gives a one-time code and an install command, and records both", async () => {
  const { call, post } = backend();
  const res = await post("/api/tenants", { ...ACME, logo: "data:image/png;base64,iVBORw0KGgo=" });
  assert.equal(res.status, 200);
  const { tenant, install } = await res.json();
  assert.match(tenant.id, /^ten_[0-9a-f]{16}$/);
  assert.deepEqual([tenant.name, tenant.accent, tenant.contactEmail, tenant.support, tenant.createdBy], ["Acme Plumbing", "#0f6e6a", "pat@acme.example", "off", OPERATOR]);
  assert.equal(install.command, `curl -fsSL https://switchboard.example.com/install.sh | sudo sh -s -- hub --code ${install.code}`);
  const days = (Date.parse(install.expiresAt) - Date.now()) / 86_400_000;
  assert.ok(days > 6.9 && days < 7.1, `expires in ${days} days`);
  assert.deepEqual(await actions(2), ["install_code.issue", "tenant.create"]);

  // The code is stored hashed and never comes back out.
  const stored = (await db.query("SELECT code_hash FROM install_codes WHERE tenant_id = $1", [tenant.id])).rows[0].code_hash;
  assert.match(stored, /^[0-9a-f]{64}$/);
  const detail = await (await call(`/api/tenant?id=${tenant.id}`, { headers: OP })).json();
  assert.ok(!JSON.stringify(detail).includes(install.code));
  assert.equal(detail.codes[0].state, "Waiting");
  assert.equal(detail.tenant.logo, "data:image/png;base64,iVBORw0KGgo=");

  const listed = (await (await call("/api/tenants", { headers: OP })).json()).tenants.find((t) => t.id === tenant.id);
  assert.deepEqual([listed.status, listed.hubs, listed.openCodes], ["Waiting for install", 0, 1]);
  assert.equal((await call("/api/tenant?id=ten_missing", { headers: OP })).status, 404);
});

test("a hub swaps the code for a credential once; the code is then spent", async () => {
  const { call, post } = backend();
  const { tenant, install } = await (await post("/api/tenants", ACME)).json();

  const enrolled = await post("/api/hub/enrol", { code: install.code.toLowerCase(), hubVersion: "0.1.0" }, JSON_TYPE);
  assert.equal(enrolled.status, 200);
  const out = await enrolled.json();
  assert.match(out.hubId, /^hub_[0-9a-f]{16}$/);
  assert.match(out.credential, /^[\w-]{43}$/);
  assert.deepEqual(out.tenant, { id: tenant.id, name: "Acme Plumbing", accent: "#0f6e6a", logo: null });
  const record = (await list(db, { limit: 1 })).records[0];
  assert.deepEqual([record.action, record.actor, record.actorKind, record.target], ["hub.enrol", out.hubId, "hub", tenant.id]);

  const again = await post("/api/hub/enrol", { code: install.code }, JSON_TYPE);
  assert.equal(again.status, 401);
  assert.deepEqual(await again.json(), { error: "bad_code" });

  const me = await call("/api/hub/me", { headers: { authorization: `Bearer ${out.credential}` } });
  assert.deepEqual(await me.json(), { hubId: out.hubId, tenantId: tenant.id });
  assert.equal((await call("/api/hub/me", { headers: { authorization: `Bearer ${out.credential}x` } })).status, 401);
  assert.equal((await call("/api/hub/me")).status, 401);
  // A hub credential is not an operator.
  assert.equal((await call("/api/tenants", { headers: { authorization: `Bearer ${out.credential}` } })).status, 403);

  const detail = await (await call(`/api/tenant?id=${tenant.id}`, { headers: OP })).json();
  assert.equal(detail.codes[0].state, "Used");
  assert.deepEqual([detail.hubs[0].id, detail.hubs[0].version, detail.hubs[0].revokedAt], [out.hubId, "0.1.0", null]);
  assert.ok(!JSON.stringify(detail).includes(out.credential));
  const listed = (await (await call("/api/tenants", { headers: OP })).json()).tenants.find((t) => t.id === tenant.id);
  assert.equal(listed.status, "Enrolled");
});

test("two hubs racing with one code: exactly one wins", async () => {
  const { post } = backend();
  const { install } = await (await post("/api/tenants", ACME)).json();
  const tries = await Promise.all(Array.from({ length: 6 }, () => post("/api/hub/enrol", { code: install.code }, JSON_TYPE)));
  assert.deepEqual(tries.map((r) => r.status).sort(), [200, 401, 401, 401, 401, 401]);
});

test("an expired code is refused, and a reissued code replaces the old one", async () => {
  const { call, post } = backend();
  const { tenant, install } = await (await post("/api/tenants", ACME)).json();
  const fresh = (await (await post("/api/tenant/code", { tenantId: tenant.id })).json()).install;
  assert.notEqual(fresh.code, install.code);
  assert.equal((await post("/api/hub/enrol", { code: install.code }, JSON_TYPE)).status, 401);
  const detail = await (await call(`/api/tenant?id=${tenant.id}`, { headers: OP })).json();
  assert.deepEqual(detail.codes.map((c) => c.state).sort(), ["Expired", "Waiting"]);
  assert.equal((await post("/api/hub/enrol", { code: fresh.code }, JSON_TYPE)).status, 200);
  assert.equal((await post("/api/tenant/code", { tenantId: "ten_missing" })).status, 404);

  const short = backend({ codeDays: 0 });
  const expired = (await (await short.post("/api/tenants", ACME)).json()).install;
  assert.equal((await short.post("/api/hub/enrol", { code: expired.code }, JSON_TYPE)).status, 401);
});

test("revoking a hub stops its credential, and only its own", async () => {
  const { call, post } = backend();
  const a = await (await post("/api/tenants", ACME)).json();
  const b = await (await post("/api/tenants", { ...ACME, name: "Bolt Electric" })).json();
  const hubA = await (await post("/api/hub/enrol", { code: a.install.code }, JSON_TYPE)).json();
  const hubB = await (await post("/api/hub/enrol", { code: b.install.code }, JSON_TYPE)).json();
  const me = (hub) => call("/api/hub/me", { headers: { authorization: `Bearer ${hub.credential}` } });

  assert.equal((await post("/api/hubs/revoke", { hubId: hubA.hubId })).status, 200);
  assert.equal((await me(hubA)).status, 401);
  assert.equal((await me(hubB)).status, 200);
  assert.equal((await post("/api/hubs/revoke", { hubId: hubA.hubId })).status, 404);
  const record = (await list(db, { limit: 1 })).records[0];
  assert.deepEqual([record.action, record.actor, record.target], ["hub.revoke", OPERATOR, hubA.hubId]);
  const detail = await (await call(`/api/tenant?id=${a.tenant.id}`, { headers: OP })).json();
  assert.equal(detail.hubs[0].revokedBy, OPERATOR);
  const listed = (await (await call("/api/tenants", { headers: OP })).json()).tenants.find((t) => t.id === a.tenant.id);
  assert.equal(listed.status, "No valid code");
});

test("guessing codes from one address is cut off, then allowed again later", async () => {
  const { post, time } = backend();
  const guess = () => post("/api/hub/enrol", { code: newCode() }, JSON_TYPE, { remoteAddress: "198.51.100.7" });
  for (let i = 0; i < 10; i++) assert.equal((await guess()).status, 401);
  assert.equal((await guess()).status, 429);
  // Another address is unaffected; behind the tunnel the reported address is used.
  assert.equal((await post("/api/hub/enrol", { code: newCode() }, JSON_TYPE)).status, 401);
  const viaTunnel = (ip) => post("/api/hub/enrol", { code: newCode() }, { ...JSON_TYPE, "cf-connecting-ip": ip }, { remoteAddress: "127.0.0.1" });
  for (let i = 0; i < 10; i++) await viaTunnel("198.51.100.8");
  assert.equal((await viaTunnel("198.51.100.8")).status, 429);
  assert.equal((await viaTunnel("198.51.100.9")).status, 401);
  time.now += 10 * 60_000;
  assert.equal((await guess()).status, 401);
});

test("a real hub enrols against the backend over a socket", async () => {
  const { app, post } = backend();
  const server = await serve(app, { host: "127.0.0.1", port: 0 });
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const { tenant, install } = await (await post("/api/tenants", ACME)).json();
    const hubDb = openDb(":memory:");
    const link = new ProviderLink(hubDb);
    assert.deepEqual(link.status(), { enrolled: false, revoked: false, url: null, hubId: null, tenantId: null });

    await assert.rejects(link.enrol({ backend: "http://example.com", code: install.code }), /https/);
    await assert.rejects(link.enrol({ backend: "not a url", code: install.code }), /URL/);
    await assert.rejects(link.enrol({ backend: url, code: newCode() }), /wrong, already used, or expired/);
    await assert.rejects(link.enrol({ backend: "http://127.0.0.1:1", code: install.code }), /could not reach/);
    assert.equal(link.status().enrolled, false);

    const out = await link.enrol({ backend: url, code: install.code, hubVersion: "0.1.0" });
    assert.equal(out.tenant.name, "Acme Plumbing");
    assert.deepEqual(link.status(), { enrolled: true, revoked: false, url, hubId: out.hubId, tenantId: tenant.id });
    assert.equal(new Site(hubDb).name(), "Acme Plumbing");
    assert.equal(await link.verify(), true);
    await assert.rejects(link.enrol({ backend: url, code: install.code }), /already enrolled/);

    await post("/api/hubs/revoke", { hubId: out.hubId });
    assert.equal(await link.verify(), false);
    hubDb.close();
  } finally {
    await new Promise((r) => { server.close(r); server.closeAllConnections(); });
  }
});

test("an operator can update a tenant's name, contact, accent and logo", async () => {
  const { call, post } = backend();
  const { tenant } = await (await post("/api/tenants", ACME)).json();
  const logo = "data:image/png;base64,iVBORw0KGgo=";
  const updated = await post("/api/tenant", {
    tenantId: tenant.id, name: "Acme Heating", accent: "#112233", contactName: "Jo", contactEmail: "jo@acme.example", logo,
  });
  assert.equal(updated.status, 200);
  const body = await updated.json();
  assert.equal(body.tenant.name, "Acme Heating");
  assert.equal(body.tenant.logo, logo);
  assert.equal(body.tenant.archivedAt, null);

  const onlyName = await post("/api/tenant", { tenantId: tenant.id, contactEmail: "still@acme.example" });
  assert.equal(onlyName.status, 200);
  const kept = (await onlyName.json()).tenant;
  assert.deepEqual([kept.name, kept.accent, kept.contactName, kept.contactEmail, kept.logo, kept.support], ["Acme Heating", "#112233", "Jo", "still@acme.example", logo, "off"]);

  const bad = await post("/api/tenant", { tenantId: tenant.id, accent: "teal" });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, "accent_invalid");
  assert.equal((await post("/api/tenant", { tenantId: tenant.id, support: "sometimes" })).status, 400);

  const cleared = await post("/api/tenant", { tenantId: tenant.id, logo: null, support: "view" });
  assert.equal(cleared.status, 200);
  const clearedTenant = (await cleared.json()).tenant;
  assert.deepEqual([clearedTenant.logo, clearedTenant.support], [null, "view"]);
  const detail = await (await call(`/api/tenant?id=${tenant.id}`, { headers: OP })).json();
  assert.equal(detail.tenant.logo, null);
  assert.equal(detail.tenant.support, "view");

  const updates = (await list(db, { limit: 10 })).records.filter((r) => r.action === "tenant.update");
  const withLogo = updates.find((r) => r.detail.logo === "set");
  assert.equal(withLogo.actor, OPERATOR);
  assert.equal(JSON.stringify(withLogo.detail).includes("iVBORw0KGgo"), false);
  assert.equal(updates.find((r) => r.detail.logo === "cleared").detail.support, "view");
  assert.equal((await post("/api/tenant", { tenantId: "ten_missing", name: "Nope" })).status, 404);
});

test("archiving a tenant revokes its hubs, expires unused codes, and refuses a new enrol", async () => {
  const { call, post } = backend();
  const live = await (await post("/api/tenants", { ...ACME, name: "Still Live" })).json();
  const { tenant, install } = await (await post("/api/tenants", ACME)).json();
  const hub = await (await post("/api/hub/enrol", { code: install.code }, JSON_TYPE)).json();
  const spare = (await (await post("/api/tenant/code", { tenantId: tenant.id })).json()).install;

  const archived = await post("/api/tenant/archive", { tenantId: tenant.id });
  assert.equal(archived.status, 200);
  const listed = (await (await call("/api/tenants", { headers: OP })).json()).tenants;
  const row = listed.find((t) => t.id === tenant.id);
  assert.equal(row.status, "Archived");
  assert.ok(listed.findIndex((t) => t.id === live.tenant.id) < listed.findIndex((t) => t.id === tenant.id));
  assert.equal((await call("/api/hub/me", { headers: { authorization: `Bearer ${hub.credential}` } })).status, 401);
  const code = await post("/api/tenant/code", { tenantId: tenant.id });
  assert.equal(code.status, 409);
  assert.equal((await code.json()).error, "archived_tenant");
  const again = await post("/api/hub/enrol", { code: spare.code }, JSON_TYPE);
  assert.equal(again.status, 409);
  assert.equal((await again.json()).error, "archived_tenant");
  const detail = await (await call(`/api/tenant?id=${tenant.id}`, { headers: OP })).json();
  assert.ok(detail.tenant.archivedAt);
  assert.equal(detail.hubs[0].revokedAt !== null, true);
  assert.equal(detail.codes.find((c) => c.state === "Waiting"), undefined);
  assert.equal((await post("/api/tenant/archive", { tenantId: tenant.id })).status, 409);
  assert.equal((await post("/api/tenant/archive", { tenantId: "ten_missing" })).status, 404);
  const record = (await list(db, { limit: 8 })).records.find((r) => r.action === "tenant.archive");
  assert.equal(record.target, tenant.id);
});

test("enrol spends the code and creates the hub in one transaction", async () => {
  const tenants = createTenants({ db, publicUrl: "https://switchboard.example.com" });
  const { tenant, install } = await tenants.create(ACME, OPERATOR);
  const out = await tenants.enrol({ code: install.code, hubVersion: "0.1.0" });
  assert.match(out.hubId, /^hub_[0-9a-f]{16}$/);
  assert.equal((await tenants.enrol({ code: install.code })).status, 401);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM hubs WHERE id = $1", [out.hubId])).rows[0].n, 1);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM hubs WHERE tenant_id = $1", [tenant.id])).rows[0].n, 1);

  const second = await tenants.create({ ...ACME, name: "Bolt Electric" }, OPERATOR);
  const codeHash = (await db.query(
    "SELECT code_hash FROM install_codes WHERE tenant_id = $1 AND used_at IS NULL",
    [second.tenant.id],
  )).rows[0].code_hash;
  const broken = {
    query: async (text, params) => {
      if (text.includes("INSERT INTO hubs")) throw new Error("insert failed");
      return db.query(text, params);
    },
    tx: (fn) => db.tx((query) => fn(async (text, params) => {
      if (text.includes("INSERT INTO hubs")) throw new Error("insert failed");
      return query(text, params);
    })),
  };
  await assert.rejects(createTenants({ db: broken }).enrol({ code: second.install.code, hubVersion: "0.1.0" }), /insert failed/);
  assert.equal((await db.query("SELECT used_at FROM install_codes WHERE code_hash = $1", [codeHash])).rows[0].used_at, null);
  const recovered = await tenants.enrol({ code: second.install.code, hubVersion: "0.1.0" });
  assert.match(recovered.hubId, /^hub_[0-9a-f]{16}$/);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM hubs WHERE tenant_id = $1", [second.tenant.id])).rows[0].n, 1);
});

test("a prepared box can only spend an install code for its own tenant", async () => {
  const tenants = createTenants({ db, publicUrl: "https://switchboard.example.com" });
  const first = await tenants.create({ ...ACME, name: "First box" }, OPERATOR);
  const second = await tenants.create({ ...ACME, name: "Second box" }, OPERATOR);
  const ship = await tenants.issueShip(first.tenant.id, OPERATOR);
  assert.equal((await tenants.enrol({ code: second.install.code, shipToken: ship.token })).status, 401);
  assert.match((await tenants.enrol({ code: second.install.code })).hubId, /^hub_/);
  assert.equal((await tenants.enrol({ code: first.install.code, shipToken: "x".repeat(32) })).status, 401);
  assert.match((await tenants.enrol({ code: first.install.code, shipToken: ship.token })).hubId, /^hub_/);
});

test("a real prepared hub checks provider support and binds its box to the tenant", async () => {
  const tenants = createTenants({ db, publicUrl: "https://switchboard.example.com" });
  const first = await tenants.create({ ...ACME, name: "Prepared box" }, OPERATOR);
  const second = await tenants.create({ ...ACME, name: "Other tenant" }, OPERATOR);
  const ship = await tenants.issueShip(first.tenant.id, OPERATOR);
  const { app } = backend();
  const server = await serve(app, { host: "127.0.0.1", port: 0 });
  const hubDb = openDb(":memory:");
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const link = new ProviderLink(hubDb, { shipToken: ship.token });
    await assert.rejects(link.enrol({ backend: url, code: second.install.code }), /does not match this box/);
    const result = await link.enrol({ backend: url, code: first.install.code });
    assert.equal(result.tenant.id, first.tenant.id);
    assert.match((await tenants.enrol({ code: second.install.code })).hubId, /^hub_/);
  } finally {
    hubDb.close();
    await new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
  }
});

test("after the provider revokes a hub, the hub stops counting as enrolled and can enrol again with a new code", async () => {
  const { app, post } = backend();
  const server = await serve(app, { host: "127.0.0.1", port: 0 });
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const { tenant, install } = await (await post("/api/tenants", ACME)).json();
    const hubDb = openDb(":memory:");
    const link = new ProviderLink(hubDb);
    const { hubId } = await link.enrol({ backend: url, code: install.code, hubVersion: "0.1.0" });

    await post("/api/hubs/revoke", { hubId });
    assert.equal(await link.checkin({ hubVersion: "0.1.0", floors: 1, staff: 1 }), "revoked");
    const stopped = link.status();
    assert.equal(stopped.enrolled, false);
    assert.equal(stopped.revoked, true);
    assert.equal(stopped.hubId, hubId);
    assert.equal(stopped.url, url);
    assert.equal(stopped.tenantId, tenant.id);
    assert.equal(JSON.stringify(stopped).includes("credential"), false);
    assert.equal(await link.checkin({ hubVersion: "0.1.0", floors: 1, staff: 1 }), "not_enrolled");

    const fresh = (await (await post("/api/tenant/code", { tenantId: tenant.id })).json()).install;
    const again = await link.enrol({ backend: url, code: fresh.code, hubVersion: "0.1.0" });
    assert.notEqual(again.hubId, hubId);
    assert.equal(link.status().enrolled, true);
    assert.equal(link.status().revoked, false);
    assert.equal(await link.verify(), true);
    hubDb.close();
  } finally {
    await new Promise((r) => { server.close(r); server.closeAllConnections(); });
  }
});

test("enrol refuses a second time until the hub is revoked or --replace is passed", async () => {
  const { app, post, call } = backend();
  const server = await serve(app, { host: "127.0.0.1", port: 0 });
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const { tenant, install } = await (await post("/api/tenants", ACME)).json();
    const other = await (await post("/api/tenants", { ...ACME, name: "Bolt Electric" })).json();
    const hubDb = openDb(":memory:");
    const link = new ProviderLink(hubDb);
    const first = await link.enrol({ backend: url, code: install.code, hubVersion: "0.1.0" });
    const oldCredential = hubDb.prepare("SELECT value FROM meta WHERE key = ?").get("provider_credential").value;
    const stranger = await (await post("/api/hub/enrol", { code: other.install.code }, JSON_TYPE)).json();

    const second = (await (await post("/api/tenant/code", { tenantId: tenant.id })).json()).install;
    await assert.rejects(link.enrol({ backend: url, code: second.code, hubVersion: "0.1.0" }), /already enrolled/);
    assert.equal((await call("/api/hub/me", { headers: { authorization: `Bearer ${oldCredential}` } })).status, 200, "a refused enrol does not spend the new code or drop the live credential");

    const replaced = await link.enrol({ backend: url, code: second.code, hubVersion: "0.1.0", replace: true });
    assert.notEqual(replaced.hubId, first.hubId);
    assert.equal(link.status().enrolled, true);
    assert.equal(link.status().hubId, replaced.hubId);
    assert.notEqual(hubDb.prepare("SELECT value FROM meta WHERE key = ?").get("provider_credential").value, oldCredential);
    assert.equal(await link.verify(), true);
    assert.equal((await call("/api/hub/me", { headers: { authorization: `Bearer ${oldCredential}` } })).status, 401);
    assert.equal((await call("/api/hub/me", { headers: { authorization: `Bearer ${stranger.credential}` } })).status, 200, "a credential from another tenant is not retired");
    const detail = await (await call(`/api/tenant?id=${tenant.id}`, { headers: OP })).json();
    assert.equal(detail.hubs.find((h) => h.id === first.hubId).revokedBy, replaced.hubId);
    assert.equal(detail.hubs.find((h) => h.id === replaced.hubId).revokedAt, null);
    hubDb.close();
  } finally {
    await new Promise((r) => { server.close(r); server.closeAllConnections(); });
  }
});

// Tenant changes that take several statements commit together or not at all.
// A failure part way (here, one statement made to throw) must leave the
// tenant exactly as it was.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate } from "../src/db.js";
import { testDb } from "./db.js";
import { createTenants } from "../src/tenants.js";

const OPERATOR = "owner@example.com";
const ACME = { name: "Acme Plumbing", accent: "#0f6e6a", contactName: "Pat Doe", contactEmail: "pat@acme.example" };

let db;
before(async () => {
  db = await testDb();
  await migrate(db);
});
after(() => db.close());

// The same database, except that a statement matching pattern throws, inside
// a transaction or out of one.
function failing(pattern) {
  const wrap = (query) => (text, params) => (pattern.test(text) ? Promise.reject(new Error("disk full")) : query(text, params));
  return { ...db, query: wrap(db.query), tx: (fn) => db.tx((query) => fn(wrap(query))) };
}

const count = async (sql, params) => Number((await db.query(sql, params)).rows[0].n);

test("creating a tenant leaves nothing behind when its install code cannot be issued", async () => {
  const before = await count("SELECT count(*) AS n FROM tenants");
  const tenants = createTenants({ db: failing(/INSERT INTO install_codes/) });
  await assert.rejects(tenants.create({ ...ACME, name: "Half Made Ltd" }, OPERATOR), /disk full/);
  assert.equal(await count("SELECT count(*) AS n FROM tenants"), before, "no tenant without a code");
  assert.equal(await count("SELECT count(*) AS n FROM records WHERE action = 'tenant.create' AND detail->>'name' = 'Half Made Ltd'"), 0);
});

test("archiving a tenant is undone entirely when a step fails, and its hub keeps working", async () => {
  const good = createTenants({ db });
  const { tenant, install } = await good.create(ACME, OPERATOR);
  const { credential } = await good.enrol({ code: install.code, hubVersion: "0.4.0" });
  await good.reissue(tenant.id, OPERATOR);

  const tenants = createTenants({ db: failing(/UPDATE install_codes SET expires_at/) });
  await assert.rejects(tenants.archive(tenant.id, OPERATOR), /disk full/);

  const row = (await db.query("SELECT archived_at FROM tenants WHERE id = $1", [tenant.id])).rows[0];
  assert.equal(row.archived_at, null, "the tenant is not archived");
  const hub = await good.hubFor(new Request("https://x", { headers: { authorization: `Bearer ${credential}` } }));
  assert.ok(hub, "the hub was not revoked");
  assert.equal(await count("SELECT count(*) AS n FROM install_codes WHERE tenant_id = $1 AND used_at IS NULL AND expires_at > now()", [tenant.id]), 1, "the open code still works");
  assert.equal(await count("SELECT count(*) AS n FROM records WHERE action IN ('hub.revoke', 'tenant.archive') AND (target = $1 OR detail->>'tenant' = $1)", [tenant.id]), 0);
});

test("a new ship token that cannot be stored leaves the old one working", async () => {
  const good = createTenants({ db });
  const { tenant } = await good.create({ ...ACME, name: "Boxed Ltd" }, OPERATOR);
  const { token } = await good.issueShip(tenant.id, OPERATOR);

  const tenants = createTenants({ db: failing(/INSERT INTO ship_tokens/) });
  await assert.rejects(tenants.issueShip(tenant.id, OPERATOR), /disk full/);
  assert.equal((await good.tenantForShip(token))?.id, tenant.id, "the earlier box can still arrive");
});

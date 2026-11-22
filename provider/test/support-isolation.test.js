// A hub can only collect, answer or end its own support sessions, never
// another tenant's, whatever grant id it sends.
import { test } from "node:test";
import assert from "node:assert/strict";
import { migrate } from "../src/db.js";
import { testDb } from "./db.js";
import { createSupport } from "../src/support.js";

async function setup() {
  const db = await testDb();
  await migrate(db);
  for (const t of ["ten_a", "ten_b"]) {
    await db.query("INSERT INTO tenants (id, name, accent, contact_name, contact_email, support, created_by) VALUES ($1, $1, '#000000', 'x', 'x@example.com', 'act', 'test')", [t]);
  }
  await db.query("INSERT INTO hubs (id, tenant_id, credential_hash) VALUES ('hub_a', 'ten_a', 'ha'), ('hub_b', 'ten_b', 'hb')");
  const relay = createSupport({ db, pollMs: 200, answerMs: 1500 });
  const hubA = { id: "hub_a", tenantId: "ten_a" };
  const hubB = { id: "hub_b", tenantId: "ten_b" };
  const grant = "sup_00000000000000aa";
  assert.deepEqual(await relay.hubOpen(hubA, { id: grant, level: "view", expiresAt: Date.now() + 3600_000 }), { ok: true });
  return { db, relay, hubA, hubB, grant };
}

test("another tenant's hub cannot answer or end a session it does not own", async () => {
  const { db, relay, hubA, hubB, grant } = await setup();
  try {
    const asked = relay.request({ grantId: grant, method: "GET", path: "/api/agents" }, "op@example.com");
    const polled = await relay.hubPoll(hubA, grant);
    const { reqId } = polled.requests[0];

    // Hub B knows the grant id and the request id, and still gets nowhere.
    assert.deepEqual(await relay.hubPoll(hubB, grant), { requests: [], ended: true });
    await relay.hubReply(hubB, { id: grant, reqId, status: 200, body: { forged: true } });
    await relay.hubEnd(hubB, { id: grant, reason: "gotcha" });
    const open = await db.query("SELECT ended_at FROM support_grants WHERE id = $1", [grant]);
    assert.equal(open.rows[0].ended_at, null, "the grant is still open");

    await relay.hubReply(hubA, { id: grant, reqId, status: 200, body: { real: true } });
    assert.deepEqual(await asked, { status: 200, body: { real: true } });
  } finally {
    await relay.hubEnd(hubA, { id: grant });
    await db.close();
  }
});

test("opening a new session ends requests still waiting on the one it replaces", async () => {
  const { db, relay, hubA, grant } = await setup();
  try {
    const asked = relay.request({ grantId: grant, method: "GET", path: "/api/agents" }, "op@example.com");
    await relay.hubPoll(hubA, grant);
    await relay.hubOpen(hubA, { id: "sup_00000000000000bb", level: "view", expiresAt: Date.now() + 3600_000 });
    const out = await asked;
    assert.equal(out.status, 410);
    assert.equal(out.body.why, "replaced");
  } finally {
    await relay.hubEnd(hubA, { id: "sup_00000000000000bb" });
    await db.close();
  }
});

test("a hub answer with a status a response cannot carry reaches the operator as 502, not a crash", async () => {
  const { db, relay, hubA, grant } = await setup();
  try {
    for (const [sent, want] of [[204, 502], [1000, 502], ["junk", 502], [304, 502], [404, 404], [200, 200]]) {
      const asked = relay.request({ grantId: grant, method: "GET", path: "/api/agents" }, "op@example.com");
      const { reqId } = (await relay.hubPoll(hubA, grant)).requests[0];
      await relay.hubReply(hubA, { id: grant, reqId, status: sent, body: { x: 1 } });
      const out = await asked;
      assert.equal(out.status, want, `hub sent ${sent}`);
      // The route turns this into a Response; it must not throw.
      new Response(JSON.stringify(out.body), { status: out.status });
    }
  } finally {
    await relay.hubEnd(hubA, { id: grant });
    await db.close();
  }
});

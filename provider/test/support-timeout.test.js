// A request the operator was told timed out must never reach the hub
// afterwards: with an "act" grant that would carry out an instruction the
// operator believes failed, and a retry would carry it out twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { migrate } from "../src/db.js";
import { testDb } from "./db.js";
import { createSupport } from "../src/support.js";

const GRANT = "sup_00000000000000cc";

async function setup() {
  const db = await testDb();
  await migrate(db);
  await db.query("INSERT INTO tenants (id, name, accent, contact_name, contact_email, support, created_by) VALUES ('ten_a', 'A', '#000000', 'x', 'x@example.com', 'act', 'test')");
  await db.query("INSERT INTO hubs (id, tenant_id, credential_hash) VALUES ('hub_a', 'ten_a', 'ha')");
  const relay = createSupport({ db, pollMs: 100, answerMs: 200 });
  const hub = { id: "hub_a", tenantId: "ten_a" };
  assert.deepEqual(await relay.hubOpen(hub, { id: GRANT, level: "act", expiresAt: Date.now() + 3600_000 }), { ok: true });
  return { db, relay, hub };
}

test("a request that timed out before the hub collected it is withdrawn", async () => {
  const { db, relay, hub } = await setup();
  try {
    const out = await relay.request({ grantId: GRANT, method: "POST", path: "/api/commands", body: { agent: "x" } }, "op@example.com");
    assert.equal(out.status, 504);
    assert.equal(out.body.error, "hub_did_not_answer");
    assert.equal(out.body.delivered, false, "the operator is told it never reached the hub");
    const later = await relay.hubPoll(hub, GRANT);
    assert.deepEqual(later.requests, [], "the hub is not handed a request the operator saw fail");
  } finally {
    await relay.hubEnd(hub, { id: GRANT });
    await db.close();
  }
});

test("a request the hub collected but did not answer in time says it may have run", async () => {
  const { db, relay, hub } = await setup();
  try {
    const asked = relay.request({ grantId: GRANT, method: "POST", path: "/api/commands", body: { agent: "x" } }, "op@example.com");
    const polled = await relay.hubPoll(hub, GRANT);
    assert.equal(polled.requests.length, 1);
    const out = await asked;
    assert.equal(out.status, 504);
    assert.equal(out.body.delivered, true, "the operator is told the hub had it, so a retry may repeat it");
    // A late answer is dropped quietly.
    assert.deepEqual(await relay.hubReply(hub, { id: GRANT, reqId: polled.requests[0].reqId, status: 200, body: {} }), { ok: true });
  } finally {
    await relay.hubEnd(hub, { id: GRANT });
    await db.close();
  }
});

// The hub's calls to the provider: they must give up when the provider never answers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { ProviderLink } from "../src/provider.js";

const ENROLLED = {
  hubId: "hub_1",
  credential: "c".repeat(43),
  tenant: { id: "ten_1", name: "Acme Plumbing", accent: "#0f6e6a", logo: null },
};

test("enrol and check-in fail in time when the provider never answers", async () => {
  const db = openDb(":memory:");
  let hang = true;
  const fetchImpl = () => (hang ? new Promise(() => {}) : Response.json(ENROLLED));
  const link = new ProviderLink(db, { fetchImpl, allowHttp: true, timeoutMs: 50 });
  const started = Date.now();
  await assert.rejects(link.enrol({ backend: "http://127.0.0.1:9", code: "GOOD", hubVersion: "0.1.0" }), /could not reach the backend/);
  assert.ok(Date.now() - started < 1000, "enrol gave up well under a second");

  hang = false;
  await link.enrol({ backend: "http://127.0.0.1:9", code: "GOOD", hubVersion: "0.1.0" });
  hang = true;
  const again = Date.now();
  assert.equal(await link.checkin({ hubVersion: "0.1.0", floors: 1, staff: 1 }), "unreachable");
  assert.ok(Date.now() - again < 1000, "check-in gave up well under a second");
  db.close();
});

test("support poll waits longer than the short timeout", async () => {
  const db = openDb(":memory:");
  const seen = [];
  const original = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    seen.push(ms);
    return new AbortController().signal;
  };
  try {
    const fetchImpl = (url) => Response.json(String(url).endsWith("/enrol") ? ENROLLED : { requests: [] });
    const link = new ProviderLink(db, { fetchImpl, allowHttp: true, timeoutMs: 15_000 });
    await link.enrol({ backend: "http://127.0.0.1:9", code: "GOOD", hubVersion: "0.1.0" });
    await link.supportPoll("sup_1");
    assert.ok(seen.includes(15_000), "a short call uses the short timeout");
    assert.ok(seen.some((ms) => ms >= 30_000), "the support poll waits at least 30 seconds");
  } finally {
    AbortSignal.timeout = original;
    db.close();
  }
});

test("a shipped box refuses an older provider before spending its code", async () => {
  const db = openDb(":memory:");
  const requests = [];
  const link = new ProviderLink(db, {
    shipToken: "x".repeat(32),
    fetchImpl: async (url) => {
      requests.push(String(url));
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });
  await assert.rejects(link.enrol({ backend: "https://provider.example", code: "CODE" }), /provider must be upgraded/);
  assert.deepEqual(requests, ["https://provider.example/api/hub/enrol-capabilities"]);
  db.close();
});

test("DNS resolution failures are distinguishable from other provider failures", async () => {
  const db = openDb(":memory:");
  const link = new ProviderLink(db, { fetchImpl: async () => { throw Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } }); } });
  assert.equal(await link.reach("https://provider.example"), "dns_error");
  db.close();
});

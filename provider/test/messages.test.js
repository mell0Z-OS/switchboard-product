// Email to a tenant's contact from the console, with a stand-in mail server.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { migrate } from "../src/db.js";
import { testDb } from "./db.js";
import { list } from "../src/records.js";
import { createTenants } from "../src/tenants.js";
import { createMail, smtpFromEnv } from "../src/mail.js";
import { createApp } from "../src/app.js";

const OPERATOR = "owner@example.com";
const LAN = { remoteAddress: "203.0.113.9" };
const OP = { "x-test-operator": "1", "content-type": "application/json" };
const FROM = "Switchboard <mail-bot@melltron.services>";

let db;
let tenants;
let acme;
before(async () => {
  db = await testDb();
  await migrate(db);
  tenants = createTenants({ db, publicUrl: "https://switchboard.example.com" });
  acme = (await tenants.create({ name: "Acme Plumbing", accent: "#0f6e6a", contactName: "Pat Doe", contactEmail: "pat@acme.example" }, OPERATOR)).tenant;
});
after(() => db.close());

const auth = { operator: async (request) => (request.headers.get("x-test-operator") ? { email: OPERATOR } : null) };

function backend(transport) {
  const mail = createMail({ db, transport, from: FROM, replyTo: "mail-bot@melltron.services" });
  const app = createApp({ db, auth, tenants, mail, version: "test" });
  const call = (path, init = { headers: OP }) => app.fetch(new Request(`https://console.example${path}`, init), LAN);
  const post = (path, body, headers = OP) => call(path, { method: "POST", headers, body: JSON.stringify(body) });
  return { call, post };
}

test("an operator's message goes to the tenant's contact, from the mailbox, and is recorded", async () => {
  const sent = [];
  const { call, post } = backend({ sendMail: async (m) => (sent.push(m), { messageId: "<1@melltron.services>" }) });
  const res = await post("/api/messages", { tenantId: acme.id, subject: "Welcome\r\nBcc: x@evil.example", text: "Your hub ships Monday." });
  assert.equal(res.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].from, FROM);
  assert.equal(sent[0].replyTo, "mail-bot@melltron.services");
  assert.deepEqual(sent[0].to, { name: "Pat Doe", address: "pat@acme.example" });
  assert.equal(sent[0].subject, "Welcome Bcc: x@evil.example");
  assert.match(sent[0].text, /^Your hub ships Monday\.\n\n-- \n/);

  const rec = (await list(db, { limit: 1 })).records[0];
  assert.equal(rec.action, "mail.send");
  assert.equal(rec.actor, OPERATOR);
  assert.equal(rec.target, acme.id);

  const out = await (await call(`/api/messages?tenant=${acme.id}`)).json();
  assert.equal(out.enabled, true);
  assert.equal(out.messages[0].state, "sent");
  assert.equal(out.messages[0].to, "pat@acme.example");
});

test("a refused send is kept as failed and reported", async () => {
  const { call, post } = backend({ sendMail: async () => { throw new Error("535 authentication failed"); } });
  const res = await post("/api/messages", { tenantId: acme.id, subject: "Hello", text: "Body" });
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, "send_failed");
  assert.equal((await list(db, { limit: 1 })).records[0].action, "mail.fail");
  const out = await (await call(`/api/messages?tenant=${acme.id}`)).json();
  assert.equal(out.messages[0].state, "failed");
  assert.match(out.messages[0].error, /535/);
});

test("without SMTP settings mail is off and nothing is sent", async () => {
  const { call, post } = backend(null);
  const res = await post("/api/messages", { tenantId: acme.id, subject: "Hello", text: "Body" });
  assert.equal(res.status, 503);
  assert.equal((await (await call(`/api/messages?tenant=${acme.id}`)).json()).enabled, false);
  assert.equal(await smtpFromEnv({ SMTP_HOST: "smtp.hostinger.com", SMTP_USER: "mail-bot@melltron.services" }), null);
});

test("empty fields, unknown and archived tenants, and non-operators are refused", async () => {
  const sent = [];
  const { post } = backend({ sendMail: async (m) => (sent.push(m), {}) });
  assert.equal((await (await post("/api/messages", { tenantId: acme.id, subject: " ", text: "Body" })).json()).error, "subject_required");
  assert.equal((await (await post("/api/messages", { tenantId: acme.id, subject: "Hi", text: "" })).json()).error, "text_required");
  assert.equal((await post("/api/messages", { tenantId: "nope", subject: "Hi", text: "Body" })).status, 404);
  assert.equal((await post("/api/messages", { tenantId: acme.id, subject: "Hi", text: "Body" }, { "content-type": "application/json" })).status, 403);
  const gone = (await tenants.create({ name: "Gone Ltd", accent: "#111111", contactName: "Sam", contactEmail: "sam@gone.example" }, OPERATOR)).tenant;
  await tenants.archive(gone.id, OPERATOR);
  assert.equal((await post("/api/messages", { tenantId: gone.id, subject: "Hi", text: "Body" })).status, 409);
  assert.equal(sent.length, 0);
});

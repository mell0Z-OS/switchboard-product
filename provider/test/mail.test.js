import { test, after } from "node:test";
import assert from "node:assert/strict";
import { migrate } from "../src/db.js";
import { testDb } from "./db.js";
import { createTenants } from "../src/tenants.js";
import { createMail, createMailBot, letterTransport, smtpFromEnv } from "../src/mail.js";
import { createApp } from "../src/app.js";


const JSON_TYPE = { "content-type": "application/json" };
const OP = { "x-test-operator": "1", ...JSON_TYPE };
const LAN = { remoteAddress: "203.0.113.9" };
const auth = { operator: async (request) => (request.headers.get("x-test-operator") ? { email: "owner@example.com" } : null) };

const open = [];
after(async () => { for (const db of open) await db.close(); });

async function backend(transport) {
  const db = await testDb();
  open.push(db);
  await migrate(db);
  const time = { now: Date.parse("2026-11-22T12:00:00Z") };
  const tenants = createTenants({ db, publicUrl: "https://hubs.example" });
  const sent = [];
  const mail = createMailBot({
    db,
    clock: () => time.now,
    remindMs: 24 * 3600_000,
    transport: transport || (async (letter) => {
      sent.push(letter);
      return { status: "sent" };
    }),
  });
  const manual = createMail({ db, transport: { sendMail: async () => ({}) }, from: "switchboard@example.com" });
  const app = createApp({ db, auth, tenants, mail: manual, mailbot: mail, clock: () => time.now, version: "test" });
  const post = (path, body, headers = OP) => app.fetch(new Request(`https://console.example${path}`, { method: "POST", headers, body: JSON.stringify(body) }), LAN);
  return { db, tenants, mail, post, sent, time };
}

const report = (over = {}) => ({
  phase: "ready",
  setupComplete: false,
  issues: ["no_computer"],
  counts: { computer: 0, printer: 1, router: 1 },
  ...over,
});

test("a box token lets the hub email the contact before enrolment, and a lie does not", async () => {
  const b = await backend();
  const created = await (await b.post("/api/tenants", { name: "Acme", accent: "#0f6e6a", contactName: "Pat", contactEmail: "pat@example.com" })).json();
  const message = await b.post("/api/messages", { tenantId: created.tenant.id, subject: "Hello", text: "Welcome" });
  assert.equal(message.status, 200);
  const ship = await (await b.post("/api/tenant/ship", { tenantId: created.tenant.id })).json();
  assert.equal(typeof ship.token, "string");

  const bad = await b.post("/api/hub/arrive", { shipToken: "not-a-real-token-at-all", install: report() }, JSON_TYPE);
  assert.equal(bad.status, 401);

  const arrive = await b.post("/api/hub/arrive", {
    shipToken: ship.token,
    install: { ...report(), devices: [{ name: "secret-host" }], notes: "send the payroll" },
  }, JSON_TYPE);
  assert.equal(arrive.status, 200);
  assert.equal(b.sent.length, 1);
  assert.equal(b.sent[0].to, "pat@example.com");
  assert.match(b.sent[0].subject, /not finished/);
  assert.match(b.sent[0].body, /Hello Pat/);
  assert.match(b.sent[0].body, /1 printer/);
  assert.equal(b.sent[0].body.includes("secret-host"), false);
  assert.equal(b.sent[0].body.includes("payroll"), false);

  const again = await b.post("/api/hub/arrive", { shipToken: ship.token, install: report() }, JSON_TYPE);
  assert.equal(again.status, 200);
  assert.equal(b.sent.length, 1);

  const firstLetter = (await b.db.query("SELECT created_at FROM letters ORDER BY id LIMIT 1")).rows[0];
  b.time.now = new Date(firstLetter.created_at).getTime() + 24 * 3600_000 + 1;
  await b.post("/api/hub/arrive", { shipToken: ship.token, install: report() }, JSON_TYPE);
  assert.equal(b.sent.length, 2);

  const replaced = await (await b.post("/api/tenant/ship", { tenantId: created.tenant.id })).json();
  const stale = await b.post("/api/hub/arrive", { shipToken: ship.token, install: report({ issues: ["disk_low"] }) }, JSON_TYPE);
  assert.equal(stale.status, 401);
  const fresh = await b.post("/api/hub/arrive", { shipToken: replaced.token, install: report({ issues: ["disk_low"] }) }, JSON_TYPE);
  assert.equal(fresh.status, 200);
  assert.match(b.sent.at(-1).body, /nearly out of disk/);
});

test("check-in keeps the letters going until setup is finished, then sends one last one", async () => {
  const b = await backend();
  const created = await (await b.post("/api/tenants", { name: "Acme", accent: "#0f6e6a", contactName: "Pat", contactEmail: "pat@example.com" })).json();
  const hub = await (await b.post("/api/hub/enrol", { code: created.install.code, hubVersion: "0.1.0" }, JSON_TYPE)).json();
  const as = { authorization: `Bearer ${hub.credential}`, ...JSON_TYPE };

  const progress = await b.post("/api/hub/checkin", {
    hubVersion: "0.1.0", floors: 0, staff: 0,
    install: report(),
    staffNames: ["secret-host"],
  }, as);
  assert.equal(progress.status, 200);
  assert.equal(b.sent.length, 1);

  const stored = JSON.stringify((await b.db.query("SELECT subject, body, kind FROM letters")).rows);
  assert.equal(stored.includes("secret-host"), false);

  await b.post("/api/hub/checkin", { hubVersion: "0.1.0", floors: 0, staff: 0, install: { ...report(), setupComplete: true, phase: "complete", issues: [] } }, as);
  assert.equal(b.sent.length, 2);
  assert.equal(b.sent[1].subject, "Switchboard is set up");
  assert.match(b.sent[1].body, /stop now/);

  await b.post("/api/hub/checkin", { hubVersion: "0.1.0", floors: 0, staff: 0, install: { ...report(), setupComplete: true, phase: "complete", issues: [] } }, as);
  assert.equal(b.sent.length, 2);

  const row = (await b.db.query("SELECT floor_count, staff_count FROM hubs WHERE id = $1", [hub.hubId])).rows[0];
  assert.deepEqual([row.floor_count, row.staff_count], [0, 0]);
});

// One mail setup for both console email and mail-bot: either form turns both on.
test("SMTP_URL alone sets up the same mailbox console email uses", async () => {
  const smtp = await smtpFromEnv({ SMTP_URL: "smtp://mail-bot%40melltron.services:s%40cret@smtp.example.com", MAIL_FROM: "Switchboard <mail-bot@melltron.services>" });
  const o = smtp.transport.options;
  assert.deepEqual([o.host, o.port, o.secure, o.requireTLS], ["smtp.example.com", 587, false, true], "smtp:// insists on STARTTLS");
  assert.deepEqual(o.auth, { user: "mail-bot@melltron.services", pass: "s@cret" });
  assert.equal(smtp.from, "Switchboard <mail-bot@melltron.services>");
  assert.equal(smtp.replyTo, "mail-bot@melltron.services");

  const tls = (await smtpFromEnv({ SMTP_URL: "smtps://u:p@smtp.example.com" })).transport.options;
  assert.deepEqual([tls.port, tls.secure], [465, true]);
});

test("SMTP_HOST settings and SMTP_URL together, or a bad URL, refuse to start", async () => {
  await assert.rejects(smtpFromEnv({ SMTP_URL: "smtp://u:p@a.example", SMTP_HOST: "b.example", SMTP_USER: "u", SMTP_PASS: "p" }), /not both/);
  await assert.rejects(smtpFromEnv({ SMTP_URL: "http://a.example" }), /smtp:\/\/ or smtps:\/\//);
  await assert.rejects(smtpFromEnv({ SMTP_URL: "not a url" }), /not a URL/);
});

test("mail-bot sends through the shared mailbox, and keeps letters when mail is off", async () => {
  const sent = [];
  const send = letterTransport({ transport: { sendMail: async (m) => (sent.push(m), {}) }, from: "Switchboard <mail-bot@melltron.services>", replyTo: "mail-bot@melltron.services" });
  assert.deepEqual(await send({ to: "pat@example.com", subject: "Hello", body: "a line" }), { status: "sent" });
  assert.equal(sent.length, 1);
  const { from, replyTo, to, subject, text, html } = sent[0];
  assert.deepEqual({ from, replyTo, to, subject }, { from: "Switchboard <mail-bot@melltron.services>", replyTo: "mail-bot@melltron.services", to: "pat@example.com", subject: "Hello" });
  assert.match(text, /^a line\n\n-- \nThanks for your interest in the Switchboard,\n/);
  assert.match(html, /<p[^>]*>a line<\/p>/);
  assert.deepEqual(await letterTransport(null)({ to: "pat@example.com", subject: "Hello", body: "a line" }), { status: "held" });
});

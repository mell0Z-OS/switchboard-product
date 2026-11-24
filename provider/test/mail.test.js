import { test, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { migrate } from "../src/db.js";
import { testDb } from "./db.js";
import { createTenants } from "../src/tenants.js";
import { createMail, createMailBot } from "../src/mail.js";
import { createApp } from "../src/app.js";
import { sendSmtp } from "../src/smtp.js";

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

test("smtp sends one plain letter and insists on STARTTLS", async () => {
  const server = net.createServer((socket) => {
    let mode = "greet";
    let data = "";
    socket.write("220 ready\r\n");
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      const line = data.trim().split(/\r?\n/).at(-1);
      const reply = (text) => socket.write(`${text}\r\n`);
      if (mode === "data") {
        if (data.endsWith("\r\n.\r\n")) {
          assert.match(data, /Subject: Hello/);
          assert.match(data, /a line/);
          reply("250 queued");
          mode = "done";
          data = "";
        }
        return;
      }
      data = "";
      if (line.startsWith("EHLO") && mode === "greet") reply("250-switchboard\r\n250-STARTTLS\r\n250 AUTH LOGIN");
      else if (line === "STARTTLS") {
        reply("220 go ahead");
        mode = "secure";
      } else if (line.startsWith("EHLO") && mode === "secure") reply("250-switchboard\r\n250 AUTH LOGIN");
      else if (line === "AUTH LOGIN") reply("334 user");
      else if (line === Buffer.from("mailer").toString("base64")) reply("334 pass");
      else if (line === Buffer.from("secret").toString("base64")) reply("235 ok");
      else if (line.startsWith("MAIL FROM")) {
        assert.equal(line, "MAIL FROM:<switchboard@example.com>");
        reply("250 ok");
      }
      else if (line.startsWith("RCPT TO")) reply("250 ok");
      else if (line === "DATA") {
        reply("354 go on");
        mode = "data";
      } else if (line === "QUIT") reply("221 bye");
      else reply("500 no");
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  try {
    await sendSmtp({
      url: `smtp://mailer:secret@127.0.0.1:${port}`,
      from: "Switchboard <switchboard@example.com>",
      to: "pat@example.com",
      subject: "Hello",
      body: "a line",
      upgrade: async (plain) => plain,
    });
  } finally {
    server.close();
  }
});

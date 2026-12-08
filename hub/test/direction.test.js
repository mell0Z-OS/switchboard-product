// Direction: who sent each work order, sign-offs by role, and what a floor
// says each member of staff can be told to do.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Auth } from "../src/auth.js";
import { createApp } from "../src/app.js";
import { holdReason } from "../src/signoff.js";
import { capabilities } from "../../floor/floor.mjs";

const TOKEN = "laptop-dev-token-0000000000000000";
const HQ = "hq-dev-token-00000000000000000000";
const PASSWORD = "correct horse battery";
const JSON_TYPE = { "content-type": "application/json" };
const LAN = { remoteAddress: "192.168.1.50" };
const BOT = { name: "filekeeper-bot", status: "running" };

async function hub() {
  const db = openDb(":memory:");
  const auth = new Auth(db);
  auth.importFloor("laptop", TOKEN);
  auth.importFloor("hq", HQ);
  await auth.addUser({ username: "ethan", displayName: "Ethan", role: "owner", password: PASSWORD });
  await auth.addUser({ username: "sam", displayName: "Sam", role: "manager", password: PASSWORD });
  const app = createApp({ registry: new Registry(db), auth, version: "test" });
  const call = (path, init) => app.fetch(new Request(`http://hub.lan:7420${path}`, init), LAN);
  const signIn = async (username) => {
    const res = await call("/api/login", { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ username, password: PASSWORD }) });
    return { cookie: res.headers.get("set-cookie").split(";")[0], ...JSON_TYPE };
  };
  const report = (body, token = TOKEN) => call("/api/report", { method: "POST", headers: { authorization: `Bearer ${token}`, ...JSON_TYPE }, body: JSON.stringify(body) });
  const post = (path, body, headers) => call(path, { method: "POST", headers, body: JSON.stringify(body) });
  const orders = async (headers) => (await call("/api/commands", { headers })).json();
  const delivered = async (token = TOKEN) => (await (await report({}, token)).json()).commands;
  return { call, report, post, orders, delivered, owner: await signIn("ethan"), manager: await signIn("sam") };
}

test("which orders wait for the owner", () => {
  const manager = (action, message) => holdReason({ role: "manager", action, message });
  assert.equal(manager("stop"), "stops staff");
  assert.equal(manager("restart"), "starts staff over");
  assert.equal(manager("broadcast", "lunch at noon"), "goes to all staff");
  assert.equal(manager("direct", "Send the weekly summary to the whole family list."), "may send something outside the company");
  assert.equal(manager("direct", "delete everything in Downloads"), "may delete something");
  assert.equal(manager("direct", "Pay the plumber's invoice"), "may spend money");
  assert.equal(manager("direct", "rotate the API key"), "touches passwords or keys");
  assert.equal(manager("direct", "deploy the site"), "may ship or install a change");
  for (const plain of ["How far along are you?", "Leave the Photos folder alone and finish the rest.", "Put the files in order", "Summarise yesterday's notes"]) {
    assert.equal(manager("direct", plain), null, plain);
  }
  // The owner never waits for themselves.
  for (const action of ["stop", "restart", "broadcast", "direct"]) {
    assert.equal(holdReason({ role: "owner", action, message: "delete and send and pay" }), null);
  }
});

test("a lead order to staff who apply changes always waits", () => {
  const lead = { appliesChanges: true, followUp: false, askerRole: "owner" };
  assert.equal(holdReason({ role: "owner", action: "direct", message: "Apply x.md", lead }), "applies a change");
  // Even a plain instruction, and even when the lead was asked by the owner.
  assert.equal(holdReason({ role: "owner", action: "direct", message: "check network-bot timers", lead }), "applies a change");
  assert.equal(holdReason({ role: "manager", action: "direct", message: "Apply x.md", lead: { ...lead, askerRole: "manager" } }), "applies a change");
});

test("a lead order written during a follow-up always waits", () => {
  const lead = { appliesChanges: false, followUp: true, askerRole: "owner" };
  assert.equal(holdReason({ role: "owner", action: "direct", message: "check the logs", lead }), "written while summing up results");
  // Applying a change is named first when both are true.
  assert.equal(holdReason({ role: "owner", action: "direct", message: "check the logs", lead: { ...lead, appliesChanges: true } }), "applies a change");
});

test("a lead order the hub could not tie to one reply always waits", () => {
  const lead = { appliesChanges: false, followUp: false, unsure: true, askerRole: "owner" };
  assert.equal(holdReason({ role: "owner", action: "direct", message: "check the logs", lead }), "could not tell which reply wrote it");
  assert.equal(holdReason({ role: "owner", action: "direct", message: "check the logs", lead: { ...lead, followUp: true } }), "written while summing up results");
});

test("a lead order from a manager's question holds like the manager's", () => {
  const asked = (message, askerRole) => holdReason({ role: "owner", action: "direct", message, lead: { appliesChanges: false, followUp: false, askerRole } });
  for (const message of ["deploy the fix", "delete the old logs", "rotate the API key", "check network-bot timers"]) {
    assert.equal(asked(message, "manager"), holdReason({ role: "manager", action: "direct", message }), message);
  }
  // The owner asking does not loosen it: the lead is held as a manager either way.
  for (const message of ["deploy the fix", "check network-bot timers"]) {
    assert.equal(asked(message, "owner"), asked(message, "manager"), message);
  }
  // Nor does the role passed in, or the kind of order.
  for (const action of ["stop", "restart", "broadcast"]) {
    assert.equal(holdReason({ role: "owner", action, lead: { appliesChanges: false, followUp: false, askerRole: "owner" } }), holdReason({ role: "manager", action }), action);
  }
});

test("a plain low-risk lead order goes straight out", () => {
  for (const askerRole of ["owner", "manager", null]) {
    assert.equal(holdReason({ role: "owner", action: "direct", message: "check network-bot timers", lead: { appliesChanges: false, followUp: false, askerRole } }), null, String(askerRole));
  }
});

test("every work order shows who sent it", async () => {
  const h = await hub();
  await h.report({ agents: [BOT] });
  await h.post("/api/commands", { action: "direct", agentId: "laptop/filekeeper-bot", message: "How far along are you?" }, h.manager);
  await h.post("/api/commands", { action: "restart", agentId: "laptop/filekeeper-bot" }, h.owner);
  const { commands } = await h.orders(h.manager);
  assert.deepEqual(commands.map((c) => [c.action, c.sentBy, c.sentByName, c.sentRole, c.state]), [
    ["restart", "ethan", "Ethan", "owner", "queued"],
    ["direct", "sam", "Sam", "manager", "queued"],
  ]);
  // The floor is never told who sent an order, only what to do.
  const sent = await h.delivered();
  assert.deepEqual(Object.keys(sent[0]).sort(), ["action", "agent", "agentId", "conversation", "id", "message"]);
});

test("a manager's risky instruction waits for the owner's sign-off", async () => {
  const h = await hub();
  await h.report({ agents: [BOT] });
  const res = await h.post("/api/commands", { action: "direct", agentId: "laptop/filekeeper-bot", message: "Send the weekly summary to the whole family list." }, h.manager);
  assert.equal(res.status, 200);
  const made = await res.json();
  assert.equal(made.held, true);
  const id = made.commands[0].id;
  assert.deepEqual([made.commands[0].state, made.commands[0].risk], ["pending", "may send something outside the company"]);

  // Not delivered while it waits, however often the floor checks in.
  assert.deepEqual(await h.delivered(), []);
  assert.deepEqual(await h.delivered(), []);
  const waiting = await h.orders(h.owner);
  assert.deepEqual(waiting.pending.map((c) => [c.id, c.sentByName]), [[id, "Sam"]]);

  // The manager cannot sign off their own order; nor can anyone signed out.
  const self = await h.post("/api/signoff", { id, approve: true }, h.manager);
  assert.deepEqual([self.status, (await self.json()).error], [403, "owner_only"]);
  assert.equal((await h.post("/api/signoff", { id, approve: true }, JSON_TYPE)).status, 403);
  assert.deepEqual(await h.delivered(), []);

  const ok = await h.post("/api/signoff", { id, approve: true }, h.owner);
  assert.deepEqual(await ok.json(), { ok: true, decided: 1, state: "queued" });
  const sent = await h.delivered();
  assert.deepEqual(sent.map((c) => [c.id, c.message]), [[id, "Send the weekly summary to the whole family list."]]);
  const after = (await h.orders(h.owner)).commands[0];
  assert.deepEqual([after.state, after.sentBy, after.decidedBy], ["queued", "sam", "ethan"]);
  assert.equal((await h.orders(h.owner)).pending.length, 0);

  // Deciding twice, or deciding something that is not there, is refused.
  assert.equal((await h.post("/api/signoff", { id, approve: false }, h.owner)).status, 409);
  assert.equal((await h.post("/api/signoff", { id: "cmd_missing", approve: true }, h.owner)).status, 404);
  assert.equal((await h.post("/api/signoff", { id }, h.owner)).status, 400);
});

test("a declined order is never delivered and says who declined it", async () => {
  const h = await hub();
  await h.report({ agents: [BOT] });
  const id = (await (await h.post("/api/commands", { action: "stop", agentId: "laptop/filekeeper-bot" }, h.manager)).json()).commands[0].id;
  assert.equal((await h.post("/api/signoff", { id, approve: false }, h.owner)).status, 200);
  assert.deepEqual(await h.delivered(), []);
  const row = (await h.orders(h.manager)).commands[0];
  assert.deepEqual([row.state, row.ok, row.output, row.decidedBy, row.risk], ["declined", false, "Declined by Ethan", "ethan", "stops staff"]);
  // A floor cannot revive it, or jump a waiting order, by reporting a result or an ack.
  await h.report({ acks: [id], results: [{ id, ok: true, output: "did it anyway" }] });
  assert.deepEqual([(await h.orders(h.manager)).commands[0].state, (await h.orders(h.manager)).commands[0].output], ["declined", "Declined by Ethan"]);
  const waiting = (await (await h.post("/api/commands", { action: "stop", agentId: "laptop/filekeeper-bot" }, h.manager)).json()).commands[0].id;
  await h.report({ acks: [waiting], results: [{ id: waiting, ok: true, output: "jumped the queue" }] });
  assert.equal((await h.orders(h.manager)).commands[0].state, "pending");
});

test("the owner's orders and a manager's plain instructions go straight through", async () => {
  const h = await hub();
  await h.report({ agents: [BOT] });
  const plain = await (await h.post("/api/commands", { action: "direct", agentId: "laptop/filekeeper-bot", message: "How far along are you?" }, h.manager)).json();
  const owners = await (await h.post("/api/commands", { action: "direct", agentId: "laptop/filekeeper-bot", message: "Delete the old backups and send me the list." }, h.owner)).json();
  assert.deepEqual([plain.held, owners.held, owners.commands[0].risk], [false, false, null]);
  assert.equal((await h.delivered()).length, 2);
});

test("a manager's all-staff memo is signed off or declined as a whole", async () => {
  const h = await hub();
  await h.report({ agents: [BOT, { name: "notes-bot", status: "running" }] });
  await h.report({ agents: [{ name: "clerk", status: "running" }] }, HQ);
  const memo = await (await h.post("/api/commands", { action: "broadcast", message: "Building maintenance at 6pm." }, h.manager)).json();
  assert.equal(memo.held, true);
  assert.equal(memo.commands.length, 3);
  assert.equal(new Set(memo.commands.map((c) => c.batch)).size, 1);
  assert.deepEqual([await h.delivered(), await h.delivered(HQ)], [[], []]);

  // Signing off any one of them releases all of them.
  const out = await (await h.post("/api/signoff", { id: memo.commands[1].id, approve: true }, h.owner)).json();
  assert.equal(out.decided, 3);
  assert.equal((await h.delivered()).length, 2);
  assert.equal((await h.delivered(HQ)).length, 1);

  const second = await (await h.post("/api/commands", { action: "broadcast", message: "Never mind." }, h.manager)).json();
  assert.equal((await (await h.post("/api/signoff", { id: second.commands[0].id, approve: false }, h.owner)).json()).decided, 3);
  assert.equal((await h.orders(h.owner)).commands.filter((c) => c.state === "declined").length, 3);

  // The owner's memo is not held, and its commands are not tied to the manager's.
  const direct = await (await h.post("/api/commands", { action: "broadcast", message: "Stand up." }, h.owner)).json();
  assert.equal(direct.held, false);
});

test("a floor says what each member of staff can be told to do, and the hub holds to it", async () => {
  assert.deepEqual(capabilities({ unit: "bot", hooks: {} }), ["stop", "restart"]);
  assert.deepEqual(capabilities({ messageUrl: "http://127.0.0.1:3000/x", pm2: "bot" }), ["direct", "stop", "restart"]);
  assert.deepEqual(capabilities({ hooks: { direct: ["cat"], restart: ["true"] } }), ["direct", "restart"]);
  assert.deepEqual(capabilities({ hooks: {} }), []);

  const h = await hub();
  await h.report({ agents: [
    { name: "listener", status: "running", can: ["direct", "launch-missiles"] },
    { name: "service", status: "running", can: ["stop", "restart"] },
    { name: "Claude Code", source: "claude-code", status: "running", can: [] },
    { name: "old-reporter", status: "running" },
  ] });
  const agents = Object.fromEntries((await (await h.call("/api/agents", { headers: h.owner })).json()).agents.map((a) => [a.name, a.can]));
  assert.deepEqual(agents, { listener: ["direct"], service: ["stop", "restart"], "Claude Code": [], "old-reporter": null });

  const tell = async (agentId, action) => {
    const res = await h.post("/api/commands", { action, agentId, message: "hello" }, h.owner);
    return res.status === 200 ? "ok" : (await res.json()).error;
  };
  assert.equal(await tell("laptop/listener", "direct"), "ok");
  assert.equal(await tell("laptop/listener", "stop"), "cannot_do_that");
  assert.equal(await tell("laptop/service", "restart"), "ok");
  assert.equal(await tell("laptop/service", "direct"), "cannot_do_that");
  assert.equal(await tell("laptop/claude-code", "direct"), "cannot_do_that");
  // A floor that does not say (the lab reporter) is given the benefit of the doubt.
  assert.equal(await tell("laptop/old-reporter", "stop"), "ok");

  // An all-staff memo reaches only those who can take a message.
  const memo = await (await h.post("/api/commands", { action: "broadcast", message: "Stand up." }, h.owner)).json();
  assert.deepEqual(memo.commands.map((c) => c.agentName).sort(), ["listener", "old-reporter"]);
});

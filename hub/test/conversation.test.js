// The Conversation tab: messages to the lead, the queue, the lead's orders
// through sign-off, results, and the one follow-up. A fake floor plays the
// lead's machine through POST /api/report.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, tx } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Auth } from "../src/auth.js";
import { Site } from "../src/site.js";
import { createApp } from "../src/app.js";
import { RUN_LIMIT_MS } from "../src/runs.js";
import { Conversation, OUTBOX_MAX_AGE_MS } from "../src/conversation.js";
import { Lead } from "../src/lead.js";

const HQ = "mellonbot-dev-token-000000000000";
const LAB = "labfloor-dev-token-0000000000000";
const PASSWORD = "correct horse battery";
const JSON_TYPE = { "content-type": "application/json" };
const LAN = { remoteAddress: "192.168.1.50" };
const T = 1_700_000_000_000;

const staff = (name) => ({ name, status: "running", answers: true });
const HQ_AGENTS = ["chief-of-staff", "fleet-steward", "sentinel", "operator", "ups", "auditor"].map(staff);

async function setup() {
  const db = openDb(":memory:");
  const auth = new Auth(db, {});
  auth.importFloor("hq", HQ);
  auth.importFloor("lab", LAB);
  await auth.addUser({ username: "ethan", displayName: "Ethan", role: "owner", password: PASSWORD });
  await auth.addUser({ username: "sam", displayName: "Sam", role: "manager", password: PASSWORD });
  let now = T;
  const app = createApp({ registry: new Registry(db), auth, site: new Site(db), clock: () => now });
  const call = (path, init) => app.fetch(new Request(`http://hub.lan:7420${path}`, init), LAN);
  const login = async (username) => {
    const res = await call("/api/login", { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ username, password: PASSWORD }) });
    return res.headers.get("set-cookie").split(";")[0];
  };
  const as = (cookie) => ({
    get: (path) => call(path, { headers: { cookie } }),
    post: (path, body) => call(path, { method: "POST", headers: { ...JSON_TYPE, cookie }, body: JSON.stringify(body) }),
  });
  const floor = async (body, token = HQ) =>
    (await call("/api/report", { method: "POST", headers: { ...JSON_TYPE, authorization: `Bearer ${token}` }, body: JSON.stringify(body) })).json();
  await floor({ agents: HQ_AGENTS });
  await floor({ agents: [staff("lab-bot")] }, LAB);

  const owner = as(await login("ethan"));
  const sam = as(await login("sam"));
  await owner.post("/api/profile", { id: "hq/ups", kind: "equipment", note: "the UPS" });
  await owner.post("/api/settings/lead", { agentId: "hq/chief-of-staff" });

  const commandsTo = (agentId) => db.prepare("SELECT * FROM commands WHERE agent_id = ? ORDER BY seq").all(agentId);
  const lastTo = (agentId) => commandsTo(agentId).at(-1);
  const items = async () => (await (await owner.get("/api/conversation")).json()).items;
  const say = async (who, text) => (await who.post("/api/conversation", { text })).json();
  // The floor delivers an order and its hook starts the run.
  const start = async (id) => {
    await floor({ acks: [id] });
    await floor({ results: [{ id, ok: true, output: "started" }] });
  };
  const answer = (id, text) => floor({ answers: [{ id, text }] });
  const order = (file, to, text, extra = {}) => ({ file, to, text, why: "asked", mtime: now, ...extra });
  // The owner's message, sent to the lead and running.
  const asked = async (text = "Why did the timers skip?") => {
    const { item } = await say(owner, text);
    await start(item.commandId);
    return item;
  };
  return {
    db, call, floor, owner, sam, items, say, start, answer, order, asked, commandsTo, lastTo,
    tick: (ms) => { now += ms; },
    now: () => now,
  };
}

test("a message is sent to the lead and the answer comes back as a reply", async () => {
  const { owner, say, start, answer, items, lastTo } = await setup();
  const out = await say(owner, "Why did the timers skip?");
  assert.equal(out.item.state, "sent");
  const cmd = lastTo("hq/chief-of-staff");
  assert.deepEqual([cmd.action, cmd.message, cmd.conversation, cmd.sent_by, cmd.state], ["direct", "Why did the timers skip?", "message", "ethan", "queued"]);
  assert.equal(out.item.commandId, cmd.id);

  await start(cmd.id);
  let list = await (await owner.get("/api/conversation")).json();
  assert.equal(list.busy, true);
  assert.equal(list.lead.agentId, "hq/chief-of-staff");

  await answer(cmd.id, "They ran. The brief was stale.");
  const all = await items();
  assert.deepEqual(all.map((i) => [i.kind, i.state]), [["message", "answered"], ["reply", null]]);
  assert.deepEqual([all[1].text, all[1].who, all[1].parent, all[1].commandId], ["They ran. The brief was stale.", "hq/chief-of-staff", all[0].id, cmd.id]);

  list = await (await owner.get(`/api/conversation?after=${all[0].seq}`)).json();
  assert.deepEqual(list.items.map((i) => i.kind), ["reply"]);
  assert.equal(list.busy, false);

  assert.equal((await owner.post("/api/conversation", { text: "  " })).status, 400);
  assert.equal((await owner.post("/api/conversation", { text: "x".repeat(4001) })).status, 400);
  const long = await say(owner, "y".repeat(4000));
  assert.equal(long.item.text.length, 4000);
});

test("a second message waits until the lead's run ends", async () => {
  const { owner, say, start, answer, items, lastTo, commandsTo } = await setup();
  const first = (await say(owner, "First question")).item;
  await start(first.commandId);
  const second = (await say(owner, "Second question")).item;
  assert.equal(second.state, "waiting");
  assert.equal(commandsTo("hq/chief-of-staff").length, 1);

  await answer(first.commandId, "First answer");
  const now = (await items()).find((i) => i.id === second.id);
  assert.equal(now.state, "sent");
  assert.equal(lastTo("hq/chief-of-staff").message, "Second question");
});

test("the queue moves on after a run times out", async () => {
  const { owner, say, start, floor, tick, items, lastTo } = await setup();
  const first = (await say(owner, "First question")).item;
  await start(first.commandId);
  const second = (await say(owner, "Second question")).item;
  tick(RUN_LIMIT_MS);
  // The lead's floor has gone quiet; another floor's heartbeat is enough.
  await floor({ agents: [staff("lab-bot")] }, LAB);
  const all = await items();
  assert.equal(all.find((i) => i.id === first.id).state, "failed");
  assert.match(all.find((i) => i.kind === "reply").text, /no answer after 2 hours/i);
  assert.equal(all.find((i) => i.id === second.id).state, "sent");
  assert.equal(lastTo("hq/chief-of-staff").message, "Second question");
});

test("a low-risk lead order is sent; a risky one is held", async () => {
  const { asked, floor, order, lastTo, items } = await setup();
  const msg = await asked();
  const out = await floor({ outbox: [order("o1.json", "fleet-steward", "Check the timers"), order("o2.json", "sentinel", "Delete the old logs")] });
  assert.deepEqual(out.outbox, [{ file: "o1.json", result: "sent" }, { file: "o2.json", result: "sent" }]);

  const low = lastTo("hq/fleet-steward");
  assert.deepEqual([low.state, low.risk, low.sent_by, low.sent_by_name, low.sent_role, low.from_lead], ["queued", null, "lead:hq/chief-of-staff", "chief-of-staff (lead)", "manager", msg.id]);
  // The owner asked, yet the lead's order is held as a manager's would be.
  const risky = lastTo("hq/sentinel");
  assert.deepEqual([risky.state, risky.risk], ["pending", "may delete something"]);

  const orders = (await items()).filter((i) => i.kind === "order");
  assert.deepEqual(orders.map((o) => [o.whoName, o.state, o.note, o.parent]), [["fleet-steward", "sent", "asked", msg.id], ["sentinel", "held", "asked", msg.id]]);
  assert.equal(orders[1].command.risk, "may delete something");
});

test("an order to staff who apply changes is held as 'applies a change', even when the owner asked", async () => {
  const { owner, asked, floor, order, lastTo } = await setup();
  await owner.post("/api/settings/applies-changes", { agentIds: ["hq/operator"] });
  await asked();
  await floor({ outbox: [order("o1.json", "operator", "Apply the approved proposal")] });
  const cmd = lastTo("hq/operator");
  assert.deepEqual([cmd.state, cmd.risk], ["pending", "applies a change"]);
});

test("a sixth order in one reply is refused", async () => {
  const { asked, floor, order, commandsTo, items } = await setup();
  await asked();
  const files = [1, 2, 3, 4, 5, 6].map((n) => order(`o${n}.json`, "fleet-steward", `Check timer ${n}`));
  const out = await floor({ outbox: files });
  assert.deepEqual(out.outbox.map((r) => r.result), ["sent", "sent", "sent", "sent", "sent", "refused"]);
  assert.equal(out.outbox[5].reason, "more than 5 orders in one reply");
  // One goes now; the rest wait for fleet-steward's run to end.
  assert.equal(commandsTo("hq/fleet-steward").length, 1);
  const all = await items();
  assert.deepEqual(all.filter((i) => i.kind === "order").map((o) => o.state), ["sent", ...Array(4).fill("waiting for fleet-steward")]);
  assert.equal(all.filter((i) => i.kind === "refusal").length, 1);
});

test("a waiting order goes out when its member of staff's run ends", async () => {
  const { asked, floor, order, commandsTo, start, answer, items } = await setup();
  await asked();
  await floor({ outbox: [order("o1.json", "fleet-steward", "Check timer one"), order("o2.json", "fleet-steward", "Check timer two")] });
  const [first] = commandsTo("hq/fleet-steward");
  await start(first.id);
  await answer(first.id, "Timer one ran.\nDetails follow.");
  const sent = commandsTo("hq/fleet-steward");
  assert.deepEqual(sent.map((c) => c.message), ["Check timer one", "Check timer two"]);
  const all = await items();
  assert.deepEqual(all.filter((i) => i.kind === "order").map((o) => o.state), ["ended", "sent"]);
  const result = all.find((i) => i.kind === "result");
  assert.deepEqual([result.who, result.whoName, result.text, result.state, result.commandId], ["hq/fleet-steward", "fleet-steward", "Timer one ran.", "answered", first.id]);
});

test("an order to an unknown name, equipment, the lead itself or a shared name is refused and shown", async () => {
  const { owner, asked, floor, order, items, now } = await setup();
  await owner.post("/api/profile", { id: "hq/auditor", kind: "staff", displayName: "sentinel" });
  await asked();
  const out = await floor({
    outbox: [
      order("a.json", "ghost", "Check"),
      order("b.json", "ups", "Check"),
      order("c.json", "chief-of-staff", "Check"),
      order("d.json", "sentinel", "Check"),
      { file: "e.json", error: "bad_json", mtime: now() },
      order("f.json", "", "Check"),
    ],
  });
  assert.deepEqual(out.outbox, [
    { file: "a.json", result: "refused", reason: "no member of staff named ghost" },
    { file: "b.json", result: "refused", reason: "ups does not take instructions" },
    { file: "c.json", result: "refused", reason: "the lead cannot give itself orders" },
    { file: "d.json", result: "refused", reason: "more than one member of staff named sentinel" },
    { file: "e.json", result: "refused", reason: "not valid JSON" },
    { file: "f.json", result: "refused", reason: "needs to and text" },
  ]);
  const refusals = (await items()).filter((i) => i.kind === "refusal");
  assert.equal(refusals.length, 6);
  assert.deepEqual([refusals[0].whoName, refusals[0].text, refusals[0].state, refusals[0].note], ["ghost", "Check", "refused", "no member of staff named ghost"]);
});

test("a resent outbox file does not make a second order", async () => {
  const { asked, floor, order, commandsTo } = await setup();
  await asked();
  const o = order("o1.json", "fleet-steward", "Check the timers");
  await floor({ outbox: [o] });
  const again = await floor({ outbox: [o, order("ghost.json", "ghost", "x")] });
  const more = await floor({ outbox: [order("ghost.json", "ghost", "x")] });
  assert.deepEqual(again.outbox[0], { file: "o1.json", result: "sent" });
  assert.deepEqual(more.outbox, [{ file: "ghost.json", result: "refused", reason: "no member of staff named ghost" }]);
  assert.equal(commandsTo("hq/fleet-steward").length, 1);
  // A heartbeat with no outbox has nothing to say about it.
  assert.equal((await floor({ agents: HQ_AGENTS })).outbox, undefined);
});

test("an outbox file older than 10 minutes expires", async () => {
  const { asked, floor, order, now, commandsTo, items } = await setup();
  await asked();
  const out = await floor({ outbox: [order("old.json", "fleet-steward", "Check", { mtime: now() - OUTBOX_MAX_AGE_MS - 1 })] });
  assert.deepEqual(out.outbox, [{ file: "old.json", result: "expired", reason: "older than 10 minutes" }]);
  assert.equal(commandsTo("hq/fleet-steward").length, 0);
  assert.equal((await items()).find((i) => i.kind === "refusal").state, "expired");
});

test("outbox from another floor is refused", async () => {
  const { asked, floor, order, commandsTo } = await setup();
  await asked();
  const out = await floor({ outbox: [order("o1.json", "fleet-steward", "Check")] }, LAB);
  assert.deepEqual(out.outbox, [{ file: "o1.json", result: "refused", reason: "not the lead's floor" }]);
  assert.equal(commandsTo("hq/fleet-steward").length, 0);
});

test("one follow-up after all orders end, listing held ones as waiting on Ethan", async () => {
  const { owner, asked, floor, order, start, answer, items, lastTo, commandsTo } = await setup();
  await owner.post("/api/settings/applies-changes", { agentIds: ["hq/operator"] });
  const msg = await asked();
  await floor({ outbox: [order("o1.json", "fleet-steward", "Check the timers"), order("o2.json", "operator", "Apply the fix")] });
  await answer(msg.commandId, "Asking fleet-steward.");
  assert.equal((await items()).filter((i) => i.kind === "followup").length, 0);

  const steward = lastTo("hq/fleet-steward");
  await start(steward.id);
  await answer(steward.id, "Timers ran at 02:00 and 03:00.\nAll fine.");
  const follow = (await items()).filter((i) => i.kind === "followup");
  assert.equal(follow.length, 1);
  assert.equal(follow[0].parent, msg.id);
  assert.equal(follow[0].state, "sent");
  assert.match(follow[0].text, /fleet-steward: answered: Timers ran at 02:00 and 03:00\./);
  assert.match(follow[0].text, /operator: waiting on Ethan \(applies a change\)/);
  const sent = lastTo("hq/chief-of-staff");
  assert.deepEqual([sent.conversation, sent.id], ["followup", follow[0].commandId]);

  // The lead sums up; signing off the held order later brings its result,
  // never a second follow-up.
  await start(sent.id);
  await answer(sent.id, "They ran. Nothing to do.");
  const operator = lastTo("hq/operator");
  await owner.post("/api/signoff", { id: operator.id, approve: true });
  await start(operator.id);
  await answer(operator.id, "Applied.");
  const all = await items();
  assert.equal(all.filter((i) => i.kind === "followup").length, 1);
  assert.deepEqual(all.filter((i) => i.kind === "result").map((r) => [r.whoName, r.text]), [["fleet-steward", "Timers ran at 02:00 and 03:00."], ["operator", "Applied."]]);
  assert.equal(commandsTo("hq/chief-of-staff").length, 2);
});

test("orders written during the follow-up are held", async () => {
  const { asked, floor, order, start, answer, lastTo, items } = await setup();
  const msg = await asked();
  await floor({ outbox: [order("o1.json", "fleet-steward", "Check the timers")] });
  await answer(msg.commandId, "Asking.");
  const steward = lastTo("hq/fleet-steward");
  await start(steward.id);
  await answer(steward.id, "Ran.");
  const follow = lastTo("hq/chief-of-staff");
  assert.equal(follow.conversation, "followup");
  await start(follow.id);
  await floor({ outbox: [order("o2.json", "sentinel", "Check the firewall")] });
  const cmd = lastTo("hq/sentinel");
  const followRow = (await items()).find((i) => i.kind === "followup");
  assert.deepEqual([cmd.state, cmd.risk, cmd.from_lead], ["pending", "written while summing up results", followRow.id]);
});

test("changing the lead stops waiting messages; with no lead they wait", async () => {
  const { owner, say, start, items } = await setup();
  const first = (await say(owner, "First")).item;
  await start(first.commandId);
  const second = (await say(owner, "Second")).item;
  assert.equal(second.state, "waiting");
  await owner.post("/api/settings/lead", { agentId: "hq/fleet-steward" });
  let row = (await items()).find((i) => i.id === second.id);
  assert.deepEqual([row.state, row.note], ["not sent", "lead changed"]);

  await owner.post("/api/settings/lead", { agentId: null });
  const third = (await say(owner, "Third")).item;
  assert.equal(third.state, "waiting");
  const list = await (await owner.get("/api/conversation")).json();
  assert.equal(list.lead, null);
  // Clearing a lead that is already none changes nothing; the message waits on.
  assert.equal((await owner.post("/api/settings/lead", { agentId: null })).status, 200);
  row = (await items()).find((i) => i.id === third.id);
  assert.equal(row.state, "waiting");
});

test("start fresh marks the next message fresh", async () => {
  const { owner, say, start, answer, lastTo, items } = await setup();
  const res = await owner.post("/api/conversation/fresh", {});
  assert.equal((await res.json()).item.kind, "divider");
  const first = (await say(owner, "New topic")).item;
  assert.equal(lastTo("hq/chief-of-staff").conversation, "fresh");
  await start(first.commandId);
  await answer(first.commandId, "Ok");
  await say(owner, "Go on");
  assert.equal(lastTo("hq/chief-of-staff").conversation, "message");
  assert.equal((await items())[0].kind, "divider");
});

test("a manager's risky message waits for sign-off before reaching the lead", async () => {
  const { owner, sam, say, start, answer, items, commandsTo, call } = await setup();
  const risky = (await say(sam, "Delete the old logs")).item;
  assert.equal(risky.state, "held");
  const held = commandsTo("hq/chief-of-staff")[0];
  assert.deepEqual([held.state, held.risk, held.sent_by], ["pending", "may delete something", "sam"]);

  // A held message does not block the queue.
  const next = (await say(owner, "How are the timers?")).item;
  assert.equal(next.state, "sent");
  await start(next.commandId);
  await answer(next.commandId, "Fine.");

  await owner.post("/api/signoff", { id: held.id, approve: true });
  assert.equal((await items()).find((i) => i.id === risky.id).state, "sent");
  await start(held.id);
  await answer(held.id, "Deleted.");

  const declined = (await say(sam, "Send the report to the bank")).item;
  assert.equal(declined.state, "held");
  await owner.post("/api/signoff", { id: declined.commandId, approve: false });
  const all = await items();
  assert.equal(all.find((i) => i.id === declined.id).state, "failed");
  assert.match(all.find((i) => i.kind === "reply" && i.parent === declined.id).text, /Declined by Ethan/);

  // A stranger can neither read nor write.
  assert.equal((await call("/api/conversation")).status, 403);
  assert.equal((await call("/api/conversation", { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ text: "hi" }) })).status, 403);
});

test("a reused outbox name with a new mtime is a new order; a true resend is not", async () => {
  const { asked, floor, order, commandsTo, tick } = await setup();
  await asked();
  const first = order("o1.json", "fleet-steward", "Check timer one");
  await floor({ outbox: [first] });
  await floor({ outbox: [first] });
  assert.equal(commandsTo("hq/sentinel").length + commandsTo("hq/fleet-steward").length, 1);
  tick(1_000);
  // The floor renamed o1.json to o1.json.sent; the lead wrote a new o1.json.
  const out = await floor({ outbox: [order("o1.json", "sentinel", "Check the firewall")] });
  assert.deepEqual(out.outbox, [{ file: "o1.json", result: "sent" }]);
  assert.equal(commandsTo("hq/sentinel").length, 1);
  assert.equal(commandsTo("hq/fleet-steward").length, 1);
});

test("a follow-up is not sent to a lead chosen after the message was asked", async () => {
  const { owner, asked, floor, order, start, answer, items, lastTo, commandsTo } = await setup();
  const msg = await asked();
  await floor({ outbox: [order("o1.json", "fleet-steward", "Check the timers")] });
  await answer(msg.commandId, "Asking.");
  await owner.post("/api/settings/lead", { agentId: "hq/sentinel" });
  const steward = lastTo("hq/fleet-steward");
  await start(steward.id);
  await answer(steward.id, "Ran.");
  const follow = (await items()).find((i) => i.kind === "followup");
  assert.deepEqual([follow.state, follow.note], ["not sent", "lead changed"]);
  assert.equal(commandsTo("hq/sentinel").length, 0);
});

test("a missing work order never breaks a floor's report", async () => {
  const { db, asked, floor, order, start, answer, items, lastTo } = await setup();
  const msg = await asked();
  await floor({ outbox: [order("o1.json", "fleet-steward", "Check one"), order("o2.json", "fleet-steward", "Check two")] });
  // As if trimmed from history.
  db.prepare("DELETE FROM commands WHERE id = ?").run(msg.commandId);
  const steward = lastTo("hq/fleet-steward");
  await start(steward.id);
  const out = await answer(steward.id, "Ran.");
  assert.equal(out.ok, true);
  const orders = (await items()).filter((i) => i.kind === "order");
  assert.deepEqual(orders.map((o) => o.state), ["ended", "failed"]);
});

test("a manager-asked lead order is held whenever the manager's own order would be", async () => {
  const { sam, say, start, floor, order, lastTo } = await setup();
  const { item } = await say(sam, "Look into the timers");
  await start(item.commandId);
  const wordings = ["Check the timers", "Delete the old logs", "Send the summary to the bank", "Rotate the API key"];
  const targets = ["fleet-steward", "sentinel", "auditor", "operator"];
  for (const [n, text] of wordings.entries()) {
    const own = await (await sam.post("/api/commands", { action: "direct", agentId: "lab/lab-bot", message: text })).json();
    await floor({ outbox: [order(`w${n}.json`, targets[n], text)] });
    const lead = lastTo(`hq/${targets[n]}`);
    assert.equal(lead.risk, own.commands[0].risk, text);
    assert.equal(lead.state, own.commands[0].risk ? "pending" : "queued", text);
  }
});

test("a transaction inside another joins it, so the outbox mark and its order stand or fall together", () => {
  const db = openDb(":memory:");
  const mark = db.prepare("INSERT INTO outbox_seen (machine, file, at, result, mtime) VALUES ('hq', ?, 1, 'sent', 1)");
  assert.throws(() => tx(db, () => {
    tx(db, () => mark.run("inner.json"));
    mark.run("outer.json");
    throw new Error("crash");
  }));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM outbox_seen").get().n, 0);
  tx(db, () => tx(db, () => mark.run("ok.json")));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM outbox_seen").get().n, 1);
});

test("a transaction that could not begin leaves later ones whole", () => {
  const dir = mkdtempSync(join(tmpdir(), "sb-tx-"));
  const db = openDb(join(dir, "hub.db"));
  const other = openDb(join(dir, "hub.db"));
  other.exec("PRAGMA busy_timeout = 0");
  db.exec("PRAGMA busy_timeout = 0");
  other.exec("BEGIN IMMEDIATE");
  assert.throws(() => tx(db, () => {}), /locked|busy/i);
  other.exec("ROLLBACK");
  const mark = db.prepare("INSERT INTO outbox_seen (machine, file, at, result, mtime) VALUES ('hq', 'a.json', 1, 'sent', 1)");
  assert.throws(() => tx(db, () => {
    mark.run();
    throw new Error("crash");
  }));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM outbox_seen").get().n, 0);
  db.close();
  other.close();
  rmSync(dir, { recursive: true, force: true });
});

test("an outbox mtime that is not a whole number does not break the report", async () => {
  const { asked, floor, order, commandsTo } = await setup();
  await asked();
  const out = await floor({ outbox: [order("frac.json", "fleet-steward", "Check", { mtime: 1.5 }), order("huge.json", "sentinel", "Check", { mtime: 1e300 })] });
  assert.equal(out.ok, true);
  assert.deepEqual(out.outbox.map((r) => r.result), ["expired", "expired"]);
  assert.equal(commandsTo("hq/fleet-steward").length, 0);
});

test("without after, the newest 500 lines come back, oldest first; with after, the lines after it", async () => {
  const { owner, db, tick } = await setup();
  // 520 dividers: more than one page.
  for (let i = 0; i < 520; i++) {
    tick(1);
    await owner.post("/api/conversation/fresh", {});
  }
  const all = db.prepare("SELECT seq FROM conversation ORDER BY seq").all().map((r) => r.seq);
  assert.equal(all.length, 520);
  const list = await (await owner.get("/api/conversation")).json();
  assert.equal(list.items.length, 500);
  assert.deepEqual(list.items.map((i) => i.seq), all.slice(-500));
  // after keeps its meaning: the oldest lines after that seq.
  const after = await (await owner.get(`/api/conversation?after=${all[9]}`)).json();
  assert.deepEqual(after.items.map((i) => i.seq), all.slice(10, 510));
  const zero = await (await owner.get("/api/conversation?after=0")).json();
  assert.deepEqual(zero.items.map((i) => i.seq), all.slice(-500));
});

test("a member of staff absent when the owner saves keeps their applies-changes mark, so the lead's order to them is still held", async () => {
  const { owner, asked, floor, order, lastTo } = await setup();
  await owner.post("/api/settings/applies-changes", { agentIds: ["hq/operator"] });
  // operator drops out of the heartbeat; the page saves with its hidden mark kept.
  await floor({ agents: HQ_AGENTS.filter((a) => a.name !== "operator") });
  const res = await owner.post("/api/settings/applies-changes", { agentIds: ["hq/operator", "hq/fleet-steward", "hq/ghost"] });
  assert.deepEqual((await res.json()).appliesChanges, ["hq/operator", "hq/fleet-steward"]);
  await floor({ agents: HQ_AGENTS });
  await asked();
  await floor({ outbox: [order("o1.json", "operator", "Check the timers")] });
  const cmd = lastTo("hq/operator");
  assert.deepEqual([cmd.state, cmd.risk], ["pending", "applies a change"]);
});

test("reading the conversation ends a run past the time limit, even when no floor reports", async () => {
  const { owner, say, start, tick, items, lastTo } = await setup();
  const first = (await say(owner, "First question")).item;
  await start(first.commandId);
  const second = (await say(owner, "Second question")).item;
  tick(RUN_LIMIT_MS);
  // Every floor has gone quiet; the page polling the thread is enough.
  const all = await items();
  assert.equal(all.find((i) => i.id === first.id).state, "failed");
  assert.match(all.find((i) => i.kind === "reply").text, /no answer after 2 hours/i);
  assert.equal(all.find((i) => i.id === second.id).state, "sent");
  assert.equal(lastTo("hq/chief-of-staff").message, "Second question");
});

// A Conversation on its own registry, with one lead and two staff on hq.
function bareConversation() {
  const db = openDb(":memory:");
  const registry = new Registry(db);
  registry.report({ machine: "hq", agents: [staff("chief-of-staff"), staff("fleet-steward")], now: T });
  const agents = () => registry.agents(T).agents.map((a) => ({ ...a, displayName: a.name, kind: "staff" }));
  const conv = new Conversation({
    db, registry, lead: new Lead(db), agents, isStaff: () => true,
    usableLead: () => ({ agentId: "hq/chief-of-staff", name: "chief-of-staff", machine: "hq", answers: true }),
  });
  const count = (sql) => db.prepare(sql).get().n;
  return { db, registry, conv, count };
}

test("a crash in a pump pass leaves no work order behind without its line, and the next pass sends it once", () => {
  const { conv, count, db } = bareConversation();
  const set = conv.q.set;
  conv.q.set = { run: () => { throw new Error("crash"); } };
  assert.throws(() => conv.post({ text: "Why did the timers skip?", who: { username: "ethan", displayName: "Ethan" }, now: T }), /crash/);
  // The message is kept, waiting; the work order made before the crash is not.
  assert.equal(count("SELECT COUNT(*) AS n FROM commands"), 0);
  assert.equal(db.prepare("SELECT state FROM conversation WHERE kind = 'message'").get().state, "waiting");
  conv.q.set = set;
  conv.pump(T + 1);
  assert.equal(count("SELECT COUNT(*) AS n FROM commands"), 1);
  assert.equal(db.prepare("SELECT state FROM conversation WHERE kind = 'message'").get().state, "sent");
});

test("a crash while settling a turn keeps the turn open, so its reply is not lost", () => {
  const { conv, registry, count, db } = bareConversation();
  conv.post({ text: "Why?", who: { username: "ethan", displayName: "Ethan" }, now: T });
  const { command_id: id } = db.prepare("SELECT command_id FROM conversation WHERE kind = 'message'").get();
  registry.report({ machine: "hq", acks: [id], now: T + 1 });
  registry.report({ machine: "hq", results: [{ id, ok: true, output: "started" }], now: T + 2 });
  registry.report({ machine: "hq", answers: [{ id, text: "They ran." }], now: T + 3 });
  const add = conv.q.add;
  conv.q.add = { run: () => { throw new Error("crash"); } };
  assert.throws(() => conv.pump(T + 4), /crash/);
  assert.equal(db.prepare("SELECT state FROM conversation WHERE kind = 'message'").get().state, "sent");
  conv.q.add = add;
  conv.pump(T + 5);
  assert.equal(db.prepare("SELECT state FROM conversation WHERE kind = 'message'").get().state, "answered");
  assert.equal(count("SELECT COUNT(*) AS n FROM conversation WHERE kind = 'reply'"), 1);
});

test("an automatic follow-up after Start fresh does not use up the divider: the next message is still fresh", async () => {
  const { owner, asked, floor, order, start, answer, say, lastTo } = await setup();
  const msg = await asked();
  await floor({ outbox: [order("o1.json", "fleet-steward", "Check the timers")] });
  await answer(msg.commandId, "Asking fleet-steward.");
  await owner.post("/api/conversation/fresh", {});
  // Delegated work finishes after the divider, so the follow-up comes after it.
  const steward = lastTo("hq/fleet-steward");
  await start(steward.id);
  await answer(steward.id, "Ran.");
  const follow = lastTo("hq/chief-of-staff");
  assert.equal(follow.conversation, "followup");
  await start(follow.id);
  await answer(follow.id, "Done.");
  const next = (await say(owner, "New topic")).item;
  assert.equal(lastTo("hq/chief-of-staff").id, next.commandId);
  assert.equal(lastTo("hq/chief-of-staff").conversation, "fresh");
  await start(next.commandId);
  await answer(next.commandId, "Ok");
  await say(owner, "Go on");
  assert.equal(lastTo("hq/chief-of-staff").conversation, "message");
});

test("a follow-up stays within the work order limit and still lists every order, even after a 20 KB answer", async () => {
  const { asked, floor, order, start, answer, items, lastTo } = await setup();
  const msg = await asked();
  const names = ["fleet-steward", "sentinel", "operator", "auditor"];
  await floor({ outbox: names.map((n, i) => order(`o${i}.json`, n, `Check ${i}`)) });
  await answer(msg.commandId, "Asking.");
  for (const n of names) {
    const cmd = lastTo(`hq/${n}`);
    await start(cmd.id);
    await answer(cmd.id, `${n} says ${"x".repeat(20 * 1024)}`);
  }
  const follow = (await items()).find((i) => i.kind === "followup");
  const sent = lastTo("hq/chief-of-staff");
  assert.equal(sent.conversation, "followup");
  assert.ok(follow.text.length <= 4000, `follow-up was ${follow.text.length} characters`);
  // What the lead receives is what the thread shows: nothing clipped off the end.
  assert.equal(sent.message, follow.text);
  for (const n of names) assert.match(follow.text, new RegExp(`- ${n}: answered: ${n} says x+…`));
});

test("with many refused orders, the follow-up keeps every sent order and counts the refusals it had no room for", async () => {
  const { asked, floor, order, start, answer, items, lastTo } = await setup();
  const msg = await asked();
  const ghosts = Array.from({ length: 30 }, (_, i) => order(`g${i}.json`, `ghost-${i}-${"g".repeat(190)}`, "Check"));
  await floor({ outbox: [order("o1.json", "fleet-steward", "Check the timers"), ...ghosts] });
  await answer(msg.commandId, "Asking.");
  const steward = lastTo("hq/fleet-steward");
  await start(steward.id);
  await answer(steward.id, "Ran.");
  const follow = (await items()).find((i) => i.kind === "followup");
  assert.ok(follow.text.length <= 4000);
  assert.equal(lastTo("hq/chief-of-staff").message, follow.text);
  assert.match(follow.text, /- fleet-steward: answered: Ran\./);
  const shown = follow.text.split("\n").filter((l) => l.startsWith("- ghost-")).length;
  assert.ok(shown > 0 && shown < 30);
  assert.match(follow.text, new RegExp(`- and ${30 - shown} more not sent \\(refused or expired\\)$`));
});

test("a held message signed off while the lead is busy waits in the hub, then goes when the lead is free", async () => {
  const { owner, sam, say, start, answer, items, floor, commandsTo } = await setup();
  const risky = (await say(sam, "Delete the old logs")).item;
  const next = (await say(owner, "How are the timers?")).item;
  await start(next.commandId);
  const out = await (await owner.post("/api/signoff", { id: risky.commandId, approve: true })).json();
  assert.equal(out.state, "approved");
  const held = commandsTo("hq/chief-of-staff").find((c) => c.id === risky.commandId);
  assert.equal(held.state, "approved");
  // The floor is not given it while the lead's run goes on.
  assert.deepEqual((await floor({})).commands.map((c) => c.id), []);
  let row = (await items()).find((i) => i.id === risky.id);
  assert.deepEqual([row.state, row.command.state], ["sent", "approved"]);

  await answer(next.commandId, "Fine.");
  assert.equal(commandsTo("hq/chief-of-staff").find((c) => c.id === risky.commandId).state, "queued");
  assert.deepEqual((await floor({})).commands.map((c) => c.id), [risky.commandId]);
  row = (await items()).find((i) => i.id === risky.id);
  assert.deepEqual([row.state, row.command.state], ["sent", "queued"]);
});

test("a held lead order signed off while its member of staff is busy waits for them, and says so", async () => {
  const { owner, asked, floor, order, start, answer, items, lastTo, commandsTo } = await setup();
  const stateOf = (id) => commandsTo("hq/operator").find((c) => c.id === id).state;
  await owner.post("/api/settings/applies-changes", { agentIds: ["hq/operator"] });
  await asked();
  await floor({ outbox: [order("o1.json", "operator", "Apply the fix")] });
  const held = lastTo("hq/operator");
  assert.equal(held.state, "pending");
  // While it waits for sign-off, the owner gives operator other work.
  await owner.post("/api/commands", { action: "direct", agentId: "hq/operator", message: "Check the disks" });
  const busyWith = lastTo("hq/operator");
  await start(busyWith.id);
  await owner.post("/api/signoff", { id: held.id, approve: true });
  assert.equal(stateOf(held.id), "approved");
  let line = (await items()).find((i) => i.kind === "order");
  assert.equal(line.state, "waiting for operator");

  await answer(busyWith.id, "Disks fine.");
  assert.equal(stateOf(held.id), "queued");
  line = (await items()).find((i) => i.kind === "order");
  assert.equal(line.state, "sent");
  assert.deepEqual((await floor({})).commands.map((c) => c.id), [held.id]);
});

test("an ordinary Staff-page order signed off while its member of staff is busy is delivered at once", async () => {
  const { owner, sam, start, lastTo } = await setup();
  await owner.post("/api/commands", { action: "direct", agentId: "hq/sentinel", message: "Audit the firewall" });
  await start(lastTo("hq/sentinel").id);
  await sam.post("/api/commands", { action: "direct", agentId: "hq/sentinel", message: "Delete the old logs" });
  const risky = lastTo("hq/sentinel");
  assert.equal(risky.state, "pending");
  const out = await (await owner.post("/api/signoff", { id: risky.id, approve: true })).json();
  assert.equal(out.state, "queued");
  assert.equal(lastTo("hq/sentinel").state, "queued");
});

// The first message's delegation has run its course and the lead has summed
// up; a second message is then asked. Returns both turns' rows.
async function afterFollowUp(h) {
  const { asked, floor, order, start, answer, say, owner, lastTo, items } = h;
  const msg = await asked();
  await floor({ outbox: [order("o1.json", "fleet-steward", "Check the timers")] });
  await answer(msg.commandId, "Asking fleet-steward.");
  const steward = lastTo("hq/fleet-steward");
  await start(steward.id);
  await answer(steward.id, "Ran.");
  const follow = lastTo("hq/chief-of-staff");
  assert.equal(follow.conversation, "followup");
  await start(follow.id);
  await answer(follow.id, "All fine.");
  const second = (await say(owner, "How are the backups?")).item;
  const followRow = (await items()).find((i) => i.kind === "followup");
  return { msg, follow: followRow, second };
}

test("a late outbox file from a follow-up is not taken as the next message's order: it is held, and the next message's cap is untouched", async () => {
  const h = await setup();
  const { follow, second } = await afterFollowUp(h);
  // The next message is queued, not yet picked up; then the follow-up's file arrives.
  assert.equal(h.lastTo("hq/chief-of-staff").state, "queued");
  await h.floor({ outbox: [h.order("late.json", "sentinel", "Check the firewall")] });
  const cmd = h.lastTo("hq/sentinel");
  assert.deepEqual([cmd.state, cmd.risk, cmd.from_lead], ["pending", "written while summing up results", follow.id]);
  const line = (await h.items()).find((i) => i.kind === "order" && i.whoName === "sentinel");
  assert.equal(line.parent, follow.id);
  assert.equal((await h.items()).filter((i) => i.kind === "order" && i.parent === second.id).length, 0);
});

test("an outbox file that could have come from either of two replies is held", async () => {
  const h = await setup();
  const { second } = await afterFollowUp(h);
  await h.start(second.commandId);
  await h.floor({ outbox: [h.order("which.json", "sentinel", "Check the firewall")] });
  const cmd = h.lastTo("hq/sentinel");
  assert.deepEqual([cmd.state, cmd.risk], ["pending", "could not tell which reply wrote it"]);
});

test("an outbox file naming its command is bound to exactly that reply, and one naming another is refused", async () => {
  const h = await setup();
  const { follow, second } = await afterFollowUp(h);
  await h.start(second.commandId);
  let out = await h.floor({ outbox: [h.order("mine.json", "sentinel", "Check the firewall", { command: second.commandId })] });
  assert.deepEqual(out.outbox, [{ file: "mine.json", result: "sent" }]);
  const cmd = h.lastTo("hq/sentinel");
  assert.deepEqual([cmd.state, cmd.risk, cmd.from_lead], ["queued", null, second.id]);

  // Naming a reply that is not the lead's latest (the follow-up, ended before
  // this message began) is held and tied to the latest, whose cap it spends.
  out = await h.floor({ outbox: [h.order("summing.json", "auditor", "Check the logs", { command: follow.commandId })] });
  assert.deepEqual(out.outbox, [{ file: "summing.json", result: "sent" }]);
  const auditor = h.lastTo("hq/auditor");
  assert.deepEqual([auditor.state, auditor.risk, auditor.from_lead], ["pending", "could not tell which reply wrote it", second.id]);

  const steward = h.lastTo("hq/fleet-steward");
  out = await h.floor({
    outbox: [
      h.order("other.json", "operator", "Check", { command: steward.id }),
      h.order("ghost.json", "operator", "Check", { command: "cmd_nope" }),
      h.order("num.json", "operator", "Check", { command: 7 }),
    ],
  });
  assert.deepEqual(out.outbox.map((r) => [r.file, r.result]), [["other.json", "refused"], ["ghost.json", "refused"], ["num.json", "refused"]]);
  assert.equal(h.commandsTo("hq/operator").length, 0);
});

test("an outbox file naming an earlier reply while a follow-up runs is held, and does not spend that reply's cap", async () => {
  const { asked, floor, order, start, answer, items, lastTo, commandsTo } = await setup();
  const msg = await asked();
  await floor({ outbox: [order("o1.json", "fleet-steward", "Check the timers")] });
  await answer(msg.commandId, "Asking fleet-steward.");
  const steward = lastTo("hq/fleet-steward");
  await start(steward.id);
  await answer(steward.id, "Ran.");
  const follow = lastTo("hq/chief-of-staff");
  assert.equal(follow.conversation, "followup");
  await start(follow.id);
  // Written while summing up, but naming the message it answered.
  const files = [1, 2, 3, 4, 5].map((n) => order(`old${n}.json`, "sentinel", `Check the firewall ${n}`, { command: msg.commandId }));
  const out = await floor({ outbox: files });
  assert.deepEqual(out.outbox.map((r) => r.result), Array(5).fill("sent"));
  const followRow = (await items()).find((i) => i.kind === "followup");
  // Tied to the reply running now, so held as written while summing up.
  assert.deepEqual(commandsTo("hq/sentinel").map((c) => [c.state, c.risk, c.from_lead]), Array(5).fill(["pending", "written while summing up results", followRow.id]));
  const all = await items();
  assert.equal(all.filter((i) => i.kind === "order" && i.parent === msg.id).length, 1);
  assert.equal(all.filter((i) => i.kind === "order" && i.parent === followRow.id && i.state === "held").length, 5);
});

test("a refused or expired outbox file for a finished message does not send a follow-up for it", async () => {
  const { owner, asked, floor, order, answer, say, start, tick, now, items, commandsTo } = await setup();
  const first = await asked("First question");
  await answer(first.commandId, "First answer");
  // An expired file with nothing running is tied to the message that just ended.
  await floor({ outbox: [order("stale.json", "fleet-steward", "Check", { mtime: now() - OUTBOX_MAX_AGE_MS - 1 })] });
  tick(OUTBOX_MAX_AGE_MS + 1);
  const second = (await say(owner, "Second question")).item;
  await start(second.commandId);
  // A file naming the long-finished first message is refused.
  const out = await floor({ outbox: [order("named.json", "fleet-steward", "Check", { command: first.commandId })] });
  assert.deepEqual(out.outbox.map((r) => r.result), ["refused"]);
  const all = await items();
  assert.deepEqual(all.filter((i) => i.kind === "refusal").map((r) => [r.state, r.parent]), [["expired", first.id], ["refused", first.id]]);
  assert.equal(all.filter((i) => i.kind === "followup").length, 0);
  assert.equal(commandsTo("hq/chief-of-staff").length, 2);
});

test("after Start fresh, a held message does not use up the divider: the next message sent is fresh", async () => {
  const { owner, sam, say, lastTo, commandsTo } = await setup();
  await owner.post("/api/conversation/fresh", {});
  const held = (await say(sam, "Delete the old logs")).item;
  assert.equal(held.state, "held");
  const next = (await say(owner, "New topic")).item;
  assert.equal(next.state, "sent");
  assert.equal(lastTo("hq/chief-of-staff").id, next.commandId);
  assert.equal(lastTo("hq/chief-of-staff").conversation, "fresh");
  assert.equal(commandsTo("hq/chief-of-staff").length, 2);
});

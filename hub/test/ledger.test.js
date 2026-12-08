// The decision ledger for work orders: given, held, signed off, and how they ended.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Ledger } from "../src/ledger.js";

const OWNER = { username: "ethan", displayName: "Ethan", role: "owner" };
const MANAGER = { username: "sam", displayName: "Sam", role: "manager" };

function setup() {
  const db = openDb(":memory:");
  const reg = new Registry(db);
  reg.report({ machine: "hq", agents: [{ name: "sentinel", status: "running" }, { name: "registrar", status: "running" }], now: 1_000 });
  const events = () => new Ledger(db).list().lines.map((l) => [l.event, l.staff, l.byName]).reverse();
  return { reg, events, ledger: new Ledger(db) };
}

test("every work order leaves ledger lines that outlive the order", () => {
  const { reg, events, ledger } = setup();
  const sent = reg.enqueue({ action: "direct", agentId: "hq/sentinel", message: "Audit ports", now: 2_000, sender: OWNER });
  const id = sent.commands[0].id;
  reg.report({ machine: "hq", acks: [id], now: 2_100 });
  reg.report({ machine: "hq", results: [{ id, ok: true, output: "report written" }], now: 2_200 });
  // A resent result is not a second line.
  reg.report({ machine: "hq", results: [{ id, ok: true, output: "report written" }], now: 2_300 });

  const held = reg.enqueue({ action: "restart", agentId: "hq/registrar", now: 3_000, sender: MANAGER, hold: "starts staff over" });
  reg.decide({ id: held.commands[0].id, approve: false, by: OWNER, now: 3_100 });

  assert.deepEqual(events(), [
    ["sent", "sentinel", "Ethan"],
    ["done", "sentinel", null],
    ["held", "registrar", "Sam"],
    ["declined", "registrar", "Ethan"],
  ]);
  const [declined, heldLine, done, first] = ledger.list({ kind: "order" }).lines;
  assert.equal(first.title, "Instructions: Audit ports");
  assert.equal(done.note, "report written");
  assert.equal(heldLine.note, "Waits for sign-off: starts staff over");
  assert.equal(declined.note, "starts staff over · sent by Sam");
});

test("an all-staff memo is one line when sent and one per copy when it ends", () => {
  const { reg, events } = setup();
  const memo = reg.enqueue({ action: "broadcast", message: "Write your weekly report", now: 2_000, sender: OWNER });
  reg.report({ machine: "hq", results: memo.commands.map((c) => ({ id: c.id, ok: true })), now: 2_100 });
  const [sent, ...copies] = events();
  assert.deepEqual(sent, ["sent", null, "Ethan"]);
  assert.deepEqual(copies.map((e) => e[1]).sort(), ["registrar", "sentinel"]);
});

test("an order acked but never finished is recorded as failed when it expires", () => {
  const { reg, events } = setup();
  const id = reg.enqueue({ action: "stop", agentId: "hq/sentinel", now: 2_000, sender: OWNER }).commands[0].id;
  reg.report({ machine: "hq", acks: [id], now: 2_100 });
  reg.history(2_100 + 24 * 3600_000);
  assert.deepEqual(events().at(-1), ["failed", "sentinel", null]);
});

test("the ledger pages newest first", () => {
  const { reg, ledger } = setup();
  for (let i = 0; i < 105; i++) reg.enqueue({ action: "direct", agentId: "hq/sentinel", message: `order ${i}`, now: 2_000 + i, sender: OWNER });
  const first = ledger.list();
  assert.equal(first.lines.length, 100);
  assert.equal(first.more, true);
  assert.equal(first.lines[0].title, "Instructions: order 104");
  const rest = ledger.list({ before: first.lines.at(-1).seq });
  assert.deepEqual([rest.lines.length, rest.more], [5, false]);
});

test("the ledger accepts order/ended", () => {
  const l = new Ledger(openDb(":memory:"));
  l.record({ at: 1, kind: "order", event: "ended", subject: "cmd_1", title: "Instructions: x", note: "answered" });
  assert.equal(l.list().lines[0].event, "ended");
});

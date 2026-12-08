// When a run has really ended: an answer, a stop, or two hours of nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Ledger } from "../src/ledger.js";
import { RUN_LIMIT_MS, STOPPED_GRACE_MS } from "../src/runs.js";

const T = 1_000_000;
const OWNER = { username: "ethan", displayName: "Ethan", role: "owner" };

function setup({ answers = true } = {}) {
  const db = openDb(":memory:");
  const reg = new Registry(db);
  const beat = (status, now, logs = ["booted"]) =>
    reg.report({ machine: "hq", agents: [{ name: "claude", status, answers, logs }], now });
  beat("running", T);
  const ended = () => new Ledger(db).list({ kind: "order" }).lines.filter((l) => l.event === "ended");
  const row = (id) => db.prepare("SELECT * FROM commands WHERE id = ?").get(id);
  // Instructions given, delivered and started (the hook said "started").
  const start = (at = T + 1_000) => {
    const id = reg.enqueue({ action: "direct", agentId: "hq/claude", message: "Run the timers", now: at, sender: OWNER }).commands[0].id;
    reg.report({ machine: "hq", acks: [id], now: at + 100 });
    reg.report({ machine: "hq", results: [{ id, ok: true, output: "started claude" }], now: at + 200 });
    return { id, startedAt: at + 200 };
  };
  return { db, reg, runs: reg.runs, beat, ended, row, start };
}

test("an answer ends the run as answered and writes order/ended once", () => {
  const { reg, runs, ended, row, start } = setup();
  const { id, startedAt } = start();
  const first = reg.report({ machine: "hq", answers: [{ id, text: "The timers ran." }], now: startedAt + 5_000 });
  assert.deepEqual(first.ended, [{ commandId: id, note: "answered" }]);
  // The floor may send the same answer again; it is still one end.
  const again = reg.report({ machine: "hq", answers: [{ id, text: "The timers ran." }], now: startedAt + 6_000 });
  assert.deepEqual(again.ended, []);
  assert.equal(ended().length, 1);
  assert.equal(ended()[0].note, "answered");
  assert.equal(ended()[0].staff, "claude");
  assert.equal(runs.answer(id), "The timers ran.");
  assert.equal(row(id).end_note, "answered");
  assert.equal(row(id).ended_at, startedAt + 5_000);
  // An answers-only report leaves the stored staff alone.
  const [agent] = reg.agents(startedAt + 6_000).agents;
  assert.deepEqual([agent.name, agent.status, agent.logs], ["claude", "running", ["booted"]]);
});

test("an answer is cleaned and clipped before it is kept", () => {
  const { reg, runs, start } = setup();
  const { id, startedAt } = start();
  reg.report({ machine: "hq", answers: [{ id, text: "line one\n\tline\u0007 two\r\u0000" + "x".repeat(40 * 1024) }], now: startedAt + 1 });
  const kept = runs.answer(id);
  assert.ok(kept.startsWith("line one\n\tline two"));
  assert.ok(Buffer.byteLength(kept) <= 21 * 1024);
  assert.equal(runs.answer("cmd_none"), null);
});

test("stopped for 30 s after running ends without an answer", () => {
  const { beat, ended, row, start } = setup();
  const { id, startedAt } = start();
  beat("running", startedAt + 1_000);
  const t = startedAt + 10_000;
  beat("stopped", t, ["booted", "▶ started", "■ done in 0m09s"]);
  assert.deepEqual(beat("stopped", t + STOPPED_GRACE_MS - 1).ended, []);
  const out = beat("stopped", t + STOPPED_GRACE_MS, ["booted", "▶ started", "■ done in 0m09s"]);
  assert.deepEqual(out.ended, [{ commandId: id, note: "ended without an answer", lastLog: "■ done in 0m09s" }]);
  assert.equal(row(id).end_note, "ended without an answer");
  assert.equal(ended().length, 1);
  assert.equal(ended()[0].note, "ended without an answer · ■ done in 0m09s");
});

test("running again resets the stop", () => {
  const { beat, ended, start } = setup();
  const { startedAt } = start();
  beat("running", startedAt + 1_000);
  beat("stopped", startedAt + 2_000);
  beat("running", startedAt + 3_000);
  beat("stopped", startedAt + 20_000);
  assert.deepEqual(beat("stopped", startedAt + 2_000 + STOPPED_GRACE_MS).ended, []);
  assert.equal(beat("stopped", startedAt + 20_000 + STOPPED_GRACE_MS).ended.length, 1);
  assert.equal(ended().length, 1);
});

test("stopped is not trusted in the first two minutes unless running was seen", () => {
  const { beat, ended, start } = setup();
  // The heartbeat before the order says stopped; the run has not shown up yet.
  beat("stopped", T + 500);
  const { id, startedAt } = start();
  beat("stopped", startedAt + 1_000);
  assert.deepEqual(beat("stopped", startedAt + 60_000).ended, []);
  assert.deepEqual(beat("stopped", startedAt + 120_000 - 1).ended, []);
  assert.deepEqual(beat("stopped", startedAt + 120_000).ended, [{ commandId: id, note: "ended without an answer", lastLog: "booted" }]);
  assert.equal(ended().length, 1);
});

test("a run with no signal ends after two hours", () => {
  const { beat, ended, row, start } = setup();
  const { id, startedAt } = start();
  assert.deepEqual(beat("running", startedAt + RUN_LIMIT_MS - 1).ended, []);
  const out = beat("running", startedAt + RUN_LIMIT_MS + 1);
  assert.deepEqual(out.ended, [{ commandId: id, note: "no answer after 2 hours" }]);
  assert.equal(row(id).end_note, "no answer after 2 hours");
  assert.equal(ended()[0].note, "no answer after 2 hours");
  assert.deepEqual(beat("running", startedAt + RUN_LIMIT_MS + 2).ended, []);
  assert.equal(ended().length, 1);
});

test("a floor that went quiet still has its run ended at two hours, when another floor reports", () => {
  const { reg, ended, row, start } = setup();
  const { id, startedAt } = start();
  reg.report({ machine: "lab", agents: [{ name: "helper", status: "running" }], now: startedAt + RUN_LIMIT_MS - 1 });
  assert.equal(row(id).ended_at, null);
  const out = reg.report({ machine: "lab", agents: [{ name: "helper", status: "running" }], now: startedAt + RUN_LIMIT_MS + 1 });
  assert.deepEqual(out.ended, [{ commandId: id, note: "no answer after 2 hours" }]);
  assert.equal(row(id).end_note, "no answer after 2 hours");
  reg.report({ machine: "lab", agents: [{ name: "helper", status: "running" }], now: startedAt + RUN_LIMIT_MS + 2 });
  assert.equal(ended().length, 1);
  assert.equal(ended()[0].machine, "hq");
});

test("a run whose member of staff left the heartbeat still ends at two hours", () => {
  const { reg, ended, row, start, runs } = setup();
  const { id, startedAt } = start();
  reg.report({ machine: "hq", agents: [{ name: "other", status: "running" }], now: startedAt + 1_000 });
  assert.deepEqual(reg.report({ machine: "hq", now: startedAt + RUN_LIMIT_MS - 1 }).ended, []);
  assert.deepEqual(runs.sweep(startedAt + RUN_LIMIT_MS), [{ commandId: id, note: "no answer after 2 hours" }]);
  assert.equal(row(id).ended_at, startedAt + RUN_LIMIT_MS);
  assert.deepEqual(runs.sweep(startedAt + RUN_LIMIT_MS + 1), []);
  assert.equal(ended().length, 1);
});

test("floors without answers never write order/ended", () => {
  const { reg, beat, ended, row, start, runs } = setup({ answers: false });
  const { id, startedAt } = start();
  beat("running", startedAt + 1_000);
  beat("stopped", startedAt + 2_000);
  beat("stopped", startedAt + 200_000);
  reg.report({ machine: "hq", answers: [{ id, text: "hello" }], now: startedAt + 300_000 });
  beat("stopped", startedAt + 3 * RUN_LIMIT_MS);
  assert.equal(ended().length, 0);
  assert.equal(row(id).ended_at, null);
  // Their staff never hold anyone up once the order has started.
  assert.equal(runs.busy("hq/claude", startedAt + 1), false);
});

test("busy is true from queued until ended", () => {
  const { reg, runs } = setup();
  const at = T + 1_000;
  assert.equal(runs.busy("hq/claude", at), false);
  const id = reg.enqueue({ action: "direct", agentId: "hq/claude", message: "Go", now: at, sender: OWNER }).commands[0].id;
  assert.equal(runs.busy("hq/claude", at), true);
  reg.report({ machine: "hq", acks: [id], now: at + 100 });
  assert.equal(runs.busy("hq/claude", at + 100), true);
  reg.report({ machine: "hq", results: [{ id, ok: true, output: "started" }], now: at + 200 });
  assert.equal(runs.busy("hq/claude", at + 200), true);
  // A later order the hook refused does not make a running member of staff free.
  const refused = reg.enqueue({ action: "direct", agentId: "hq/claude", message: "And this", now: at + 300, sender: OWNER }).commands[0].id;
  reg.report({ machine: "hq", results: [{ id: refused, ok: false, output: "busy" }], now: at + 400 });
  assert.equal(runs.busy("hq/claude", at + 400), true);
  // Past the run limit a floor that went quiet holds no one up.
  assert.equal(runs.busy("hq/claude", at + 200 + RUN_LIMIT_MS), false);
  reg.report({ machine: "hq", answers: [{ id, text: "Done." }], now: at + 500 });
  assert.equal(runs.busy("hq/claude", at + 500), false);
});

test("an answer for another machine's command is ignored", () => {
  const { reg, runs, ended, start } = setup();
  const { id, startedAt } = start();
  const out = reg.report({ machine: "lab", answers: [{ id, text: "Not mine." }], now: startedAt + 1_000 });
  assert.deepEqual(out.ended, []);
  assert.equal(runs.answer(id), null);
  assert.equal(ended().length, 0);
  assert.equal(runs.busy("hq/claude", startedAt + 1_000), true);
});

test("a bad answers list is refused, and junk entries are skipped", () => {
  const { reg, runs, start } = setup();
  const { id, startedAt } = start();
  assert.equal(reg.report({ machine: "hq", answers: "nope", now: startedAt + 1 }).error, "bad_answers");
  const out = reg.report({ machine: "hq", answers: [null, { id: 5 }, { id, text: 7 }, { id, text: "ok" }], now: startedAt + 2 });
  assert.deepEqual(out.ended, [{ commandId: id, note: "answered" }]);
  assert.equal(runs.answer(id), "ok");
});

test("conversation turns are stored and delivered with the order", () => {
  const { reg, row } = setup();
  const sent = reg.enqueue({ action: "direct", agentId: "hq/claude", message: "Hi", now: T + 1, sender: OWNER, conversation: "message", fromLead: "msg_1" });
  const id = sent.commands[0].id;
  assert.deepEqual([row(id).conversation, row(id).from_lead], ["message", "msg_1"]);
  const pulled = reg.report({ machine: "hq", now: T + 2 }).commands;
  assert.equal(pulled[0].conversation, "message");
  const plain = reg.enqueue({ action: "direct", agentId: "hq/claude", message: "Plain", now: T + 3, sender: OWNER }).commands[0].id;
  assert.deepEqual([row(plain).conversation, row(plain).from_lead], [null, null]);
  assert.equal(reg.report({ machine: "hq", now: T + 4 }).commands.find((c) => c.id === plain).conversation, null);
});

test("Registry can share a ledger it is given", () => {
  const db = openDb(":memory:");
  const ledger = new Ledger(db);
  assert.equal(new Registry(db, { ledger }).ledger, ledger);
});

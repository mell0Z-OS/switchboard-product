import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { migrate, openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { ACK_TIMEOUT_MS, ONLINE_MS, STALE_MS, createRegistry } from "../src/registry.js";

const agent = (name, extra = {}) => ({ name, status: "running", version: "1.2.3", playgroundUrl: "http://mellonbot.tailnet:3000/file-keeper/playground", logs: ["hello"], ...extra });

test("presence goes online, stale, then offline", async () => {
  const reg = createRegistry();
  await reg.report({ machine: "mellonbot", agents: [agent("filekeeper-bot")], now: 1_000 });
  assert.equal((await reg.agents(1_000 + ONLINE_MS - 1)).agents[0].presence, "online");
  assert.equal((await reg.agents(1_000 + ONLINE_MS)).agents[0].presence, "stale");
  assert.equal((await reg.agents(1_000 + STALE_MS - 1)).agents[0].presence, "stale");
  const off = await reg.agents(1_000 + STALE_MS);
  assert.equal(off.agents[0].presence, "offline");
  assert.equal(off.agents[0].status, "running");
  assert.equal(off.agents[0].id, "mellonbot/filekeeper-bot");
  assert.equal(off.agents[0].playgroundUrl, "http://mellonbot.tailnet:3000/file-keeper/playground");
});

test("rejects non-http playground urls and caps logs", async () => {
  const reg = createRegistry();
  const logs = Array.from({ length: 80 }, (_, i) => `line-${i}-${"x".repeat(300)}`);
  await reg.report({
    machine: "mellonbot",
    agents: [agent("filekeeper-bot", { playgroundUrl: "javascript:alert(1)", logs })],
    now: 1_000,
  });
  const row = (await reg.agents(1_000)).agents[0];
  assert.equal(row.playgroundUrl, null);
  assert.equal(row.logs.length, 60);
  assert.ok(row.logs[0].length <= 240);
  assert.match(row.logs.at(-1), /^line-79-/);
});

test("a bad snapshot does not wipe a previous good one", async () => {
  const reg = createRegistry();
  await reg.report({ machine: "mellonbot", agents: [agent("filekeeper-bot")], now: 1_000 });
  const bad = await reg.report({ machine: "mellonbot", agents: [{ name: "" }], now: 2_000 });
  assert.equal(bad.error, "no_valid_agents");
  assert.equal((await reg.agents(2_000)).agents.length, 1);
});

test("reporting one machine does not drop another, and an empty list clears only itself", async () => {
  const reg = createRegistry();
  await reg.report({ machine: "mellonbot", agents: [agent("filekeeper-bot")], now: 1_000 });
  await reg.report({ machine: "office", agents: [agent("notes")], now: 1_000 });
  await reg.report({ machine: "mellonbot", agents: [], now: 2_000 });
  const names = (await reg.agents(2_000)).agents.map((a) => a.id);
  assert.deepEqual(names, ["office/notes"]);
});

test("omitting agents does not refresh lastSeen", async () => {
  const reg = createRegistry();
  await reg.report({ machine: "mellonbot", agents: [agent("filekeeper-bot")], now: 1_000 });
  await reg.report({ machine: "mellonbot", acks: [], now: 1_000 + STALE_MS });
  assert.equal((await reg.agents(1_000 + STALE_MS)).agents[0].presence, "offline");
});

test("commands redeliver until ack, then close on result", async () => {
  const reg = createRegistry();
  await reg.report({ machine: "mellonbot", agents: [agent("filekeeper-bot")], now: 5_000 });
  const queued = await reg.enqueue({ action: "restart", agentId: "mellonbot/filekeeper-bot", now: 5_000 });
  const id = queued.commands[0].id;
  const first = await reg.report({ machine: "mellonbot", now: 5_100 });
  const second = await reg.report({ machine: "mellonbot", now: 5_200 });
  assert.equal(first.commands[0].id, id);
  assert.equal(second.commands[0].id, id);
  assert.equal(second.commands[0].action, "restart");
  const acked = await reg.report({ machine: "mellonbot", acks: [id], now: 5_300 });
  assert.equal(acked.commands.length, 0);
  assert.equal((await reg.history(5_300)).commands[0].state, "acked");
  await reg.report({ machine: "mellonbot", results: [{ id, ok: true, output: "restarted" }], now: 5_400 });
  const row = (await reg.history(5_400)).commands[0];
  assert.equal(row.state, "done");
  assert.equal(row.output, "restarted");
  await reg.report({ machine: "mellonbot", results: [{ id, ok: false, output: "nope" }], now: 5_500 });
  assert.equal((await reg.history(5_500)).commands[0].output, "restarted");
});

test("a different machine cannot see or close the command", async () => {
  const reg = createRegistry();
  await reg.report({ machine: "mellonbot", agents: [agent("filekeeper-bot")], now: 5_000 });
  const { commands } = await reg.enqueue({ action: "stop", agentId: "mellonbot/filekeeper-bot", now: 5_000 });
  const id = commands[0].id;
  const office = await reg.report({ machine: "office", agents: [agent("notes")], results: [{ id, ok: true, output: "stolen" }], now: 5_100 });
  assert.equal(office.commands.length, 0);
  const still = await reg.report({ machine: "mellonbot", now: 5_200 });
  assert.equal(still.commands[0].id, id);
  assert.equal((await reg.history(5_200)).commands.find((c) => c.id === id).state, "queued");
});

test("ack with no result fails, and a late result still closes it", async () => {
  const reg = createRegistry();
  await reg.report({ machine: "mellonbot", agents: [agent("filekeeper-bot")], now: 10_000 });
  const id = (await reg.enqueue({ action: "direct", agentId: "mellonbot/filekeeper-bot", message: "ping", now: 10_000 })).commands[0].id;
  await reg.report({ machine: "mellonbot", acks: [id], now: 10_000 });
  await reg.report({ machine: "mellonbot", now: 10_000 + ACK_TIMEOUT_MS });
  assert.equal((await reg.history(10_000 + ACK_TIMEOUT_MS)).commands[0].state, "failed");
  await reg.report({
    machine: "mellonbot",
    results: [{ id, ok: true, output: "session ses_1" }],
    now: 10_000 + ACK_TIMEOUT_MS + 1,
  });
  const row = (await reg.history(10_000 + ACK_TIMEOUT_MS + 1)).commands[0];
  assert.equal(row.state, "done");
  assert.equal(row.output, "session ses_1");
});

test("failedSince lists the orders that failed in the window, however far back they were made", () => {
  const reg = createRegistry();
  reg.report({ machine: "mellonbot", agents: [agent("filekeeper-bot")], now: 1_000 });
  const send = (message, now) => reg.enqueue({ action: "direct", agentId: "mellonbot/filekeeper-bot", message, now }).commands[0].id;
  const failed = send("fails", 2_000);
  const expires = send("expires", 2_001);
  const fine = send("fine", 2_002);
  const old = send("failed long ago", 2_003);
  reg.report({ machine: "mellonbot", acks: [failed, expires, fine, old], results: [{ id: old, ok: false, output: "old news" }], now: 3_000 });
  reg.report({ machine: "mellonbot", results: [{ id: failed, ok: false, output: "boom" }, { id: fine, ok: true, output: "ok" }], now: 50_000 });
  for (let i = 0; i < 60; i++) send(`later ${i}`, 60_000 + i);          // the failed order is now far out of the latest 50
  assert.equal(reg.history(60_100).commands.some((c) => c.id === failed), false);
  assert.deepEqual(reg.failedSince(40_000, 60_100).map((c) => [c.id, c.output]), [[failed, "boom"]]);
  assert.deepEqual(reg.failedSince(0, 60_100).map((c) => c.id).sort(), [failed, old].sort());
  const late = 3_000 + ACK_TIMEOUT_MS;
  assert.deepEqual(reg.failedSince(late, late).map((c) => [c.id, c.output]), [[expires, "reporter acked but sent no result"]], "an expiry counts, and is found without a history() call first");
  assert.equal(reg.failedSince(late + 1, late + 1).length, 0, "and the window is by finish time");
});

test("broadcast reaches only online agents", async () => {
  const reg = createRegistry();
  await reg.report({ machine: "mellonbot", agents: [agent("filekeeper-bot"), agent("other-bot")], now: 1_000 });
  await reg.report({ machine: "office", agents: [agent("notes")], now: 1_000 });
  const at = 1_000 + STALE_MS;
  await reg.report({ machine: "office", agents: [agent("notes")], now: at });
  const none = await reg.enqueue({ action: "broadcast", message: "   ", now: at });
  assert.equal(none.error, "message_required");
  const cast = await reg.enqueue({ action: "broadcast", message: "stand up", now: at });
  assert.equal(cast.commands.length, 1);
  assert.equal(cast.commands[0].agentId, "office/notes");
  assert.equal(cast.commands[0].action, "broadcast");
  const offline = await reg.report({ machine: "mellonbot", now: at });
  assert.equal(offline.commands.length, 0);
  const online = await reg.report({ machine: "office", now: at });
  assert.equal(online.commands[0].message, "stand up");
});

test("direct and stop validation", async () => {
  const reg = createRegistry();
  await reg.report({ machine: "mellonbot", agents: [agent("filekeeper-bot")], now: 1_000 });
  assert.equal((await reg.enqueue({ action: "direct", agentId: "mellonbot/filekeeper-bot", now: 1_000 })).error, "message_required");
  assert.equal((await reg.enqueue({ action: "stop", agentId: "missing", now: 1_000 })).status, 404);
  assert.equal((await reg.enqueue({ action: "explode", now: 1_000 })).error, "bad_action");
  const quiet = await reg.enqueue({ action: "broadcast", message: "hi", now: 1_000 + STALE_MS });
  assert.equal(quiet.status, 409);
});

test("at most eight queued commands come back until they are acked", async () => {
  const reg = createRegistry();
  await reg.report({ machine: "mellonbot", agents: [agent("filekeeper-bot")], now: 1_000 });
  for (let i = 0; i < 10; i++) await reg.enqueue({ action: "stop", agentId: "mellonbot/filekeeper-bot", now: 1_000 + i });
  const page = await reg.report({ machine: "mellonbot", now: 2_000 });
  assert.equal(page.commands.length, 8);
  await reg.report({ machine: "mellonbot", acks: page.commands.map((c) => c.id), now: 2_100 });
  const rest = await reg.report({ machine: "mellonbot", now: 2_200 });
  assert.equal(rest.commands.length, 2);
});

test("the schema has conversation, reports, answers and outbox_seen", () => {
  const db = openDb(":memory:");
  for (const t of ["conversation", "reports", "answers", "outbox_seen"])
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = ?").get(t), t);
  const cols = db.prepare("PRAGMA table_info(commands)").all().map((c) => c.name);
  for (const c of ["conversation", "from_lead", "ended_at", "end_note", "stopped_at", "seen_running"]) assert.ok(cols.includes(c), c);
  const agentCols = db.prepare("PRAGMA table_info(agents)").all().map((c) => c.name);
  assert.ok(agentCols.includes("answers"), "agents.answers");
});

test("upgrading a v11 hub marks its finished work orders ended, so the first report writes no ended lines", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, 11);
  const add = db.prepare("INSERT INTO commands (id, machine, agent_id, agent_name, action, message, state, created_at, finished_at, ok, output) VALUES (?, 'hq', 'hq/sentinel', 'sentinel', 'direct', 'hi', ?, ?, ?, ?, ?)");
  const T0 = 1_700_000_000_000;
  add.run("cmd_done", "done", T0, T0 + 5, 1, "started");
  add.run("cmd_failed", "failed", T0, T0 + 6, 0, "hook refused");
  add.run("cmd_open", "queued", T0, null, null, null);
  migrate(db);
  const rows = Object.fromEntries(db.prepare("SELECT id, ended_at, end_note FROM commands").all().map((r) => [r.id, [r.ended_at, r.end_note]]));
  assert.deepEqual(rows, { cmd_done: [T0 + 5, null], cmd_failed: [T0 + 6, null], cmd_open: [null, null] });

  // Hours later the staff member reports, with answers: nothing old is ended now.
  const reg = new Registry(db);
  reg.report({ machine: "hq", agents: [{ name: "sentinel", status: "stopped", answers: true }], now: T0 + 3 * 3600_000 });
  reg.report({ machine: "hq", agents: [{ name: "sentinel", status: "stopped", answers: true }], now: T0 + 4 * 3600_000 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE event = 'ended'").get().n, 0);
});

test("the conversation's child lookups use an index on parent and kind", () => {
  const db = openDb(":memory:");
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'conversation_parent'").get());
  const plan = db.prepare(
    "EXPLAIN QUERY PLAN SELECT 1 FROM conversation o WHERE o.parent = ? AND o.kind IN ('order', 'refusal')",
  ).all().map((r) => r.detail).join(" ");
  assert.match(plan, /conversation_parent/);
});

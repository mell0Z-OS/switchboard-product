// The Staff page's view logic (public/staff.js), which has no DOM in it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildView, initials, span, staffMember, workOrder } from "../public/staff.js";

const NOW = 10_000_000;
const agent = (machine, name, extra = {}) => ({
  id: `${machine}/${name}`, machine, name, status: "running", presence: "online", lastSeen: NOW - 3000,
  version: null, playgroundUrl: null, currentTask: null, logs: [], ...extra,
});
const command = (extra = {}) => ({
  id: "cmd_1", machine: "hq", agentId: "hq/claude", agentName: "claude", action: "direct", via: null, message: "ping",
  state: "done", createdAt: NOW - 60_000, ackedAt: NOW - 59_000, finishedAt: NOW - 57_700, ok: true, output: "pong", ...extra,
});

test("time spans and initials", () => {
  assert.deepEqual([0, 59_000, 60_000, 3_599_000, 3_600_000, 90_000_000, -5].map(span), ["0s", "59s", "1m", "59m", "1h", "1d", "0s"]);
  assert.deepEqual(["Ethan", "Mellon Household", "boss-hogg", "", "x"].map(initials), ["ET", "MH", "BH", "?", "X"]);
});

test("a member of staff is Busy, Available or Out", () => {
  const busy = staffMember(agent("hq", "claude", { currentTask: "Tidying the shared drive" }), NOW);
  assert.equal(busy.state, "Busy");
  assert.equal(busy.task, "Tidying the shared drive");
  assert.equal(busy.checkin, "checked in 3s ago");

  const free = staffMember(agent("hq", "claude"), NOW);
  assert.equal(free.state, "Available");
  assert.equal(free.out, false);

  const stale = staffMember(agent("hq", "claude", { presence: "stale", lastSeen: NOW - 120_000 }), NOW);
  assert.equal(stale.state, "Available");
  assert.equal(stale.checkin, "last checked in 2m ago");

  const gone = staffMember(agent("hq", "claude", { presence: "offline", lastSeen: NOW - 4 * 3600_000, currentTask: "x" }), NOW);
  assert.equal(gone.state, "Out");
  assert.equal(gone.notCheckingIn, true);
  assert.equal(gone.silentFor, "4h");

  const stopped = staffMember(agent("hq", "claude", { status: "stopped" }), NOW);
  assert.deepEqual([stopped.state, stopped.task, stopped.notCheckingIn], ["Out", "Stopped.", false]);
  assert.equal(staffMember(agent("hq", "claude", { status: "unknown" }), NOW).state, "Out");
});

test("work orders use the product's words", () => {
  const done = workOrder(command(), NOW);
  assert.deepEqual([done.state, done.action, done.target, done.output], ["Done", "Instructions", "to claude", "pong"]);
  assert.equal(done.meta, "1m ago · floor hq · done in 2s");

  const waiting = workOrder(command({ action: "restart", state: "queued", message: null, output: null, finishedAt: null }), NOW);
  assert.deepEqual([waiting.state, waiting.action, waiting.target], ["Waiting", "Start over", "claude"]);
  assert.match(waiting.meta, /starts at the next check-in/);

  const failed = workOrder(command({ action: "stop", state: "failed", ok: false, output: "failed" }), NOW);
  assert.deepEqual([failed.state, failed.failed, failed.action, failed.output], ["Not done", true, "Pull off the job", ""]);
  assert.equal(workOrder(command({ action: "broadcast", state: "acked" }), NOW).action, "All-staff memo");
});

test("floors show enrolled machines, grouped staff, and honest empty states", () => {
  const floors = [
    { id: "mellonbot", lastReport: NOW - 3000, presence: "online" },
    { id: "laptop", lastReport: NOW - 100_000, presence: "stale" },
    { id: "hq", lastReport: null, presence: "offline" },
  ];
  const agents = [
    agent("mellonbot", "filekeeper", { currentTask: "Filing Downloads" }),
    agent("laptop", "copilot"),
    agent("laptop", "archivist", { presence: "offline", lastSeen: NOW - 7200_000 }),
    agent("retired-pc", "ghost", { presence: "offline", lastSeen: NOW - 9000_000 }),
  ];
  const view = buildView({ agents, floors, commands: [command({ state: "failed", ok: false })], now: NOW });

  assert.deepEqual(view.floors.map((f) => [f.id, f.status, f.staff.length]), [["hq", "Closed", 0], ["laptop", "Quiet", 2], ["mellonbot", "Open", 1], ["retired-pc", "Closed", 1]]);
  assert.equal(view.floors[0].stats, "0 on staff · has not checked in yet");
  assert.equal(view.floors[0].empty, true);
  assert.deepEqual(view.floors[1].staff.map((m) => m.name), ["archivist", "copilot"]);
  assert.equal(view.summary, "4 on staff · 4 floors, 1 open");
  assert.deepEqual(view.tiles.map((t) => [t.label, t.value]), [["Busy", "1"], ["Available", "1"], ["Out", "2"], ["Not done 24h", "1"], ["Instructions 24h", "1"]]);
  assert.deepEqual(view.chips.map((c) => c.label), ["All 4", "Busy 1", "Available 1", "Out 2"]);
  assert.deepEqual(view.attention.map((a) => a.kind), ["failed", "out", "out"]);

  const busy = buildView({ agents, floors, commands: [], now: NOW, filter: "Busy" });
  assert.deepEqual(busy.floors.filter((f) => f.visible).map((f) => f.id), ["mellonbot"]);
  const search = buildView({ agents, floors, commands: [], now: NOW, query: " LAPTOP " });
  assert.deepEqual(search.floors.filter((f) => f.visible).map((f) => f.id), ["laptop"]);
  const none = buildView({ agents, floors, commands: [], now: NOW, query: "zzz" });
  assert.equal(none.noMatches, true);

  const blank = buildView({ now: NOW });
  assert.deepEqual([blank.noFloors, blank.summary, blank.attention.length, blank.orders.length], [true, "No floors yet", 0, 0]);
});

test("old work orders leave the 24h tiles but stay in the list", () => {
  const old = command({ id: "cmd_old", createdAt: NOW - 25 * 3600_000, state: "failed", ok: false });
  const view = buildView({ commands: [command(), old], now: NOW });
  assert.deepEqual(view.tiles.slice(3).map((t) => t.value), ["0", "1"]);
  assert.equal(view.orders.length, 2);
  assert.equal(view.attention.length, 0);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { DisplayFeed } from "../src/display.js";
import { Auth } from "../src/auth.js";
import { openDb } from "../src/db.js";
import { InstallRun } from "../src/install-run.js";
import { ACK_TIMEOUT_MS, Registry } from "../src/registry.js";
import { Setup } from "../src/setup.js";
import { Site } from "../src/site.js";
import { ISSUES } from "../../shared/install-report.js";
import { FACES, H, W, faceRows } from "../public/face.js";

// A feed over stub registry, auth, install and site: plain objects whose
// fixtures a test changes between refreshes, and a clock the test moves.
function rig(size) {
  const fx = {
    agents: [],
    commands: [],
    floors: [],
    install: { phase: "reach", events: ["power", "link", "scan", "reach"], issues: [], devices: [], complete: false },
    site: "Mellon Household",
    faces: {},   // agent id -> the emblem the owner picked, as Profiles.faces() gives it
  };
  const clock = { now: 1_000_000 };
  const feed = new DisplayFeed({
    registry: {
      agents: () => ({ agents: fx.agents }),
      history: () => ({ commands: fx.commands }),
      failedSince: () => fx.commands.filter((c) => c.state === "failed"),
    },
    auth: { floors: () => fx.floors },
    install: { view: () => fx.install },
    site: { name: () => fx.site },
    version: "0.4.0",
    clock: () => clock.now,
    profiles: { faces: () => new Map(Object.entries(fx.faces)) },
    ...(size ? { size } : {}),
  });
  return { fx, clock, feed };
}

const agent = (name, machine, extra = {}) => ({
  id: `${machine}/${name.toLowerCase()}`,
  machine,
  name,
  status: "running",
  presence: "online",
  assignments: [],
  detail: null,
  ...extra,
});
const session = (id, title, status) => ({ id, title, status });
const issue = (code) => ({ code, text: ISSUES[code].text });
const failed = (id, output, extra = {}) => ({
  id,
  agentId: "service-bot/researcher",
  agentName: "Researcher",
  machine: "service-bot",
  action: "restart",
  state: "failed",
  createdAt: 1,
  finishedAt: 2,
  output,
  ...extra,
});
const order = (action, createdAt, agentId = "pc/indexer") => ({ id: `cmd_${action}_${createdAt}`, agentId, agentName: "Indexer", machine: "pc", action, state: "done", createdAt, finishedAt: createdAt + 1, output: "ok" });

test("first refresh emits nothing", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "drafting Q4 summary", "busy")] })];
  fx.commands = [failed("c1", "boom")];
  fx.install = { ...fx.install, issues: [issue("no_link")] };
  feed.refresh(clock.now);
  const body = feed.view(0, clock.now);
  assert.equal(body.events.length, 0);
  assert.equal(body.next, 1);
});

test("assignment going busy fires task_started", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "drafting Q4 summary", "idle")] })];
  feed.refresh(clock.now);
  clock.now += 5_000;
  fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "drafting Q4 summary", "busy")] })];
  const { events, next } = feed.view(0, clock.now);
  assert.deepEqual(events[0], { seq: 1, at: clock.now, kind: "task_started", agent: "Researcher", machine: "service-bot", task: "drafting Q4 summary" });
  assert.equal(events.length, 1);
  assert.equal(next, 2);
});

test("new busy assignment fires; staying busy does not fire again", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "first", "busy")] })];
  feed.refresh(clock.now);
  clock.now += 2_000;
  fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "first", "busy"), session("s2", "second", "busy")] })];
  feed.refresh(clock.now);
  clock.now += 2_000;
  feed.refresh(clock.now);
  const { events } = feed.view(0, clock.now);
  assert.deepEqual(events.map((e) => [e.kind, e.task]), [["task_started", "second"]]);
});

test("an idle assignment that appears, and a busy one that goes idle, fire nothing", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "first", "busy")] })];
  feed.refresh(clock.now);
  fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "first", "idle"), session("s2", "second", "idle")] })];
  assert.equal(feed.view(0, clock.now).events.length, 0);
});

test("the same session id on another agent is a different assignment", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "one", "busy")] })];
  feed.refresh(clock.now);
  fx.agents = [
    agent("Researcher", "service-bot", { assignments: [session("s1", "one", "busy")] }),
    agent("Writer", "laptop", { assignments: [session("s1", "two", "busy")] }),
  ];
  const { events } = feed.view(0, clock.now);
  assert.deepEqual(events.map((e) => [e.agent, e.machine, e.task]), [["Writer", "laptop", "two"]]);
});

test("service agent stopped to running fires task_started with detail", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Indexer", "pc", { status: "stopped", detail: "nightly index" })];
  feed.refresh(clock.now);
  clock.now += 2_000;
  fx.agents = [agent("Indexer", "pc", { status: "running", detail: "nightly index" })];
  const { events } = feed.view(0, clock.now);
  assert.deepEqual(events, [{ seq: 1, at: clock.now, kind: "task_started", agent: "Indexer", machine: "pc", task: "nightly index" }]);
});

test("unknown to running fires too, and with no detail the task is empty", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Indexer", "pc", { status: "unknown" })];
  feed.refresh(clock.now);
  fx.agents = [agent("Indexer", "pc", { status: "running" })];
  const { events } = feed.view(0, clock.now);
  assert.equal(events.length, 1);
  assert.equal(events[0].task, "");
});

test("an agent with sessions does not fire task_started when it only goes stopped to running", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Researcher", "service-bot", { status: "stopped", assignments: [session("s1", "x", "idle")] })];
  feed.refresh(clock.now);
  fx.agents = [agent("Researcher", "service-bot", { status: "running", assignments: [session("s1", "x", "idle")] })];
  assert.equal(feed.view(0, clock.now).events.length, 0);
});

test("failed command fires once with a clipped first line", () => {
  const { fx, clock, feed } = rig();
  feed.refresh(clock.now);
  clock.now += 2_000;
  fx.commands = [failed("c1", "boom\nmore"), failed("c2", "x".repeat(100))];
  const first = feed.view(0, clock.now).events;
  assert.deepEqual(first[0], { seq: 1, at: clock.now, kind: "failure", sub: "command_failed", agent: "Researcher", machine: "service-bot", action: "restart", reason: "boom" });
  assert.equal(first[1].reason.length, 60);
  assert.equal(first[1].reason, "x".repeat(60));
  clock.now += 2_000;
  assert.equal(feed.view(0, clock.now).events.length, 2);
});

test("a command already failed at the first refresh stays quiet; one fires when it turns failed", () => {
  const { fx, clock, feed } = rig();
  fx.commands = [failed("old", "ancient"), failed("q", "n/a", { state: "queued" })];
  feed.refresh(clock.now);
  fx.commands = [failed("old", "ancient"), failed("q", "n/a", { state: "acked" })];
  assert.equal(feed.view(0, clock.now).events.length, 0);
  fx.commands = [failed("old", "ancient"), failed("q", "reporter acked but sent no result")];
  const { events } = feed.view(0, clock.now);
  assert.deepEqual(events.map((e) => e.reason), ["reporter acked but sent no result"]);
});

test("a command's output with a leading blank line or CRLF still gives its first line", () => {
  const { fx, clock, feed } = rig();
  feed.refresh(clock.now);
  fx.commands = [failed("c1", "\n  nope\r\nrest"), failed("c2", "disk full\r\nmore")];
  assert.deepEqual(feed.view(0, clock.now).events.map((e) => e.reason), ["nope", "disk full"]);
});

test("ordered stop is not a failure", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Indexer", "pc")];
  feed.refresh(clock.now);
  clock.now += 30_000;
  fx.commands = [order("stop", clock.now - 30_000)];
  fx.agents = [agent("Indexer", "pc", { status: "stopped" })];
  const body = feed.view(0, clock.now);
  assert.equal(body.events.length, 0);
  assert.equal(body.active.length, 0);
});

test("a start-over order also excuses the stop; an order for another agent or an old one does not", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Indexer", "pc"), agent("Notes", "pc"), agent("Mailer", "pc")];
  feed.refresh(clock.now);
  clock.now += 200_000;
  fx.commands = [
    order("restart", clock.now - 120_000, "pc/indexer"), // exactly 2 minutes: still counts
    order("stop", clock.now - 10_000, "pc/other"),
    order("stop", clock.now - 120_001, "pc/mailer"),
    order("direct", clock.now - 10_000, "pc/notes"), // not a stop or restart
  ];
  fx.agents = [agent("Indexer", "pc", { status: "stopped" }), agent("Notes", "pc", { status: "stopped" }), agent("Mailer", "pc", { status: "stopped" })];
  const { events } = feed.view(0, clock.now);
  assert.deepEqual(events.map((e) => [e.sub, e.agent]), [["agent_stopped", "Notes"], ["agent_stopped", "Mailer"]]);
});

test("a stop order that was held for sign-off or declined does not excuse the stop", () => {
  for (const state of ["pending", "declined"]) {
    const { fx, clock, feed } = rig();
    fx.agents = [agent("Indexer", "pc")];
    feed.refresh(clock.now);
    clock.now += 30_000;
    fx.commands = [{ ...order("stop", clock.now - 30_000), state }];
    fx.agents = [agent("Indexer", "pc", { status: "stopped" })];
    const body = feed.view(0, clock.now);
    assert.deepEqual(body.events.map((e) => [e.kind, e.sub, e.agent]), [["failure", "agent_stopped", "Indexer"]], state);
    assert.equal(body.active.length, 1, state);
  }
});

test("a stop order that was sent on excuses the stop in every sent state", () => {
  for (const state of ["queued", "acked", "done", "failed"]) {
    const { fx, clock, feed } = rig();
    fx.agents = [agent("Indexer", "pc")];
    feed.refresh(clock.now);
    clock.now += 30_000;
    fx.commands = [{ ...order("restart", clock.now - 30_000), state }];
    fx.agents = [agent("Indexer", "pc", { status: "stopped" })];
    const body = feed.view(0, clock.now);
    assert.equal(body.events.filter((e) => e.sub === "agent_stopped").length, 0, state);
    assert.equal(body.active.length, 0, state);
  }
});

test("an unordered stop fails until the agent runs again, then clears", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Indexer", "pc")];
  feed.refresh(clock.now);
  clock.now += 180_000;
  fx.commands = [order("stop", clock.now - 180_000)];
  fx.agents = [agent("Indexer", "pc", { status: "stopped" })];
  const stopped = feed.view(0, clock.now);
  assert.equal(stopped.events.length, 1);
  assert.equal(stopped.events[0].kind, "failure");
  assert.equal(stopped.events[0].sub, "agent_stopped");
  assert.equal(stopped.events[0].agent, "Indexer");
  assert.equal(stopped.events[0].machine, "pc");
  assert.deepEqual(stopped.active.map((a) => [a.kind, a.sub, a.agent, a.machine, a.since]), [["failure", "agent_stopped", "Indexer", "pc", clock.now]]);
  assert.equal(typeof stopped.active[0].reason, "string");

  clock.now += 10_000;
  const still = feed.view(0, clock.now);
  assert.equal(still.events.length, 1);
  assert.equal(still.active.length, 1);

  clock.now += 10_000;
  fx.agents = [agent("Indexer", "pc", { status: "running" })];
  const back = feed.view(0, clock.now);
  // A service agent that runs again also counts as a task start (stopped to running).
  assert.deepEqual(back.events.map((e) => e.kind), ["failure", "cleared", "task_started"]);
  assert.deepEqual(back.events[1], { seq: 2, at: clock.now, kind: "cleared", sub: "agent_stopped", agent: "Indexer", machine: "pc" });
  assert.equal(back.active.length, 0);
});

test("a stopped agent that disappears is cleared", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Indexer", "pc")];
  feed.refresh(clock.now);
  fx.agents = [agent("Indexer", "pc", { status: "stopped" })];
  feed.refresh(clock.now);
  fx.agents = [];
  clock.now += 2_000;
  const { events, active } = feed.view(0, clock.now);
  assert.deepEqual(events.map((e) => [e.kind, e.sub]), [["failure", "agent_stopped"], ["cleared", "agent_stopped"]]);
  assert.equal(active.length, 0);
});

test("an agent that was already stopped at the first refresh is not a failure", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Indexer", "pc", { status: "stopped" })];
  feed.refresh(clock.now);
  clock.now += 2_000;
  const body = feed.view(0, clock.now);
  assert.equal(body.events.length, 0);
  assert.equal(body.active.length, 0);
});

test("blocking issue fires and clears; non-blocking issue is only a notice", () => {
  const { fx, clock, feed } = rig();
  feed.refresh(clock.now);
  clock.now += 2_000;
  fx.install = { ...fx.install, issues: [issue("no_link"), issue("mdns_quiet")] };
  const on = feed.view(0, clock.now);
  assert.deepEqual(on.events, [{ seq: 1, at: clock.now, kind: "failure", sub: "install_issue", code: "no_link", reason: ISSUES.no_link.text }]);
  assert.deepEqual(on.active, [{ kind: "failure", sub: "install_issue", code: "no_link", reason: ISSUES.no_link.text, since: clock.now }]);
  assert.deepEqual(on.notices, [{ sub: "mdns_quiet", text: ISSUES.mdns_quiet.text }]);

  clock.now += 2_000;
  const same = feed.view(0, clock.now);
  assert.equal(same.events.length, 1);

  clock.now += 2_000;
  fx.install = { ...fx.install, issues: [issue("mdns_quiet")] };
  const off = feed.view(0, clock.now);
  assert.deepEqual(off.events[1], { seq: 2, at: clock.now, kind: "cleared", sub: "install_issue", code: "no_link" });
  assert.equal(off.events.length, 2);
  assert.equal(off.active.length, 0);
});

test("temperature_high and power_low are failures although the install run does not call them blocking", () => {
  const { fx, clock, feed } = rig();
  feed.refresh(clock.now);
  fx.install = { ...fx.install, issues: [issue("temperature_high"), issue("power_low"), issue("hardware_unknown"), issue("scan_limited"), issue("no_computer")] };
  const { events, notices } = feed.view(0, clock.now);
  assert.deepEqual(events.map((e) => e.code), ["temperature_high", "power_low"]);
  assert.deepEqual(notices.map((n) => n.sub), ["hardware_unknown", "scan_limited", "no_computer"]);
});

test("a blocking issue already listed at the first refresh is active, silent, and clears with an event", () => {
  const { fx, clock, feed } = rig();
  fx.install = { ...fx.install, issues: [issue("no_gateway")] };
  feed.refresh(clock.now);
  const seeded = feed.view(0, clock.now);
  assert.equal(seeded.events.length, 0);
  assert.deepEqual(seeded.active.map((a) => [a.sub, a.code, a.since]), [["install_issue", "no_gateway", clock.now]]);
  clock.now += 2_000;
  fx.install = { ...fx.install, issues: [] };
  const { events } = feed.view(0, clock.now);
  assert.deepEqual(events.map((e) => [e.kind, e.sub, e.code]), [["cleared", "install_issue", "no_gateway"]]);
});

test("quiet floor is a notice after 2 minutes", () => {
  const { fx, clock, feed } = rig();
  const t = clock.now;
  fx.floors = [
    { id: "laptop", revokedAt: null, lastReport: t - 119_999 },
    { id: "desk", revokedAt: null, lastReport: t - 120_000 },
    { id: "old", revokedAt: t - 5, lastReport: t - 999_999 },
    { id: "new", revokedAt: null, lastReport: null },
  ];
  let { notices, counts } = feed.view(0, t);
  assert.deepEqual(notices, [{ sub: "floor_quiet", machine: "desk", since: t - 120_000 }]);
  assert.equal(counts.floors, 3);
  assert.equal(counts.floorsQuiet, 1);
  fx.floors = [{ id: "laptop", revokedAt: null, lastReport: t - 120_000 }];
  ({ notices, counts } = feed.view(0, t));
  assert.deepEqual(notices, [{ sub: "floor_quiet", machine: "laptop", since: t - 120_000 }]);
  assert.equal(counts.floorsQuiet, 1);
  assert.equal(counts.floors, 1);
});

test("an agent whose status is unknown is a notice and counted", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Indexer", "pc", { status: "unknown" }), agent("Notes", "pc")];
  const { notices, counts, events } = feed.view(0, clock.now);
  assert.deepEqual(notices, [{ sub: "agent_unknown", agent: "Indexer", machine: "pc" }]);
  assert.equal(counts.unknown, 1);
  assert.equal(events.length, 0);
});

test("ring keeps the last 100", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "t", "idle")] })];
  feed.refresh(clock.now);
  for (let i = 0; i < 150; i++) {
    clock.now += 1_000;
    fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", `task ${i}`, "busy")] })];
    feed.refresh(clock.now);
    fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", `task ${i}`, "idle")] })];
    feed.refresh(clock.now);
  }
  const { events, next } = feed.view(0, clock.now);
  assert.equal(events.length, 100);
  assert.equal(events[0].seq, 51);
  assert.equal(events.at(-1).seq, 150);
  assert.equal(next, 151);
});

test("since is the cursor: events from that seq on, and next is one past the last", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Researcher", "service-bot", { assignments: [session("a", "one", "idle"), session("b", "two", "idle"), session("c", "three", "idle")] })];
  feed.refresh(clock.now);
  for (const id of ["a", "b", "c"]) {
    clock.now += 1_000;
    fx.agents = [agent("Researcher", "service-bot", { assignments: ["a", "b", "c"].map((x) => session(x, x, x <= id ? "busy" : "idle")) })];
    feed.refresh(clock.now);
  }
  const two = feed.view(2, clock.now);
  assert.deepEqual(two.events.map((e) => e.seq), [2, 3]);
  assert.equal(two.next, 4);
  assert.deepEqual(feed.view(0, clock.now).events.map((e) => e.seq), [1, 2, 3]);
  assert.deepEqual(feed.view(1, clock.now).events.map((e) => e.seq), [1, 2, 3]);
  assert.deepEqual(feed.view(3, clock.now).events.map((e) => e.seq), [3]);
  assert.deepEqual(feed.view(4, clock.now).events, [], "the cursor a client was given, with nothing new yet");
  assert.equal(feed.view(4, clock.now).next, 4);
  assert.deepEqual(feed.view(undefined, clock.now).events.map((e) => e.seq), [1, 2, 3]);
  assert.deepEqual(feed.view("2", clock.now).events.map((e) => e.seq), [2, 3]);
  assert.deepEqual(feed.view("junk", clock.now).events.map((e) => e.seq), [1, 2, 3]);
  assert.deepEqual(feed.view(-5, clock.now).events.map((e) => e.seq), [1, 2, 3]);
});

test("a client that sends back each next it was given sees every event once, across three refreshes", () => {
  const { fx, clock, feed } = rig();
  const names = ["a", "b", "c", "d", "e"];
  const busyUpTo = (n) => [agent("Researcher", "service-bot", { assignments: names.map((x, i) => session(x, x, i < n ? "busy" : "idle")) })];
  fx.agents = busyUpTo(0);
  feed.refresh(clock.now);

  const seen = [];
  let cursor = 0;
  const poll = () => {
    clock.now += 2_000;
    const body = feed.view(cursor, clock.now);
    seen.push(...body.events.map((e) => e.seq));
    cursor = body.next;
    return body;
  };

  fx.agents = busyUpTo(1); // one event
  poll();
  fx.agents = busyUpTo(1); // none: the cursor must hold still, not skip ahead
  const quiet = poll();
  assert.deepEqual(quiet.events, []);
  fx.agents = busyUpTo(4); // three at once
  poll();
  fx.agents = busyUpTo(5); // one more, the one an off-by-one cursor would lose
  poll();
  poll(); // nothing new

  assert.deepEqual(seen, [1, 2, 3, 4, 5]);
  assert.equal(cursor, 6);
});

test("view uses the clock when no time is passed, and refreshing twice at once adds nothing", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "t", "idle")] })];
  feed.refresh();
  clock.now += 3_000;
  fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "t", "busy")] })];
  assert.equal(feed.view().events.length, 1);
  assert.equal(feed.view().events[0].at, clock.now);
  assert.equal(feed.view().events.length, 1);
});

test("view carries the site, version and install progress, with a device count and no device details", () => {
  const { fx, clock, feed } = rig();
  fx.install = {
    phase: "reach",
    events: ["power", "link", "scan", "reach"],
    issues: [issue("provider_unreachable")],
    devices: [
      { type: "computer", name: "study-pc", ip: "192.168.1.20" },
      { type: "printer", name: "hp", ip: "192.168.1.30" },
    ],
    complete: false,
  };
  feed.refresh(clock.now);
  const body = feed.view(0, clock.now);
  assert.equal(body.site, "Mellon Household");
  assert.equal(body.version, "0.4.0");
  assert.deepEqual(body.install, {
    phase: "reach",
    events: ["power", "link", "scan", "reach"],
    issues: [issue("provider_unreachable")],
    devices: 2,
    complete: false,
  });
  const text = JSON.stringify(body);
  for (const secret of ["study-pc", "192.168.1.20", "192.168.1.30", '"hp"']) assert.ok(!text.includes(secret), secret);
});

test("agents lists each agent's name, machine, status, presence, face and assignments, and nothing else", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [
    agent("Researcher", "service-bot", {
      detail: "internal detail",
      currentTask: "Working on 2 assignments.",
      playgroundUrl: "https://example.com/play",
      logs: [{ at: 1, line: "secret log line" }],
      lastSeen: 12345,
      version: "2.1.325",
      assignments: [
        { id: "s1", title: "drafting Q4 summary", status: "busy", startedAt: 1_000, updatedAt: 940_000, where: "/home/u/secret-project" },
        { id: "s2", title: "waiting", status: "idle", startedAt: 2_000, updatedAt: null, where: null },
      ],
    }),
    agent("Writer", "laptop", { presence: "offline", status: "stopped" }),
  ];
  const { agents } = feed.view(0, clock.now);
  assert.deepEqual(agents, [
    {
      name: "Researcher",
      machine: "service-bot",
      status: "running",
      presence: "online",
      // Derived from the id, never the id itself: the check below still holds.
      face: faceRows("service-bot/researcher"),
      assignments: [
        { title: "drafting Q4 summary", status: "busy", since: 940_000 },
        { title: "waiting", status: "idle", since: null },
      ],
    },
    { name: "Writer", machine: "laptop", status: "stopped", presence: "offline", face: faceRows("laptop/writer"), assignments: [] },
  ]);
  const text = JSON.stringify(agents);
  for (const secret of ["internal detail", "Working on 2", "example.com", "secret log line", "secret-project", "service-bot/researcher", "12345", "2.1.325"]) {
    assert.ok(!text.includes(secret), secret);
  }
});

test("agents is an empty list when there are no agents", () => {
  const { clock, feed } = rig();
  assert.deepEqual(feed.view(0, clock.now).agents, []);
});

test("a site with no name gives null", () => {
  const { fx, clock, feed } = rig();
  fx.site = null;
  assert.equal(feed.view(0, clock.now).site, null);
});

test("counts: busy and idle assignments, active failures plus command failures from the last 60 minutes", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [
    agent("Researcher", "service-bot", { assignments: [session("a", "one", "busy"), session("b", "two", "idle"), session("c", "three", "idle")] }),
    agent("Writer", "laptop", { assignments: [session("a", "four", "busy")] }),
    agent("Indexer", "pc"),
  ];
  fx.install = { ...fx.install, issues: [issue("no_link")] };
  fx.floors = [{ id: "laptop", revokedAt: null, lastReport: clock.now }, { id: "gone", revokedAt: 5, lastReport: 1 }];
  feed.refresh(clock.now);
  let body = feed.view(0, clock.now);
  assert.deepEqual(body.counts, { busy: 2, idle: 2, failures: 1, unknown: 0, floors: 1, floorsQuiet: 0 });

  clock.now += 1_000;
  const failedAt = clock.now;
  fx.commands = [failed("c1", "boom")];
  body = feed.view(0, clock.now);
  assert.equal(body.counts.failures, 2);

  clock.now = failedAt + 11 * 60_000;
  assert.equal(feed.view(0, clock.now).counts.failures, 2, "still counted after the 10 minutes its card would have shown");
  clock.now = failedAt + 59 * 60_000;
  assert.equal(feed.view(0, clock.now).counts.failures, 2);
  clock.now = failedAt + 3_600_000;
  assert.equal(feed.view(0, clock.now).counts.failures, 2, "exactly 60 minutes old still counts, like the 2-minute stop window");
  clock.now = failedAt + 61 * 60_000;
  body = feed.view(0, clock.now);
  assert.equal(body.counts.failures, 1);
  assert.equal(body.active.length, 1);
  assert.ok(body.events.some((e) => e.sub === "command_failed"), "the event stays in the ring");
});

test("the 60-minute failure count does not depend on the event ring", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "t", "idle")] })];
  feed.refresh(clock.now);
  clock.now += 1_000;
  const failedAt = clock.now;
  fx.commands = [failed("c1", "boom")];
  assert.equal(feed.view(0, clock.now).counts.failures, 1);
  for (let i = 0; i < 120; i++) {
    clock.now += 1_000;
    fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "t", "busy")] })];
    feed.refresh(clock.now);
    fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "t", "idle")] })];
    feed.refresh(clock.now);
  }
  const body = feed.view(0, clock.now);
  assert.equal(body.events.length, 100);
  assert.ok(!body.events.some((e) => e.sub === "command_failed"), "the failure is long gone from the ring");
  assert.equal(body.counts.failures, 1, "but it is still inside its hour");
  clock.now = failedAt + 3_600_000;
  assert.equal(feed.view(0, clock.now).counts.failures, 1, "exactly 60 minutes old still counts");
  clock.now = failedAt + 3_600_001;
  assert.equal(feed.view(0, clock.now).counts.failures, 0, "and goes by age");
});

test("failures found together are emitted oldest first, by when they finished, then by when they were made", () => {
  const { fx, clock, feed } = rig();
  feed.refresh(clock.now);
  clock.now += 2_000;
  // The registry lists the newest first.
  fx.commands = [
    failed("c4", "fourth", { createdAt: 9, finishedAt: 400 }),
    failed("c3", "third", { createdAt: 30, finishedAt: 300 }),
    failed("c2", "second", { createdAt: 20, finishedAt: 300 }),
    failed("c1", "first", { createdAt: 10, finishedAt: 100 }),
  ];
  const { events } = feed.view(0, clock.now);
  assert.deepEqual(events.map((e) => [e.seq, e.reason]), [[1, "first"], [2, "second"], [3, "third"], [4, "fourth"]]);
});

test("an offline agent's assignments are not counted as busy or idle", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [
    agent("Researcher", "service-bot", { assignments: [session("a", "one", "busy"), session("b", "two", "idle")] }),
    agent("Writer", "laptop", { presence: "offline", assignments: [session("a", "four", "busy"), session("b", "five", "busy"), session("c", "six", "idle")] }),
    agent("Editor", "desk", { presence: "stale", assignments: [session("a", "seven", "busy")] }),
  ];
  feed.refresh(clock.now);
  const { counts, events } = feed.view(0, clock.now);
  assert.equal(counts.busy, 2, "the stale agent still counts; the offline one does not");
  assert.equal(counts.idle, 1);
  assert.equal(events.length, 0);

  // It counts again as soon as it reports.
  fx.agents[1] = { ...fx.agents[1], presence: "online" };
  const back = feed.view(0, clock.now).counts;
  assert.deepEqual([back.busy, back.idle], [4, 2]);
});

test("the view is plain JSON: no undefined fields", () => {
  const { fx, clock, feed } = rig();
  fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "t", "idle")] })];
  feed.refresh(clock.now);
  fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "t", "busy")] })];
  fx.commands = [failed("c1", "boom")];
  fx.install = { ...fx.install, issues: [issue("disk_low")] };
  assert.deepEqual(JSON.parse(JSON.stringify(feed.view(0, clock.now))), feed.view(0, clock.now));
});

test("size sets how many events the ring keeps", () => {
  const { fx, clock, feed } = rig(3);
  fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "t", "idle")] })];
  feed.refresh(clock.now);
  for (let i = 0; i < 5; i++) {
    fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "t", "busy")] })];
    feed.refresh(clock.now);
    fx.agents = [agent("Researcher", "service-bot", { assignments: [session("s1", "t", "idle")] })];
    feed.refresh(clock.now);
  }
  assert.deepEqual(feed.view(0, clock.now).events.map((e) => e.seq), [3, 4, 5]);
});

// The stubs above follow the documented shapes; this one runs the feed over
// the real registry, auth, install run and site so a change to any of them
// shows up here.
test("over the real hub parts: a task, a failed order, an install issue and a quiet floor", async () => {
  const clock = { now: Date.parse("2026-12-07T12:00:00Z") };
  const db = openDb(":memory:");
  const registry = new Registry(db);
  const auth = new Auth(db, { clock: () => clock.now });
  const site = new Site(db);
  const install = new InstallRun(db, { clock: () => clock.now });
  site.setName("Mellon Household");
  auth.addFloor("laptop");
  const feed = new DisplayFeed({ registry, auth, install, site, version: "9.9.9", clock: () => clock.now });
  const report = (status, extra = {}) =>
    registry.report({
      machine: "laptop",
      agents: [{ name: "Researcher", status: "running", assignments: [{ id: "s1", title: "drafting Q4 summary", status }] }],
      now: clock.now,
      ...extra,
    });

  report("idle");
  feed.refresh(clock.now);

  clock.now += 2_000;
  report("busy");
  let body = feed.view(0, clock.now);
  assert.deepEqual(body.events, [{ seq: 1, at: clock.now, kind: "task_started", agent: "Researcher", machine: "laptop", task: "drafting Q4 summary" }]);
  assert.deepEqual(body.counts, { busy: 1, idle: 0, failures: 0, unknown: 0, floors: 1, floorsQuiet: 0 });
  assert.equal(body.site, "Mellon Household");
  assert.equal(body.version, "9.9.9");

  const queued = registry.enqueue({ action: "restart", agentId: "laptop/researcher", now: clock.now });
  const id = queued.commands[0].id;
  clock.now += 2_000;
  report("busy", { acks: [id], results: [{ id, ok: false, output: "unit not found\nsee journal" }] });
  const lastReport = clock.now;
  body = feed.view(body.next, clock.now);
  assert.deepEqual(body.events, [{ seq: 2, at: clock.now, kind: "failure", sub: "command_failed", agent: "Researcher", machine: "laptop", action: "restart", reason: "unit not found" }]);
  assert.equal(body.counts.failures, 1);

  await install.tick({ observe: async () => ({ address: null, gateway: null }), owner: () => false, enrolled: () => false });
  clock.now += 2_000;
  body = feed.view(body.next, clock.now);
  assert.deepEqual(body.events.map((e) => [e.kind, e.sub, e.code]), [["failure", "install_issue", "no_link"]]);
  assert.equal(body.install.phase, "power");
  assert.equal(body.install.devices, 0);
  assert.equal(body.counts.failures, 2);

  clock.now = lastReport + 120_000;
  body = feed.view(body.next, clock.now);
  assert.deepEqual(body.notices, [{ sub: "floor_quiet", machine: "laptop", since: lastReport }]);
  assert.equal(body.counts.floorsQuiet, 1);
});

// The registry's history() holds only the latest 50 orders. An order that was
// acked and then fell out of that window can still fail, or expire, later.
function overRealRegistry() {
  const clock = { now: Date.parse("2026-12-07T12:00:00Z") };
  const registry = new Registry(openDb(":memory:"));
  const feed = new DisplayFeed({
    registry,
    auth: { floors: () => [] },
    install: { view: () => ({ phase: "complete", events: [], issues: [], devices: [], complete: true }) },
    site: { name: () => "Mellon Household" },
    version: "9.9.9",
    clock: () => clock.now,
  });
  registry.report({ machine: "laptop", agents: [{ name: "Researcher", status: "running" }], now: clock.now });
  feed.refresh(clock.now);                                                    // the seed
  const send = (action, message) => registry.enqueue({ action, agentId: "laptop/researcher", message, now: clock.now }).commands[0].id;
  const scrollOut = () => {
    for (let i = 0; i < 60; i++) send("direct", `later ${i}`);
    clock.now += 2_000;
    feed.refresh(clock.now);
  };
  return { clock, registry, feed, send, scrollOut };
}

test("a failure is seen although its order has scrolled out of the registry's latest 50", () => {
  const { clock, registry, feed, send, scrollOut } = overRealRegistry();
  const id = send("restart");
  registry.report({ machine: "laptop", acks: [id], now: clock.now });
  scrollOut();
  assert.ok(!registry.history(clock.now).commands.some((c) => c.id === id), "the order is out of the window");
  clock.now += 30_000;
  registry.report({ machine: "laptop", results: [{ id, ok: false, output: "unit not found\nsee journal" }], now: clock.now });
  const { events, counts } = feed.view(0, clock.now);
  assert.deepEqual(events.map((e) => [e.sub, e.agent, e.machine, e.action, e.reason]), [["command_failed", "Researcher", "laptop", "restart", "unit not found"]]);
  assert.equal(counts.failures, 1);
  assert.equal(feed.view(0, clock.now + 2_000).events.length, 1, "and once");
});

test("an acked order that expires after scrolling out of the window is a failure too", () => {
  const { clock, registry, feed, send, scrollOut } = overRealRegistry();
  const id = send("restart");
  registry.report({ machine: "laptop", acks: [id], now: clock.now });
  scrollOut();
  clock.now += ACK_TIMEOUT_MS;
  const { events } = feed.view(0, clock.now);
  assert.deepEqual(events.map((e) => [e.sub, e.reason]), [["command_failed", "reporter acked but sent no result"]]);
});

test("a failure the feed already told of is not told again when the floor resends it", () => {
  const { clock, registry, feed, send, scrollOut } = overRealRegistry();
  const id = send("restart");
  registry.report({ machine: "laptop", acks: [id], now: clock.now });
  scrollOut();
  registry.report({ machine: "laptop", results: [{ id, ok: false, output: "boom" }], now: clock.now });
  assert.equal(feed.view(0, clock.now).events.length, 1);
  clock.now += 5_000;
  registry.report({ machine: "laptop", results: [{ id, ok: false, output: "boom" }], now: clock.now });
  assert.equal(feed.view(0, clock.now).events.length, 1);
});

// ---- GET /api/display ----
// The endpoint over the real app, built the way api.test.js builds the hub.
// The screen service reads it from the hub's own machine; nobody signs in.
const TOKEN = "mellonbot-dev-token-000000000000";
const PASSWORD = "correct horse battery";
const LOCAL = { remoteAddress: "127.0.0.1" };
const LAN = { remoteAddress: "192.168.1.50" };
const JSON_TYPE = { "content-type": "application/json" };
const BODY_KEYS = ["active", "agents", "counts", "events", "install", "next", "notices", "site", "version"];

// owner: false leaves the hub un-set-up, for the test that walks the wizard.
async function hub({ owner = true } = {}) {
  const db = openDb(":memory:");
  const time = { now: Date.parse("2026-12-07T12:00:00Z") };
  const clock = () => time.now;
  const auth = new Auth(db, { clock });
  auth.importFloor("mellonbot", TOKEN);
  if (owner) await auth.addUser({ username: "ethan", displayName: "Ethan", role: "owner", password: PASSWORD });
  const site = new Site(db);
  site.setName("Mellon Household");
  const app = createApp({ registry: new Registry(db), auth, site, backendUrl: "https://switchboard.example.com", version: "v-123", clock });
  return { app, db, time, setup: new Setup(db, { clock }) };
}

const call = (app, path, init, info = LAN) => app.fetch(new Request(`http://hub.lan:7420${path}`, init), info);

const floorReport = (app, body) =>
  call(app, "/api/report", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, ...JSON_TYPE }, body: JSON.stringify(body) });

const working = (id, title) => ({ agents: [{ name: "Researcher", status: "running", assignments: [{ id, title, status: "busy" }] }] });

test("display answers on loopback, with no sign-in", async () => {
  const { app } = await hub();
  for (const remoteAddress of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
    const res = await call(app, "/api/display", {}, { remoteAddress });
    assert.equal(res.status, 200, remoteAddress);
    assert.match(res.headers.get("content-type"), /application\/json/);
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), BODY_KEYS, remoteAddress);
    assert.equal(body.site, "Mellon Household");
    assert.equal(body.version, "v-123");
  }
});

test("display refuses the LAN, and no header can make a LAN caller loopback or the reverse", async () => {
  const { app } = await hub();
  const refused = await call(app, "/api/display", {}, LAN);
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { error: "forbidden" });

  // The socket address is all that counts; forwarding headers are ignored.
  const loopbackSaysLan = await call(app, "/api/display", { headers: { "x-forwarded-for": "192.168.1.50" } }, LOCAL);
  assert.equal(loopbackSaysLan.status, 200);
  const lanSaysLoopback = await call(app, "/api/display", { headers: { "x-forwarded-for": "127.0.0.1" } }, LAN);
  assert.equal(lanSaysLoopback.status, 403);

  const spoofed = { "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1", forwarded: "for=127.0.0.1", "x-forwarded-host": "localhost" };
  assert.equal((await call(app, "/api/display", { headers: spoofed }, LAN)).status, 403);
  // Asking for localhost by name changes nothing either.
  assert.equal((await app.fetch(new Request("http://localhost:7420/api/display"), LAN)).status, 403);

  // Other addresses, and no address at all (nothing says where it came from).
  for (const remoteAddress of ["10.0.0.2", "fe80::1", "::ffff:192.168.1.50", ""]) {
    assert.equal((await call(app, "/api/display", {}, { remoteAddress })).status, 403, remoteAddress);
  }
  assert.equal((await app.fetch(new Request("http://hub.lan:7420/api/display"))).status, 403);
});

test("display leaks no secrets: not the setup link, a join code, a floor token, a password or a device address", async () => {
  const h = await hub({ owner: false });
  const setupToken = h.setup.newToken();
  assert.ok(setupToken.length >= 20);

  // First-run wizard, as the installer's link would drive it.
  const owner = { username: "ethan", displayName: "Ethan", password: PASSWORD, siteName: "Mellon Household", accent: "#0F6E6A" };
  const done = await call(h.app, "/api/setup/finish", { method: "POST", headers: { ...JSON_TYPE, "x-setup-token": setupToken }, body: JSON.stringify(owner) });
  assert.equal(done.status, 200);
  const cookie = done.headers.get("set-cookie").split(";")[0];

  // An issued floor join code.
  const issued = await call(h.app, "/api/floors/code", { method: "POST", headers: { ...JSON_TYPE, cookie }, body: "{}" });
  assert.equal(issued.status, 200);
  const { code } = await issued.json();
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

  // A device on the LAN, which the install view carries by name and address.
  await h.app.install.tick({
    observe: async () => ({ address: "192.168.1.5", gateway: "192.168.1.1", devices: [{ ip: "192.168.1.77", name: "study-laptop", type: "computer" }], scanLimited: false, mdns: true }),
    owner: () => true,
    enrolled: () => false,
  });

  // A floor reporting with its token, with work in progress.
  assert.equal((await floorReport(h.app, working("s1", "drafting Q4 summary"))).status, 200);

  const res = await call(h.app, "/api/display", {}, LOCAL);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.install.devices, 1, "the device is counted");
  assert.equal(body.counts.busy, 1, "the report reached the feed");

  const text = JSON.stringify(body);
  for (const secret of [setupToken, code, code.replace("-", ""), TOKEN, PASSWORD, '"ip"', "192.168.", "study-laptop"]) {
    assert.ok(!text.includes(secret), `the body must not contain ${secret}`);
  }
});

test("since is a cursor over the real app: events from that seq on, and next is one past the last", async () => {
  const { app, time } = await hub();
  await call(app, "/api/display", {}, LOCAL); // the first look only records the state
  for (const title of ["first task", "second task", "third task"]) {
    time.now += 2_000;
    assert.equal((await floorReport(app, working(title, title))).status, 200);
    await call(app, "/api/display", {}, LOCAL); // every look turns what changed into events
  }
  const seen = async (query) => {
    const res = await call(app, `/api/display${query}`, {}, LOCAL);
    assert.equal(res.status, 200, query);
    const body = await res.json();
    return { seqs: body.events.map((e) => e.seq), next: body.next };
  };

  assert.deepEqual(await seen(""), { seqs: [1, 2, 3], next: 4 });
  assert.deepEqual(await seen("?since=2"), { seqs: [2, 3], next: 4 });
  assert.deepEqual(await seen("?since=4"), { seqs: [], next: 4 });
  // Anything that is not a cursor reads as from the start.
  for (const bad of ["abc", "-5", "", "NaN"]) {
    assert.deepEqual(await seen(`?since=${bad}`), { seqs: [1, 2, 3], next: 4 }, `since=${bad}`);
  }
  const first = (await (await call(app, "/api/display?since=1", {}, LOCAL)).json()).events[0];
  assert.deepEqual(first, { seq: 1, at: first.at, kind: "task_started", agent: "Researcher", machine: "mellonbot", task: "first task" });
});

test("the app carries the feed it serves", async () => {
  const { app } = await hub();
  assert.ok(app.display instanceof DisplayFeed);
  await call(app, "/api/display", {}, LOCAL);
  await floorReport(app, working("s1", "drafting Q4 summary"));
  const served = await (await call(app, "/api/display", {}, LOCAL)).json();
  assert.equal(served.events.length, 1);
  assert.deepEqual(app.display.view(0), served);
});

test("each agent card carries the pixels of its face, so the screens draw no icon of their own", () => {
  const { fx, feed } = rig();
  fx.agents = [agent("Sentinel", "hq"), agent("Operator", "hq")];
  feed.refresh();
  const [sentinel, operator] = feed.view().agents;

  // 16 x 12 of lit and dark, the same grid shape as display/art/*.txt.
  for (const a of [sentinel, operator]) {
    assert.equal(a.face.length, H);
    for (const row of a.face) assert.match(row, new RegExp(`^[.#]{${W}}$`));
  }
  // Two agents do not share a face, and the face is the module's, not a copy
  // of the algorithm living here.
  assert.deepEqual(sentinel.face, faceRows("hq/sentinel"));
  assert.notDeepEqual(sentinel.face, operator.face);

  // The emblem the owner picked wins, and it is the house set's own drawing.
  fx.faces = { "hq/sentinel": "shield" };
  feed.refresh();
  assert.deepEqual(feed.view().agents[0].face, FACES.shield);
});

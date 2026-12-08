// The Staff page's view logic (public/staff.js), which has no DOM in it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDirectory, buildLedger, buildProposals, buildView, initials, livePanel, liveRun, proposalStage, span, staffMember, workOrder } from "../public/staff.js";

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
  assert.deepEqual([failed.state, failed.failed, failed.action, failed.output], ["Not done", true, "Stop", ""]);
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
  assert.deepEqual(view.tiles.map((t) => [t.label, t.value]), [["Busy", "1"], ["Available", "1"], ["Out", "2"], ["Proposals", "0"], ["Sign-offs", "0"], ["Not done 24h", "1"], ["Instructions 24h", "1"]]);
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

test("profiles name staff, and live sessions show as assignments", () => {
  const claude = agent("laptop", "Claude Code", {
    displayName: "Claude", title: "Executive Assistant", department: "Front Office", kind: "staff", source: "claude-code",
    assignments: [
      { id: "s1", title: "Write up what everyone did yesterday", status: "busy", startedAt: NOW - 14 * 60_000, updatedAt: NOW - 1000, where: "/home/u" },
      { id: "s2", title: "Tidy the shared drive", status: "idle", startedAt: NOW - 62 * 60_000, updatedAt: NOW - 20 * 60_000 },
    ],
  });
  const m = staffMember(claude, NOW);
  assert.deepEqual([m.name, m.reportedAs, m.role, m.state, m.task], ["Claude", "Claude Code", "Executive Assistant · Front Office", "Busy", "Working on 1 of 2 assignments."]);
  assert.deepEqual(m.jobs.map((j) => [j.title, j.busy, j.meta]), [
    ["Write up what everyone did yesterday", true, "started 14m ago · working now"],
    ["Tidy the shared drive", false, "started 1h ago · idle 20m"],
  ]);

  const idle = staffMember({ ...claude, assignments: [claude.assignments[1]] }, NOW);
  assert.deepEqual([idle.state, idle.task], ["Available", "1 assignment open, none being worked on right now."]);
  const one = staffMember({ ...claude, assignments: [claude.assignments[0]] }, NOW);
  assert.equal(one.task, "Working on 1 assignment.");
  const none = staffMember({ ...claude, assignments: [], title: null }, NOW);
  assert.deepEqual([none.state, none.task, none.role], ["Available", "Ready for instructions.", "Front Office"]);
  // Someone who is out has no live assignments, whatever was last reported.
  assert.deepEqual(staffMember({ ...claude, presence: "offline" }, NOW).jobs, []);

  const view = buildView({ agents: [claude], floors: [], commands: [], now: NOW, query: "shared drive" });
  assert.deepEqual(view.floors.filter((f) => f.visible).map((f) => f.id), ["laptop"]);
  assert.equal(buildView({ agents: [claude], now: NOW, query: "front office" }).floors[0].visible, true);
});

test("equipment and things to review stay off the staff floor", () => {
  const agents = [
    agent("laptop", "claude-code", { kind: "staff" }),
    agent("laptop", "ollama", { kind: "equipment", source: "systemd", displayName: "Ollama", note: "Runs language models", detail: "Ollama Service" }),
    agent("hq", "backup", { kind: "equipment", source: "systemd", status: "stopped", detail: "Nightly backup" }),
    agent("hq", "old-box", { kind: "equipment", presence: "offline", status: "running" }),
    agent("laptop", "melltron-status", { kind: "review", source: "systemd", detail: "status reporter" }),
    agent("laptop", "noise", { kind: "ignored", source: "systemd" }),
  ];
  const view = buildView({ agents, floors: [{ id: "laptop", lastReport: NOW, presence: "online" }], commands: [], now: NOW });
  assert.deepEqual(view.floors.flatMap((f) => f.staff.map((m) => m.name)), ["claude-code"]);
  assert.deepEqual(view.equipment.map((e) => [e.name, e.what, e.where, e.cond]), [
    ["backup", "Nightly backup", "hq", "Stopped"],
    ["old-box", "", "hq", "Not reporting"],
    ["Ollama", "Runs language models", "laptop", "Running"],
  ]);
  assert.deepEqual(view.review.map((r) => [r.reportedAs, r.what]), [["melltron-status", "status reporter"]]);
  assert.deepEqual(view.ignored.map((r) => r.name), ["noise"]);
  // hq reports only equipment and is not enrolled here, so it is not a staffed floor.
  assert.equal(view.summary, "1 on staff · 1 floor, 1 open · 3 equipment · 1 to review");
  assert.deepEqual(view.chips.map((c) => c.label), ["All 1", "Busy 0", "Available 1", "Out 0"]);
  // Equipment going quiet is not a staff problem.
  assert.equal(view.attention.length, 0);
});

test("sign-offs lead the attention list, and work orders name their sender", () => {
  const waiting = command({ id: "cmd_w", state: "pending", sentBy: "sam", sentByName: "Sam", risk: "may send something outside the company",
    message: "Send the weekly summary to the whole family list.", createdAt: NOW - 12 * 60_000, finishedAt: null, output: null, ok: null });
  const memo = (id, agentName) => command({ id, agentName, action: "broadcast", state: "pending", batch: "memo_1", sentBy: "sam", sentByName: "Sam",
    risk: "goes to all staff", message: "Building maintenance at 6pm.", createdAt: NOW - 60_000, finishedAt: null, output: null, ok: null });
  const pending = [waiting, memo("cmd_m1", "claude"), memo("cmd_m2", "filekeeper"), memo("cmd_m3", "copilot")];
  const failed = command({ id: "cmd_f", state: "failed", ok: false, sentByName: "Ethan" });
  const view = buildView({ commands: [...pending, failed], pending, now: NOW });

  assert.deepEqual(view.attention.map((a) => a.kind), ["signoff", "signoff", "failed"]);
  const [first, second] = view.attention;
  assert.deepEqual([first.id, first.text, first.meta], ["cmd_w", "Sam wants to give claude instructions", "waiting 12m · may send something outside the company"]);
  assert.equal(first.order.message, "Send the weekly summary to the whole family list.");
  // One sign-off for the whole memo, not one per copy.
  assert.deepEqual([second.id, second.text], ["cmd_m1", "Sam wants to send an all-staff memo to 3 staff"]);
  assert.deepEqual(view.tiles.find((t) => t.label === "Sign-offs").value, "2");

  const row = workOrder(waiting, NOW);
  assert.deepEqual([row.state, row.pending, row.meta], ["Sign-off", true, "Sam · 12m ago · floor hq · waiting for the owner"]);
  assert.equal(workOrder(command({ sentByName: "Ethan", decidedBy: "ethan" }), NOW).meta, "Ethan · 1m ago · floor hq · signed off by ethan · done in 2s");
  assert.deepEqual([workOrder(command({ state: "declined", output: "Declined by Ethan" }), NOW).state, workOrder(command({ state: "declined" }), NOW).failed], ["Declined", false]);
  assert.equal(workOrder(command({ action: "restart", state: "pending", sentByName: "Sam" }), NOW).wants("claude"), "start claude over");
});

test("the page offers only what a member of staff's floor can carry out", () => {
  const all = staffMember(agent("hq", "old-reporter"), NOW);
  assert.deepEqual([all.canDirect, all.canStop, all.canRestart], [true, true, true]);
  const service = staffMember(agent("hq", "service", { can: ["stop", "restart"] }), NOW);
  assert.deepEqual([service.canDirect, service.canStop, service.canRestart], [false, true, true]);
  const claude = staffMember(agent("hq", "Claude Code", { can: [] }), NOW);
  assert.deepEqual([claude.canDirect, claude.canStop, claude.canRestart], [false, false, false]);
});

test("a timer-started agent is On a schedule between runs and Busy during one", () => {
  const sched = { next: NOW + 3 * 3600_000, last: NOW - 2 * 3600_000, timer: "mell0z-core.timer" };
  const waiting = staffMember(agent("service-bot", "mell0z-core", { source: "systemd", kind: "staff", status: "stopped", schedule: sched }), NOW);
  assert.equal(waiting.state, "On a schedule");
  assert.match(waiting.task, /^Next run in 3h \(\d{1,2}:\d\d( [AP]M)?\)\. Last ran 2h ago\.$/);
  assert.equal(waiting.pill, "ms-pill--off");
  const running = staffMember(agent("service-bot", "mell0z-core", { source: "systemd", kind: "staff", status: "running", schedule: sched }), NOW);
  assert.deepEqual([running.state, running.task], ["Busy", "Doing its scheduled run now."]);
  const soon = staffMember(agent("service-bot", "x", { source: "systemd", status: "stopped", schedule: { next: NOW + 40_000, last: null } }), NOW);
  assert.equal(soon.task, "Next run in 40s.");
  const none = staffMember(agent("service-bot", "x", { source: "systemd", status: "stopped", schedule: { next: null, last: null } }), NOW);
  assert.equal(none.task, "No run scheduled.");
  // A machine that has gone quiet is Out, schedule or not.
  assert.equal(staffMember(agent("service-bot", "x", { presence: "offline", status: "stopped", schedule: sched }), NOW).state, "Out");

  const view = buildView({ agents: [
    agent("service-bot", "mell0z-core", { source: "systemd", kind: "staff", status: "stopped", schedule: sched }),
    agent("service-bot", "backup", { source: "systemd", kind: "equipment", status: "stopped", note: "Backs up Nextcloud", schedule: sched }),
  ], now: NOW });
  assert.deepEqual(view.chips.map((c) => c.label), ["All 1", "Busy 0", "Available 0", "Out 0", "On a schedule 1"]);
  assert.deepEqual([view.equipment[0].cond, view.equipment[0].what.startsWith("Backs up Nextcloud · next run in 3h")], ["On a schedule", true]);
  assert.equal(buildView({ agents: [agent("service-bot", "mell0z-core", { source: "systemd", kind: "staff", status: "stopped", schedule: sched })], now: NOW, filter: "On a schedule" }).floors[0].visible, true);
});

test("old work orders leave the 24h tiles but stay in the list", () => {
  const old = command({ id: "cmd_old", createdAt: NOW - 25 * 3600_000, state: "failed", ok: false });
  const view = buildView({ commands: [command(), old], now: NOW });
  assert.deepEqual(view.tiles.slice(5).map((t) => t.value), ["0", "1"]);
  assert.equal(view.orders.length, 2);
  assert.equal(view.attention.length, 0);
});

test("a Claude Code subagent is on call while its floor checks in, and Out when it does not", () => {
  const sub = (extra = {}) => agent("hq", "lab-ops", { source: "claude-agent", detail: "Use for the lab Pis.", can: [], ...extra });
  const on = staffMember(sub(), NOW);
  assert.equal(on.state, "Available");
  assert.equal(on.task, "On call through Claude Code. Use for the lab Pis.");
  assert.equal(on.canDirect, false);
  assert.equal(staffMember(sub({ detail: null }), NOW).task, "On call through Claude Code.");
  const gone = staffMember(sub({ presence: "offline", lastSeen: NOW - 3600_000 }), NOW);
  assert.equal(gone.state, "Out");
});

const proposal = (file, extra = {}) => ({
  id: `hq/${file}`, machine: "hq", file, title: file, author: file.split("-2026")[0], body: "", status: null, risk: null,
  changedSinceDecided: false, updatedAt: NOW - 3600_000, decision: null, decidedAt: null, ...extra,
});

test("proposals: what needs the owner comes riskiest then oldest, approved work stays open until reported back", () => {
  const list = [
    proposal("registrar-2026-11-25-a.md", { risk: "low", updatedAt: NOW - 9_000_000 }),
    proposal("sentinel-2026-11-25-b.md", { risk: "high" }),
    proposal("sentinel-2026-11-25-c.md", { decision: "approved", decidedAt: NOW - 1000 }),
    proposal("sentinel-2026-11-25-d.md", { decision: "approved", decidedAt: NOW - 2000, status: "Applied.\n" }),
    proposal("fleet-steward-2026-11-25-e.md", { decision: "approved", changedSinceDecided: true }),
    proposal("fleet-steward-2026-11-25-f.md", { decision: "declined" }),
  ];
  assert.deepEqual(list.map(proposalStage), ["waiting", "waiting", "approved", "reported", "changed", "declined"]);
  const all = buildProposals(list);
  assert.deepEqual(all.needs.map((p) => p.file[0]), ["s", "f", "r"]);
  assert.deepEqual(all.open.map((p) => p.file), ["sentinel-2026-11-25-c.md"]);
  assert.equal(all.closed.length, 2);
  assert.equal(all.waiting, 3);
  assert.deepEqual(all.chips.map((c) => c.label), ["All 6", "fleet-steward · 1 waiting", "registrar · 1 waiting", "sentinel · 1 waiting"]);
  const one = buildProposals(list, { author: "sentinel" });
  assert.deepEqual([one.needs.length, one.open.length, one.closed.length], [1, 1, 1]);
  assert.equal(one.chips.find((c) => c.pressed).id, "sentinel");
});

test("waiting proposals reach the Staff tab: a tile, one attention line, and a count on the author's card", () => {
  const view = buildView({
    agents: [agent("hq", "sentinel"), agent("hq", "registrar")],
    floors: [{ id: "hq", presence: "online", lastReport: NOW }],
    proposals: [proposal("sentinel-2026-11-25-b.md"), proposal("sentinel-2026-11-25-c.md", { decision: "approved" })],
    now: NOW,
  });
  assert.deepEqual(view.tiles.find((t) => t.label === "Proposals").value, "1");
  assert.deepEqual(view.attention[0], { kind: "proposals", text: "1 proposal waits for your decision", meta: "sentinel" });
  const staff = view.floors[0].staff;
  assert.deepEqual(staff.map((m) => [m.reportedAs, m.proposals]), [["registrar", 0], ["sentinel", 1]]);
});

test("ledger lines group by day and say who decided", () => {
  const days = buildLedger([
    { seq: 3, at: NOW - 1000, kind: "proposal", event: "approved", title: "Swap PSU", staff: "fleet-steward", machine: "hq", byName: "Ethan", note: "Weekend." },
    { seq: 2, at: NOW - 2000, kind: "order", event: "sent", title: "All-staff memo: hi", staff: null, machine: null, byName: "Ethan", note: null },
    { seq: 1, at: NOW - 3 * 86_400_000, kind: "order", event: "failed", title: "Instructions: x", staff: "sentinel", machine: "hq", byName: null, note: "boom" },
  ], NOW);
  assert.deepEqual(days.map((d) => [d.name, d.items.length]).slice(0, 1), [["Today", 2]]);
  assert.equal(days.length, 2);
  const [approved, memo] = days[0].items;
  assert.deepEqual([approved.state, approved.note], ["Approved", "Weekend."]);
  assert.match(approved.meta, /^fleet-steward · by Ethan · floor hq · /);
  assert.match(memo.meta, /^all staff · by Ethan · /);
  assert.deepEqual([days[1].items[0].state, days[1].items[0].meta.split(" · ")[1]], ["Not done", "from the floor"]);
});

test("the Decisions tab names the real end of a run", () => {
  const [day] = buildLedger([
    { seq: 1, at: NOW - 1000, kind: "order", event: "ended", title: "Instructions: x", staff: "claude", machine: "hq", byName: null, note: "answered" },
    { seq: 2, at: NOW - 2000, kind: "order", event: "ended", title: "Instructions: y", staff: "claude", machine: "hq", byName: null, note: "ended without an answer · ■ done" },
    { seq: 3, at: NOW - 3000, kind: "order", event: "ended", title: "Instructions: z", staff: "claude", machine: "hq", byName: null, note: "no answer after 2 hours" },
  ], NOW);
  const looks = day.items.map((i) => [i.state, i.pill, i.mark]);
  assert.deepEqual(looks, [
    ["Answered", "ms-pill--ok", "✓"],
    ["Ended, no answer", "ms-pill--warn", "!"],
    ["Ended, no answer", "ms-pill--warn", "!"],
  ]);
  assert.equal(day.items[0].kind, "Work order");
});

test("a narrated run reads as steps: the newest order only, the step under way, and where the gate stopped it", () => {
  const t0 = Date.parse("2026-11-25T10:00:00Z");
  const logs = [
    "=== 2026-11-25T09:00:00+00:00 order ===", "old order", "=== working ===", "■ done in 0m10s",
    "=== 2026-11-25T10:00:00+00:00 order ===", "Apply sentinel-2026-11-25-x.md", "=== working ===",
    "▶ started · model claude-opus-5-5",
    "§ STEP 1: confirm the host", "$ hostname", "✓ HQ",
    "§ STEP 2: restart melloneye", "$ sudo systemctl restart melloneye",
  ];
  let run = liveRun(logs, t0 + 125_000);
  assert.deepEqual([run.order, run.running, run.outcome, run.elapsed, run.current, run.commands], ["Apply sentinel-2026-11-25-x.md", true, "Working", "2m", "STEP 2: restart melloneye", 2]);
  assert.deepEqual(run.steps.map((s) => [s.title, s.state]), [["Getting started", "done"], ["STEP 1: confirm the host", "done"], ["STEP 2: restart melloneye", "active"]]);

  run = liveRun([...logs, "⛔ Blocked: not quoted in the proposal", "= Partly applied: step 2 blocked.", "■ done in 2m30s · $0.12"], t0 + 200_000);
  assert.deepEqual([run.running, run.outcome, run.elapsed, run.end, run.blocks, run.summary], [false, "Stopped", "", "done in 2m30s · $0.12", 1, ["Partly applied: step 2 blocked."]]);
  assert.equal(run.steps.at(-1).state, "stopped");
  assert.equal(liveRun(["plain log line"]), null);
});

test("a member in the middle of a narrated run is Busy, even if the floor says only that their unit runs", () => {
  const logs = ["=== 2026-11-25T10:00:00+00:00 order ===", "Health check", "=== working ===", "§ STEP 1: HQ", "$ uptime"];
  const busy = staffMember(agent("hq", "fleet-steward", { logs }), Date.parse("2026-11-25T10:01:00Z"));
  assert.deepEqual([busy.state, busy.task, busy.live.current], ["Busy", "Working on “Health check”", "STEP 1: HQ"]);
  const done = staffMember(agent("hq", "fleet-steward", { logs: [...logs, "■ done in 1m00s"] }), Date.parse("2026-11-25T10:02:00Z"));
  assert.equal(done.state, "Available");
  const away = staffMember(agent("hq", "fleet-steward", { logs, presence: "offline" }), Date.parse("2026-11-25T10:02:00Z"));
  assert.equal(away.state, "Out");
});

test("live wall panels: the step under way, a step track, and the newest lines of the run", () => {
  const logs = [
    "=== 2026-11-25T10:00:00+00:00 order ===", "brief", "=== working ===", "▶ started",
    "§ STEP 1: read reports", ...Array.from({ length: 10 }, (_, i) => `◇ read r${i}.md`),
    "§ STEP 2: write the brief", "✎ reports/chief-of-staff/brief.md",
  ];
  const m = staffMember(agent("hq", "chief-of-staff", { logs }), Date.parse("2026-11-25T10:03:00Z"));
  const p = livePanel(m);
  assert.equal(p.headline, "STEP 2: write the brief");
  assert.deepEqual(p.steps.map((s) => s.state), ["done", "active"]);
  assert.equal(p.feed.length, 8);
  assert.deepEqual(p.feed.at(-1), { kind: "write", text: "reports/chief-of-staff/brief.md" });
  assert.equal(p.lines, 12);
  assert.match(p.meta, /^3m so far · 11 actions · checked in/);
  const idle = livePanel(staffMember(agent("hq", "registrar", { logs: ["plain line"] }), Date.parse("2026-11-25T10:03:00Z")));
  assert.deepEqual([idle.run, idle.feed], [null, [{ kind: "say", text: "plain line" }]]);
});

test("a member started per order is on call between orders, not out", () => {
  const idle = staffMember(agent("hq", "registrar", { status: "stopped", can: ["direct", "stop"] }), NOW);
  assert.deepEqual([idle.state, idle.task], ["Available", "On call. Starts when given instructions."]);
  assert.equal(staffMember(agent("hq", "backup", { status: "stopped", can: ["stop"] }), NOW).state, "Out");
});

// The Directory lists a department's staff in a table, and the face goes with
// the name there too: it is the one page that shows everyone at once.
test("the directory carries each member's face beside their name", () => {
  const agents = [
    agent("hq", "sentinel", { kind: "staff", face: "shield" }),
    agent("hq", "registrar", { kind: "staff" }),
    agent("hq", "printer", { kind: "equipment", face: "wrench" }),
  ];
  const dir = buildDirectory({ agents, floors: [{ id: "hq", lastReport: NOW - 3000, presence: "online" }], now: NOW });
  const members = dir.departments[0].members;
  assert.deepEqual(members.map((m) => [m.name, m.face]), [["registrar", null], ["sentinel", "shield"]]);
});

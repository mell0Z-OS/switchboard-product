// The Home tab's view logic (public/home.js), which has no DOM in it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildView } from "../public/staff.js";
import { buildHome, buildQueue } from "../public/home.js";

const NOW = 10_000_000;
const agent = (extra = {}) => ({
  id: "a1", name: "operator", machine: "hq", kind: "staff", presence: "online",
  status: "running", lastSeen: NOW - 30_000, can: ["direct"], ...extra,
});
const held = (extra = {}) => ({
  id: "cmd_1", agentId: "a1", agentName: "operator", machine: "hq", action: "direct",
  sentBy: "chief-of-staff", createdAt: NOW - 600_000, state: "held", risk: "writes files",
  message: "apply the proposal", ...extra,
});
const home = (parts = {}, opts = {}) => buildHome({
  view: buildView({ now: NOW, filter: "all", query: "", ...parts }),
  proposals: parts.proposals || [], now: NOW, ...opts,
});

test("a fresh hub needs nothing and says so", () => {
  const out = home();
  assert.deepEqual(out.queue, []);
  assert.deepEqual(out.strip, { mark: "OK", busy: 0, idle: 0, failed: 0 });
  assert.equal(out.roster.counts.busy, 0);
  assert.match(out.roster.note, /no floors/i);
});

test("an order held for sign-off is the first row, and it carries its own evidence", () => {
  const out = home({ agents: [agent()], pending: [held()] }, { role: "owner" });
  const first = out.queue[0];
  assert.equal(first.kind, "signoff");
  assert.match(first.cap, /^Sign-off · waiting /);
  assert.match(first.meta, /writes files/);
  assert.equal(first.evidence, "apply the proposal");
  assert.deepEqual(first.actions.map((a) => [a.label, a.kind]), [["Send", "signoff"], ["Decline", "signoff"]]);
});

test("a manager sees the sign-off but is offered no way to decide it", () => {
  const out = home({ agents: [agent()], pending: [held()] }, { role: "manager" });
  assert.deepEqual(out.queue[0].actions.map((a) => a.kind), ["none"]);
});

test("the queue runs sign-offs, then proposals riskiest first, then review, then failures", () => {
  const prop = (id, risk, age) => ({ id, machine: "hq", file: `${id}.md`, author: "sentinel", title: `Do ${id}`, risk, body: "# x", updatedAt: NOW - age });
  const out = home({
    agents: [agent(), agent({ id: "a2", name: "unknown-unit", kind: "review" })],
    pending: [held()], commands: [held({ id: "cmd_2", state: "failed" })],
    proposals: [prop("p-low", "low", 10_000), prop("p-high", "high", 1_000)],
  }, { role: "owner" });
  assert.deepEqual(out.queue.map((r) => r.kind), ["signoff", "proposal", "proposal", "review", "failed"]);
  assert.deepEqual(out.queue.filter((r) => r.kind === "proposal").map((r) => r.id), ["p-high", "p-low"]);
  assert.deepEqual(out.queue[1].ref, { kind: "proposal", id: "p-high" });
  assert.equal(out.queue[3].actions[0].value, "#staff");
});

test("a proposal row offers Read it to anyone and decisions only to the owner", () => {
  const proposals = [{ id: "p1", machine: "hq", file: "p1.md", author: "sentinel", title: "Close port 7420", risk: "medium", body: "# x", updatedAt: NOW - 3_600_000 }];
  const asOwner = buildQueue({ view: { attention: [], review: [], floors: [] }, proposals, role: "owner", now: NOW });
  const asManager = buildQueue({ view: { attention: [], review: [], floors: [] }, proposals, role: "manager", now: NOW });
  assert.deepEqual(asOwner[0].actions.map((a) => a.kind), ["decide", "decide", "peek"]);
  assert.deepEqual(asManager[0].actions.map((a) => a.kind), ["peek"]);
  assert.equal(asOwner[0].actions[0].value, "p1:yes");
});

test("every queue row says whose face to draw, whatever kind of row it is", () => {
  const prop = { id: "p1", machine: "hq", file: "sentinel-2026-12-07-x.md", author: "Sentinel", title: "Close a port", risk: "high", body: "# x", updatedAt: NOW - 1000 };
  const out = home({ agents: [agent()], pending: [held()], commands: [held({ id: "cmd_2", state: "failed" })], proposals: [prop] }, { role: "owner" });
  const who = Object.fromEntries(out.queue.map((r) => [r.kind, r.who]));
  // The order's own agent id, whatever the floor calls it.
  assert.equal(who.signoff, "a1");
  assert.equal(who.failed, "a1");
  // A proposal names its author, not an id; the agent it belongs to is that
  // name on that floor, lowercased, which is exactly how a floor reports one.
  assert.equal(who.proposal, "hq/sentinel");
});

test("the roster splits busy from idle and keeps each task", () => {
  const out = home({ agents: [
    agent({ currentTask: "summing the day" }),
    agent({ id: "a2", name: "sentinel", status: "stopped" }),
  ] });
  assert.equal(out.roster.counts.busy, 1);
  assert.equal(out.roster.busy[0].task, "summing the day");
  assert.deepEqual(out.roster.idle.map((m) => m.name), ["sentinel"]);
});

test("staff who have not checked in are counted out, not left out of the rail", () => {
  const out = home({ agents: [
    agent({ presence: "offline", lastSeen: NOW - 86_400_000, status: "stopped" }),
    agent({ id: "a2", name: "sentinel", presence: "offline", lastSeen: NOW - 86_400_000, status: "stopped" }),
  ] });
  assert.equal(out.roster.counts.busy, 0);
  assert.equal(out.roster.counts.idle, 0);
  assert.equal(out.roster.counts.out, 2);
  assert.deepEqual(out.roster.out.map((m) => m.name), ["operator", "sentinel"]);
});

test("a failed order of the day is a red row and the strip's F count", () => {
  const out = home({ agents: [agent()], commands: [held({ state: "failed" })] });
  assert.equal(out.roster.counts.failed, 1);
  assert.equal(out.roster.failed[0].name, "operator");
  assert.equal(out.strip.failed, 1);
  assert.equal(out.strip.mark, "!");
});

test("this hub reports what the API gives and leaves out what it does not", () => {
  const rows = (o) => o.hub.map((r) => r.label);
  const full = home(
    { agents: [agent()], floors: [{ id: "hq", presence: "online", lastReport: NOW - 60_000 }] },
    { lead: { name: "chief-of-staff" }, provider: { state: "connected" }, version: "0.6.1" },
  );
  assert.deepEqual(rows(full), ["FLOORS", "PROVIDER", "LEAD", "HUB"]);
  assert.equal(full.hub.find((r) => r.label === "LEAD").value, "chief-of-staff");
  assert.equal(full.hub.find((r) => r.label === "FLOORS").value, "1 of 1 open");
  assert.deepEqual(rows(home()), ["FLOORS", "PROVIDER", "LEAD"]);
  assert.match(home().hub.find((r) => r.label === "LEAD").value, /not chosen/i);
});

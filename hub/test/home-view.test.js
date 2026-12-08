// The Home tab's view logic (public/home.js), which has no DOM in it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildView } from "../public/staff.js";
import { buildHome } from "../public/home.js";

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
  view: buildView({ now: NOW, filter: "all", query: "", ...parts }), now: NOW, ...opts,
});

test("a fresh hub needs nothing and says so", () => {
  const out = home();
  assert.deepEqual(out.needs, []);
  assert.deepEqual(out.strip, { mark: "OK", busy: 0, idle: 0, failed: 0 });
  assert.equal(out.roster.counts.busy, 0);
  assert.match(out.roster.note, /no floors/i);
});

test("an order held for sign-off is the first thing needing you", () => {
  const out = home({ agents: [agent()], pending: [held()] }, { role: "owner" });
  assert.equal(out.needs[0].kind, "signoff");
  assert.equal(out.needs[0].canDecide, true);
  assert.match(out.needs[0].meta, /writes files/);
});

test("a manager sees the sign-off but cannot decide it", () => {
  const out = home({ agents: [agent()], pending: [held()] }, { role: "manager" });
  assert.equal(out.needs[0].canDecide, false);
});

test("waiting proposals and things to review follow the sign-offs", () => {
  const proposals = [{ id: "p1", author: "sentinel", updatedAt: NOW - 3_600_000 }];
  const out = home({
    agents: [agent(), agent({ id: "a2", name: "unknown-unit", kind: "review" })],
    pending: [held()], proposals,
  }, { role: "owner" });
  assert.deepEqual(out.needs.map((n) => n.kind), ["signoff", "proposals", "review"]);
  assert.equal(out.needs[2].href, "#staff");
  assert.match(out.needs[2].text, /1 thing found/);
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

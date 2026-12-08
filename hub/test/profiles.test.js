// Discovery on the hub side: assignments, the staff-or-equipment decision,
// staff profiles, and the rule that only staff take instructions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Profiles } from "../src/profiles.js";
import { Auth } from "../src/auth.js";
import { createApp } from "../src/app.js";

const TOKEN = "laptop-dev-token-0000000000000000";
const PASSWORD = "correct horse battery";
const JSON_TYPE = { "content-type": "application/json" };
const LAN = { remoteAddress: "192.168.1.50" };

const CLAUDE = {
  name: "Claude Code", source: "claude-code", status: "running", version: "2.1.325", currentTask: "Working on 1 assignment.",
  assignments: [
    { id: "ses-1", title: "switchboard build plans", status: "busy", startedAt: 1000, updatedAt: 2000, where: "/home/u/switchboard" },
    { id: "ses-2", title: "read artifact", status: "idle", startedAt: 900, updatedAt: 950, where: "/home/u" },
  ],
};
const OLLAMA = { name: "ollama", source: "systemd", status: "running", detail: "Ollama Service · service for the whole machine" };
const FILEKEEPER = { name: "filekeeper-bot", status: "running" };

async function hub() {
  const db = openDb(":memory:");
  const auth = new Auth(db);
  auth.importFloor("laptop", TOKEN);
  await auth.addUser({ username: "ethan", displayName: "Ethan", role: "owner", password: PASSWORD });
  await auth.addUser({ username: "sam", displayName: "Sam", role: "manager", password: PASSWORD });
  const app = createApp({ registry: new Registry(db), auth, version: "test" });
  const call = (path, init) => app.fetch(new Request(`http://hub.lan:7420${path}`, init), LAN);
  const signIn = async (username) => {
    const res = await call("/api/login", { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ username, password: PASSWORD }) });
    return { cookie: res.headers.get("set-cookie").split(";")[0], ...JSON_TYPE };
  };
  const report = (agents) => call("/api/report", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, ...JSON_TYPE }, body: JSON.stringify({ agents }) });
  const post = (path, body, headers) => call(path, { method: "POST", headers, body: JSON.stringify(body) });
  const agents = async (headers) => Object.fromEntries((await (await call("/api/agents", { headers })).json()).agents.map((a) => [a.id, a]));
  return { call, report, post, agents, owner: await signIn("ethan"), manager: await signIn("sam") };
}

test("what a floor finds is staff or awaits review, by where it came from", async () => {
  const h = await hub();
  assert.equal((await h.report([FILEKEEPER, CLAUDE, OLLAMA])).status, 200);
  const a = await h.agents(h.owner);
  assert.deepEqual(Object.values(a).map((x) => [x.id, x.source, x.kind]).sort(), [
    ["laptop/claude-code", "claude-code", "staff"],
    ["laptop/filekeeper-bot", "config", "staff"],
    ["laptop/ollama", "systemd", "review"],
  ]);
  const claude = a["laptop/claude-code"];
  assert.deepEqual([claude.displayName, claude.title, claude.department, claude.decided], ["Claude Code", null, null, false]);
  assert.deepEqual(claude.assignments, CLAUDE.assignments);
  assert.equal(a["laptop/ollama"].detail, "Ollama Service · service for the whole machine");
});

test("assignments are cleaned and capped", async () => {
  const h = await hub();
  const many = Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, title: `job ${i}`, status: i ? "idle" : "busy" }));
  const odd = [null, "x", { id: "", title: "no id" }, { id: "ok", title: "" }, { id: "keep", title: "t".repeat(300), status: "napping", startedAt: "soon", where: 7 }];
  await h.report([{ ...CLAUDE, assignments: [...odd, ...many] }]);
  const got = (await h.agents(h.owner))["laptop/claude-code"].assignments;
  // Only the first 20 reported are looked at: 1 usable odd one and 15 ordinary.
  assert.equal(got.length, 16);
  assert.deepEqual(got[0], { id: "keep", title: "t".repeat(120), status: "idle", startedAt: null, updatedAt: null, where: null });
  await h.report([{ ...CLAUDE, assignments: "nonsense", source: "made-up" }]);
  const again = (await h.agents(h.owner))["laptop/claude-code"];
  assert.deepEqual([again.assignments, again.source], [[], "config"]);
});

test("a timer's next and last run are kept, and nonsense times dropped", async () => {
  const h = await hub();
  const now = Date.now();
  await h.report([{ name: "mell0z-core", source: "systemd", status: "stopped", schedule: { next: now + 3600_000, last: now - 60_000, timer: "mell0z-core.timer" } }, { ...OLLAMA, schedule: { next: 1, last: "soon" } }]);
  const a = await h.agents(h.owner);
  assert.deepEqual(a["laptop/mell0z-core"].schedule, { next: now + 3600_000, last: now - 60_000, timer: "mell0z-core.timer" });
  assert.deepEqual(a["laptop/ollama"].schedule, { next: null, last: null, timer: null });
  await h.report([{ name: "plain", status: "running" }]);
  assert.equal((await h.agents(h.owner))["laptop/plain"].schedule, null);
});

test("only the owner decides what is staff and what is equipment", async () => {
  const h = await hub();
  await h.report([CLAUDE, OLLAMA]);
  const decision = { id: "laptop/ollama", kind: "equipment", displayName: "Ollama", note: "Runs language models on this machine" };

  const refused = await h.post("/api/profile", decision, h.manager);
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { error: "owner_only" });
  assert.equal((await h.post("/api/profile", decision, JSON_TYPE)).status, 403);
  assert.equal((await h.agents(h.manager))["laptop/ollama"].kind, "review");

  assert.equal((await h.post("/api/profile", decision, h.owner)).status, 200);
  const ollama = (await h.agents(h.manager))["laptop/ollama"];
  assert.deepEqual([ollama.kind, ollama.displayName, ollama.note, ollama.title, ollama.decided], ["equipment", "Ollama", "Runs language models on this machine", null, true]);

  for (const [body, error] of [
    [{ id: "laptop/ollama", kind: "robot" }, "bad_kind"],
    [{ id: "not an id", kind: "staff" }, "bad_agent"],
    [{ kind: "staff" }, "bad_agent"],
  ]) {
    const res = await h.post("/api/profile", body, h.owner);
    assert.deepEqual([res.status, (await res.json()).error], [400, error]);
  }
});

test("a staff profile gives a name, title and department, and can be withdrawn", async () => {
  const h = await hub();
  await h.report([CLAUDE, OLLAMA]);
  await h.post("/api/profile", { id: "laptop/claude-code", kind: "staff", displayName: " Claude ", title: "Executive Assistant", department: "Front Office", note: "ignored for staff" }, h.owner);
  let claude = (await h.agents(h.owner))["laptop/claude-code"];
  assert.deepEqual([claude.displayName, claude.title, claude.department, claude.note, claude.name], ["Claude", "Executive Assistant", "Front Office", null, "Claude Code"]);

  // The decision outlives the agent being reported, and is there when it returns.
  await h.report([]);
  assert.deepEqual(await h.agents(h.owner), {});
  await h.report([CLAUDE]);
  assert.equal((await h.agents(h.owner))["laptop/claude-code"].title, "Executive Assistant");

  await h.post("/api/profile", { id: "laptop/ollama", kind: "ignored" }, h.owner);
  await h.report([CLAUDE, OLLAMA]);
  assert.equal((await h.agents(h.owner))["laptop/ollama"].kind, "ignored");
  await h.post("/api/profile", { id: "laptop/ollama", kind: "review" }, h.owner);
  await h.post("/api/profile", { id: "laptop/claude-code", kind: "review" }, h.owner);
  const back = await h.agents(h.owner);
  assert.deepEqual([back["laptop/ollama"].kind, back["laptop/claude-code"].kind, back["laptop/claude-code"].displayName], ["review", "staff", "Claude Code"]);
});

test("an agent's face is its own until the owner picks one, and a made-up emblem is refused", async () => {
  const h = await hub();
  await h.report([CLAUDE, OLLAMA]);
  // Nobody has chosen: the agent still has a face, generated from its id.
  assert.equal((await h.agents(h.owner))["laptop/claude-code"].face, null);

  await h.post("/api/profile", { id: "laptop/claude-code", kind: "staff", face: "shield" }, h.owner);
  assert.equal((await h.agents(h.owner))["laptop/claude-code"].face, "shield");

  // An emblem the hub does not have would draw nothing, so it never lands.
  const bad = await h.post("/api/profile", { id: "laptop/claude-code", kind: "staff", face: "dragon" }, h.owner);
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, "bad_face");
  assert.equal((await h.agents(h.owner))["laptop/claude-code"].face, "shield");

  // Equipment keeps a face too: it shows in the Directory beside the staff.
  await h.post("/api/profile", { id: "laptop/ollama", kind: "equipment", face: "stack" }, h.owner);
  assert.equal((await h.agents(h.owner))["laptop/ollama"].face, "stack");

  // Back to automatic.
  await h.post("/api/profile", { id: "laptop/claude-code", kind: "staff", face: null }, h.owner);
  assert.equal((await h.agents(h.owner))["laptop/claude-code"].face, null);
});

test("only staff take instructions; equipment and things awaiting review do not", async () => {
  const h = await hub();
  await h.report([FILEKEEPER, CLAUDE, OLLAMA, { name: "melltron-status", source: "systemd", status: "running" }]);
  await h.post("/api/profile", { id: "laptop/melltron-status", kind: "equipment" }, h.owner);

  for (const agentId of ["laptop/ollama", "laptop/melltron-status"]) {
    const res = await h.post("/api/commands", { action: "direct", agentId, message: "hello" }, h.owner);
    assert.deepEqual([res.status, (await res.json()).error], [409, "not_staff"], agentId);
  }
  assert.equal((await h.post("/api/commands", { action: "direct", agentId: "laptop/claude-code", message: "hello" }, h.manager)).status, 200);

  const memo = await (await h.post("/api/commands", { action: "broadcast", message: "stand up" }, h.owner)).json();
  assert.deepEqual(memo.commands.map((c) => c.agentId).sort(), ["laptop/claude-code", "laptop/filekeeper-bot"]);

  // Once the owner says a discovered service is staff, it takes instructions.
  await h.post("/api/profile", { id: "laptop/ollama", kind: "staff", title: "Model Runner" }, h.owner);
  assert.equal((await h.post("/api/commands", { action: "stop", agentId: "laptop/ollama" }, h.owner)).status, 200);
});

test("the check-in staff count follows the same rule as kindOf", () => {
  const db = openDb(":memory:");
  const registry = new Registry(db);
  const profiles = new Profiles(db);
  registry.report({
    machine: "laptop",
    now: 1,
    agents: [FILEKEEPER, CLAUDE, OLLAMA, { name: "melltron-status", source: "systemd", status: "running" }],
  });
  const staff = () => registry.agents().agents.filter((a) => profiles.kindOf(a) === "staff").length;
  assert.equal(profiles.staffCount(), staff());
  profiles.set("laptop/ollama", { kind: "staff", title: "Model Runner" }, "ethan");
  profiles.set("laptop/melltron-status", { kind: "equipment" }, "ethan");
  assert.equal(profiles.staffCount(), staff());
  db.close();
});

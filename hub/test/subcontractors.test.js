// Subcontractors: a Claude routine appears under Subcontractors and takes an
// instruction. claude.ai's fire endpoint is stood in for by a local server that
// follows its documented contract (bearer token per routine, { text } body,
// session URL in the answer, 401 / 404 / 429 errors).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Auth } from "../src/auth.js";
import { createApp } from "../src/app.js";
import { Connectors, SUBCONTRACTORS } from "../src/connectors.js";
import { buildView } from "../public/staff.js";

const PASSWORD = "correct horse battery";
const JSON_TYPE = { "content-type": "application/json" };
const ROUTINE = "trig_01PahpU798jCBHDhbVtKf3LN";
const TOKEN = "sk-ant-oat01-routine-token-for-tests-0000";

// The stand-in for POST https://api.anthropic.com/v1/claude_code/routines/{id}/fire.
async function fakeClaude({ status = 200, retryAfter } = {}) {
  const fires = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const m = /^\/v1\/claude_code\/routines\/(trig_\w+)\/fire$/.exec(req.url);
      fires.push({ path: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
      const fail = (code, extra = {}) => { res.writeHead(code, { "content-type": "application/json", ...extra }); res.end('{"type":"error"}'); };
      if (status !== 200) return fail(status, retryAfter ? { "retry-after": retryAfter } : {});
      if (!m || m[1] !== ROUTINE) return fail(404);
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return fail(401);
      if (!req.headers["anthropic-version"]) return fail(400);
      const id = `session_${String(fires.length).padStart(4, "0")}`;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "routine_fire", claude_code_session_id: id, claude_code_session_url: `https://claude.ai/code/${id}` }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}/v1/claude_code/routines`;
  return { base, fires, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}

async function hub(claude) {
  const db = openDb(":memory:");
  const registry = new Registry(db);
  const auth = new Auth(db);
  await auth.addUser({ username: "ethan", displayName: "Ethan", role: "owner", password: PASSWORD });
  await auth.addUser({ username: "sam", displayName: "Sam", role: "manager", password: PASSWORD });
  const connectors = new Connectors(db, { registry, fireBase: claude.base });
  const app = createApp({ registry, auth, version: "test" });
  const call = (path, init) => app.fetch(new Request(`http://hub.lan:7420${path}`, init), { remoteAddress: "192.168.1.50" });
  const signIn = async (username) => {
    const res = await call("/api/login", { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ username, password: PASSWORD }) });
    return { cookie: res.headers.get("set-cookie").split(";")[0], ...JSON_TYPE };
  };
  const owner = await signIn("ethan");
  const post = (path, body, headers = owner) => call(path, { method: "POST", headers, body: JSON.stringify(body) });
  const agents = async () => (await (await call("/api/agents", { headers: owner })).json()).agents;
  const orders = async () => (await (await call("/api/commands", { headers: owner })).json()).commands;
  return { db, auth, registry, connectors, call, post, agents, orders, owner, manager: await signIn("sam") };
}

test("adding a routine checks its id, token and name, and never shows the token", async () => {
  const claude = await fakeClaude();
  const h = await hub(claude);
  try {
    assert.throws(() => h.connectors.addRoutine({ name: "Morning Brief", routineId: "routine_1", token: TOKEN }), /trig_/);
    assert.throws(() => h.connectors.addRoutine({ name: "Morning Brief", routineId: ROUTINE, token: "short" }), /token/);
    assert.throws(() => h.connectors.addRoutine({ name: "<script>", routineId: ROUTINE, token: TOKEN }), /name/);
    const added = h.connectors.addRoutine({ name: "Morning Brief", routineId: ROUTINE, token: TOKEN, schedule: "every morning at 7:00" });
    assert.deepEqual(added, { id: "subcontractors/morning-brief", name: "Morning Brief" });
    assert.throws(() => h.connectors.addRoutine({ name: "morning brief", routineId: ROUTINE, token: TOKEN }), /already/);
    assert.ok(!JSON.stringify(h.connectors.list()).includes(TOKEN));
    // No real floor may take the subcontractors name.
    assert.throws(() => h.auth.addFloor("subcontractors"), /floor id/);
    assert.throws(() => h.auth.addFloor("Subcontractors"), /floor id/);
  } finally {
    await claude.close();
  }
});

test("a routine appears under Subcontractors, On a schedule, offering instructions only", async () => {
  const claude = await fakeClaude();
  const h = await hub(claude);
  try {
    h.connectors.addRoutine({ name: "Morning Brief", routineId: ROUTINE, token: TOKEN, schedule: "every morning at 7:00" });
    await h.connectors.tick();
    const [brief] = await h.agents();
    assert.deepEqual([brief.id, brief.machine, brief.source, brief.kind, brief.presence, brief.can],
      ["subcontractors/morning-brief", SUBCONTRACTORS, "routine", "staff", "online", ["direct"]]);
    assert.equal(brief.detail, "Claude routine · every morning at 7:00");
    assert.ok(!JSON.stringify(brief).includes(TOKEN));

    const view = buildView({ agents: await h.agents(), floors: [], commands: [], now: Date.now() });
    const group = view.floors.find((f) => f.offsite);
    assert.deepEqual([group.id, group.status, group.stats], ["Subcontractors", "Off-site", "1 on contract · work off-site, no floor"]);
    const m = group.staff[0];
    assert.deepEqual([m.name, m.state, m.canDirect, m.canStop, m.canRestart], ["Morning Brief", "On a schedule", true, false, false]);
    assert.equal(view.summary, "1 on staff · 1 subcontractor");
    assert.deepEqual(view.chips.at(-1), { id: "sub", label: "Subcontractors 1", pressed: false });
    assert.deepEqual(buildView({ agents: await h.agents(), now: Date.now(), filter: "sub" }).floors.filter((f) => f.visible).map((f) => f.id), ["Subcontractors"]);

    // Removing it takes it off the page at the next check-in.
    h.connectors.remove("Morning Brief");
    await h.connectors.tick();
    assert.deepEqual(await h.agents(), []);
  } finally {
    await claude.close();
  }
});

test("an instruction starts one run with the text, and the work order links to it", async () => {
  const claude = await fakeClaude();
  const h = await hub(claude);
  try {
    h.connectors.addRoutine({ name: "Morning Brief", routineId: ROUTINE, token: TOKEN });
    await h.connectors.tick();
    const sent = await h.post("/api/commands", { action: "direct", agentId: "subcontractors/morning-brief", message: "Add the school pickup times to today's brief." });
    assert.equal(sent.status, 200);
    assert.equal(claude.fires.length, 0, "nothing is fired until the subcontractors floor checks in");

    await h.connectors.tick();
    assert.equal(claude.fires.length, 1);
    const fire = claude.fires[0];
    assert.equal(fire.path, `/v1/claude_code/routines/${ROUTINE}/fire`);
    assert.equal(fire.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(fire.headers["anthropic-version"], "2026-10-21");
    assert.equal(fire.headers["anthropic-beta"], "experimental-cc-routine-2026-04-01");
    assert.deepEqual(fire.body, { text: "Add the school pickup times to today's brief." });

    const [order] = await h.orders();
    assert.deepEqual([order.state, order.ok, order.output, order.sentBy], ["done", true, "Run started: https://claude.ai/code/session_0001", "ethan"]);
    // The card links to the run and says when it started.
    const [brief] = await h.agents();
    assert.equal(brief.playgroundUrl, "https://claude.ai/code/session_0001");
    assert.match(brief.currentTask, /^Last run started from here \d+s ago\.$/);

    // Checking in again does not fire it twice.
    await h.connectors.tick();
    await h.connectors.tick();
    assert.equal(claude.fires.length, 1);
  } finally {
    await claude.close();
  }
});

test("start over and pull off are refused, and so is anything to equipment", async () => {
  const claude = await fakeClaude();
  const h = await hub(claude);
  try {
    h.connectors.addRoutine({ name: "Morning Brief", routineId: ROUTINE, token: TOKEN });
    await h.connectors.tick();
    for (const action of ["stop", "restart"]) {
      const res = await h.post("/api/commands", { action, agentId: "subcontractors/morning-brief" });
      assert.deepEqual([res.status, (await res.json()).error], [409, "cannot_do_that"], action);
    }
    await h.post("/api/profile", { id: "subcontractors/morning-brief", kind: "equipment" });
    const res = await h.post("/api/commands", { action: "direct", agentId: "subcontractors/morning-brief", message: "hi" });
    assert.deepEqual([res.status, (await res.json()).error], [409, "not_staff"]);
    assert.equal(claude.fires.length, 0);
  } finally {
    await claude.close();
  }
});

test("a manager's risky instruction waits for sign-off before any run starts", async () => {
  const claude = await fakeClaude();
  const h = await hub(claude);
  try {
    h.connectors.addRoutine({ name: "Morning Brief", routineId: ROUTINE, token: TOKEN });
    await h.connectors.tick();
    const made = await (await h.post("/api/commands", { action: "direct", agentId: "subcontractors/morning-brief", message: "Email the brief to the whole family list." }, h.manager)).json();
    assert.equal(made.held, true);
    await h.connectors.tick();
    assert.equal(claude.fires.length, 0);
    await h.post("/api/signoff", { id: made.commands[0].id, approve: true });
    await h.connectors.tick();
    assert.equal(claude.fires.length, 1);
    assert.equal(claude.fires[0].body.text, "Email the brief to the whole family list.");
  } finally {
    await claude.close();
  }
});

test("a refused token, an unknown routine, a rate limit or no network fail the order in plain words", async () => {
  const cases = [
    [{ status: 401 }, /API token was refused/],
    [{ status: 404 }, /does not know that routine id/],
    [{ status: 429, retryAfter: "120" }, /try again in 120 seconds/],
  ];
  for (const [opts, expected] of cases) {
    const claude = await fakeClaude(opts);
    const h = await hub(claude);
    try {
      h.connectors.addRoutine({ name: "Morning Brief", routineId: ROUTINE, token: TOKEN });
      await h.connectors.tick();
      await h.post("/api/commands", { action: "direct", agentId: "subcontractors/morning-brief", message: "hello" });
      await h.connectors.tick();
      const [order] = await h.orders();
      assert.equal(order.state, "failed");
      assert.match(order.output, expected);
      // The card says so too, until the next instruction gets through.
      assert.match((await h.agents())[0].currentTask, expected);
      assert.equal(claude.fires.length, 1, "a failure is not retried behind the owner's back");
    } finally {
      await claude.close();
    }
  }

  const claude = await fakeClaude();
  const h = await hub(claude);
  await claude.close();
  h.connectors.addRoutine({ name: "Morning Brief", routineId: ROUTINE, token: TOKEN });
  await h.connectors.tick();
  await h.post("/api/commands", { action: "direct", agentId: "subcontractors/morning-brief", message: "hello" });
  await h.connectors.tick();
  assert.match((await h.orders())[0].output, /could not reach claude\.ai/);
});

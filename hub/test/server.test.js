// The hub over a real socket and a real database file: persistence across a
// restart, the body limit, and the floor service checking in unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Auth } from "../src/auth.js";
import { createApp } from "../src/app.js";
import { serve } from "../../shared/server.js";
import { loadConfig, loadState, tick } from "../../floor/floor.mjs";

async function start(file, opts = {}) {
  const db = openDb(file);
  const auth = new Auth(db, opts);
  const app = createApp({ registry: new Registry(db), auth, version: "test" });
  const server = await serve(app, { host: "127.0.0.1", port: 0 });
  const base = `http://127.0.0.1:${server.address().port}`;
  const stop = () => new Promise((r) => {
    server.close(() => { db.close(); r(); });
    server.closeAllConnections();
  });
  return { auth, base, stop };
}

test("state survives a hub restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wardroom-hub-"));
  const file = join(dir, "hub.db");
  try {
    let hub = await start(file);
    const token = hub.auth.addFloor("mellonbot");
    const admin = hub.auth.resetAdminToken();
    const post = (path, body, bearer) => fetch(hub.base + path, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal((await post("/api/report", { agents: [{ name: "filekeeper-bot", status: "running" }] }, token)).status, 200);
    const queued = await (await post("/api/commands", { action: "direct", agentId: "mellonbot/filekeeper-bot", message: "hello" }, admin)).json();
    assert.equal(queued.commands[0].state, "queued");
    await hub.stop();

    hub = await start(file);
    const agents = await (await fetch(hub.base + "/api/agents", { headers: { authorization: `Bearer ${admin}` } })).json();
    assert.equal(agents.agents[0].id, "mellonbot/filekeeper-bot");
    const pulled = await (await fetch(hub.base + "/api/report", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: "{}",
    })).json();
    assert.equal(pulled.commands[0].id, queued.commands[0].id);
    assert.equal(pulled.commands[0].message, "hello");
    await hub.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the socket refuses a body over the limit and still answers", async () => {
  const hub = await start(":memory:");
  try {
    const token = hub.auth.addFloor("mellonbot");
    const res = await fetch(hub.base + "/api/report", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ agents: [{ name: "a", logs: ["x".repeat(200_000)] }] }),
    });
    assert.equal(res.status, 413);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal((await fetch(hub.base + "/_health")).status, 200);
    const head = await fetch(hub.base + "/_health", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  } finally {
    await hub.stop();
  }
});

test("devNoAuth admits loopback sockets only when it is on", async () => {
  const closed = await start(":memory:");
  const open = await start(":memory:", { devNoAuth: true });
  try {
    assert.equal((await fetch(closed.base + "/api/agents")).status, 403);
    assert.equal((await fetch(open.base + "/api/agents")).status, 200);
  } finally {
    await closed.stop();
    await open.stop();
  }
});

test("the floor service checks in, runs a command, and reports the result", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wardroom-floor-"));
  const hub = await start(":memory:");
  try {
    const token = hub.auth.addFloor("mellonbot");
    const admin = hub.auth.resetAdminToken();
    const viewer = { authorization: `Bearer ${admin}`, "content-type": "application/json" };
    const cfg = loadConfig(JSON.stringify({
      machine: "mellonbot",
      endpoint: `${hub.base}/api/report`,
      stateFile: join(dir, "state.json"),
      agents: [{ name: "echo-bot", status: "running", version: "1.0.0", hooks: { direct: ["cat"] } }],
    }));
    const state = await loadState(cfg.stateFile);

    await tick(cfg, token, state);
    const listed = await (await fetch(hub.base + "/api/agents", { headers: viewer })).json();
    assert.equal(listed.agents.length, 1);
    assert.equal(listed.agents[0].id, "mellonbot/echo-bot");
    assert.equal(listed.agents[0].presence, "online");
    assert.equal(listed.agents[0].version, "1.0.0");

    const queued = await fetch(hub.base + "/api/commands", {
      method: "POST",
      headers: viewer,
      body: JSON.stringify({ action: "direct", agentId: "mellonbot/echo-bot", message: "stand up" }),
    });
    assert.equal(queued.status, 200);

    await tick(cfg, token, state);
    const history = await (await fetch(hub.base + "/api/commands", { headers: viewer })).json();
    assert.equal(history.commands[0].state, "done");
    assert.equal(history.commands[0].ok, true);
    assert.equal(history.commands[0].output, "stand up");
  } finally {
    await hub.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

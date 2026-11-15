// Carried over from the lab's test/api.test.js. The cases are the same; the
// harness differs because the hub has floor tokens in SQLite and an admin
// token where the lab had REPORT_TOKENS and Cloudflare Access.
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Auth } from "../src/auth.js";
import { SECURITY_HEADERS, createApp } from "../src/app.js";

const TOKEN = "mellonbot-dev-token-000000000000";
const OFFICE = "office-dev-token-00000000000000";
const LOCAL = { remoteAddress: "127.0.0.1" };
const LAN = { remoteAddress: "192.168.1.50" };
const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public");

// devNoAuth mirrors the lab's dev(): loopback viewers need no token.
function hub({ devNoAuth = false } = {}) {
  const db = openDb(":memory:");
  const auth = new Auth(db, { devNoAuth });
  auth.importFloor("mellonbot", TOKEN);
  auth.importFloor("office", OFFICE);
  const app = createApp({ registry: new Registry(db), auth, version: "v-123", publicDir });
  return { app, auth };
}

const call = (app, path, init, info = LAN) => app.fetch(new Request(`http://hub.lan:7420${path}`, init), info);

function report(app, body, token = TOKEN) {
  return call(app, "/api/report", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("security headers on api, health, and assets", async () => {
  const { app } = hub({ devNoAuth: true });
  for (const path of ["/", "/api/ping", "/api/agents", "/_health"]) {
    const res = await call(app, path, undefined, LOCAL);
    assert.equal(res.status, 200, path);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(res.headers.get(k), v, `${path} ${k}`);
  }
  assert.equal((await call(app, "/")).headers.get("cache-control"), "no-cache");
  assert.match((await call(app, "/")).headers.get("content-type"), /text\/html/);
  assert.equal((await call(app, "/api/ping")).headers.get("cache-control"), "no-store");
  assert.equal((await (await call(app, "/_health")).json()).version, "v-123");
});

test("static files cannot escape the public folder", async () => {
  const { app } = hub();
  for (const path of ["/../package.json", "/%2e%2e/package.json", "/..%2fpackage.json", "/%00", "/missing.html"]) {
    assert.equal((await call(app, path)).status, 404, path);
  }
  assert.equal((await call(app, "/app.css")).status, 200);
  assert.equal((await call(app, "/", { method: "POST" })).status, 404);
});

test("report requires the machine bearer token", async () => {
  const { app } = hub();
  assert.equal((await call(app, "/api/report", { method: "POST", body: "{}" })).status, 401);
  assert.equal((await report(app, { agents: [] }, "nope-nope-nope-nope-nope-nope")).status, 401);
  const ok = await report(app, { agents: [{ name: "filekeeper-bot", status: "running" }] });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.machine, "mellonbot");
  assert.deepEqual(body.commands, []);
});

test("viewers need the admin token even when a floor token is presented", async () => {
  const { app, auth } = hub({ devNoAuth: true });
  assert.equal((await call(app, "/api/agents")).status, 403);
  assert.equal((await call(app, "/api/commands")).status, 403);
  const spoof = await call(app, "/api/agents", { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(spoof.status, 403);
  assert.equal((await call(app, "/api/agents", undefined, LOCAL)).status, 200);

  const admin = auth.resetAdminToken();
  assert.equal((await call(app, "/api/agents", { headers: { authorization: `Bearer ${admin}` } })).status, 200);
  assert.equal((await call(app, "/api/agents", { headers: { authorization: `Bearer ${admin}x` } })).status, 403);
  // An admin token is not a floor token.
  assert.equal((await report(app, {}, admin)).status, 401);
});

test("without devNoAuth, loopback viewers need the admin token too", async () => {
  const { app } = hub();
  assert.equal((await call(app, "/api/agents", undefined, LOCAL)).status, 403);
  const post = await call(app, "/api/commands", { method: "POST", body: JSON.stringify({ action: "stop", agentId: "x" }) }, LOCAL);
  assert.equal(post.status, 403);
});

test("heartbeat, control, ack, and result round trip", async () => {
  const { app } = hub({ devNoAuth: true });
  await report(app, {
    agents: [{
      name: "filekeeper-bot",
      status: "running",
      version: "0.6.0",
      playgroundUrl: "http://mellonbot.tailnet:3000/file-keeper/playground",
      logs: ["booted"],
    }],
  });
  const listed = await (await call(app, "/api/agents", undefined, LOCAL)).json();
  assert.equal(listed.agents[0].presence, "online");
  assert.equal(listed.agents[0].machine, "mellonbot");
  const queued = await call(app, "/api/commands", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "restart", agentId: listed.agents[0].id }),
  }, LOCAL);
  assert.equal(queued.status, 200);
  const pulled = await (await report(app, {})).json();
  assert.equal(pulled.commands.length, 1);
  assert.equal(pulled.commands[0].action, "restart");
  assert.equal(pulled.commands[0].agent, "filekeeper-bot");
  const held = await (await report(app, { acks: [pulled.commands[0].id] })).json();
  assert.equal(held.commands.length, 0);
  await report(app, { results: [{ id: pulled.commands[0].id, ok: true, output: "restarted" }] });
  const history = await (await call(app, "/api/commands", undefined, LOCAL)).json();
  assert.equal(history.commands[0].state, "done");
  assert.equal(history.commands[0].output, "restarted");
});

test("an office token cannot pull a mellonbot command", async () => {
  const { app } = hub({ devNoAuth: true });
  await report(app, { agents: [{ name: "filekeeper-bot", status: "running" }] });
  const agents = await (await call(app, "/api/agents", undefined, LOCAL)).json();
  await call(app, "/api/commands", {
    method: "POST",
    body: JSON.stringify({ action: "stop", agentId: agents.agents[0].id }),
    headers: { "content-type": "application/json" },
  }, LOCAL);
  const office = await (await report(app, { agents: [{ name: "notes", status: "running" }] }, OFFICE)).json();
  assert.equal(office.machine, "office");
  assert.equal(office.commands.length, 0);
  const pi = await (await report(app, {})).json();
  assert.equal(pi.commands[0].action, "stop");
});

test("oversized and broken reports are rejected", async () => {
  const { app } = hub();
  const big = await report(app, { agents: [{ name: "filekeeper-bot", logs: ["x".repeat(70_000)] }] });
  assert.equal(big.status, 413);
  const bad = await call(app, "/api/report", {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}` },
    body: "{",
  });
  assert.equal(bad.status, 400);
  assert.equal((await call(app, "/api/nope")).status, 404);
});

test("a revoked floor is refused, and re-adding it issues a new token", async () => {
  const { app, auth } = hub();
  assert.equal((await report(app, {})).status, 200);
  assert.equal(auth.revokeFloor("mellonbot"), true);
  assert.equal(auth.revokeFloor("mellonbot"), false);
  assert.equal((await report(app, {})).status, 401);
  assert.equal((await report(app, {}, OFFICE)).status, 200);
  const fresh = auth.addFloor("mellonbot");
  assert.equal((await report(app, {})).status, 401);
  assert.equal((await (await report(app, {}, fresh)).json()).machine, "mellonbot");
  const row = auth.floors().find((f) => f.id === "mellonbot");
  assert.equal(row.revokedAt, null);
  assert.ok(row.lastReport > 0);
  assert.throws(() => auth.addFloor("bad id"), /floor id/);
  assert.throws(() => auth.importFloor("ok", "short"), /24/);
});

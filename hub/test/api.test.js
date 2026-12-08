// Carried over from the lab's test/api.test.js. The cases are the same; the
// harness differs because the hub has floor tokens in SQLite and local
// accounts where the lab had REPORT_TOKENS and Cloudflare Access.
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Auth, SESSION_MS } from "../src/auth.js";
import { Site } from "../src/site.js";
import { SECURITY_HEADERS, createApp } from "../src/app.js";

const TOKEN = "mellonbot-dev-token-000000000000";
const OFFICE = "office-dev-token-00000000000000";
const PASSWORD = "correct horse battery";
const LOCAL = { remoteAddress: "127.0.0.1" };
const LAN = { remoteAddress: "192.168.1.50" };
const JSON_TYPE = { "content-type": "application/json" };
const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public");

// devNoAuth mirrors the lab's dev(): loopback browsers need no sign-in.
async function hub({ devNoAuth = false } = {}) {
  const db = openDb(":memory:");
  const time = { now: Date.now() };
  const clock = () => time.now;
  const auth = new Auth(db, { devNoAuth, clock });
  auth.importFloor("mellonbot", TOKEN);
  auth.importFloor("office", OFFICE);
  await auth.addUser({ username: "ethan", displayName: "Ethan", role: "owner", password: PASSWORD });
  const site = new Site(db);
  const app = createApp({ registry: new Registry(db), auth, site, version: "v-123", publicDir, clock });
  return { app, auth, site, time };
}

const call = (app, path, init, info = LAN) => app.fetch(new Request(`http://hub.lan:7420${path}`, init), info);

function report(app, body, token = TOKEN) {
  return call(app, "/api/report", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, ...JSON_TYPE },
    body: JSON.stringify(body),
  });
}

const login = (app, username, password, info = LAN) =>
  call(app, "/api/login", { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ username, password }) }, info);

// Headers for a signed-in browser.
async function signIn(app, username = "ethan", password = PASSWORD) {
  const res = await login(app, username, password);
  assert.equal(res.status, 200);
  return { cookie: res.headers.get("set-cookie").split(";")[0] };
}

test("security headers on api, health, and assets", async () => {
  const { app } = await hub({ devNoAuth: true });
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
  const { app } = await hub();
  for (const path of ["/../package.json", "/%2e%2e/package.json", "/..%2fpackage.json", "/%00", "/missing.html"]) {
    assert.equal((await call(app, path)).status, 404, path);
  }
  assert.equal((await call(app, "/app.css")).status, 200);
  assert.equal((await call(app, "/", { method: "POST" })).status, 404);
});

test("report requires the machine bearer token", async () => {
  const { app } = await hub();
  assert.equal((await call(app, "/api/report", { method: "POST", body: "{}" })).status, 401);
  assert.equal((await report(app, { agents: [] }, "nope-nope-nope-nope-nope-nope")).status, 401);
  const ok = await report(app, { agents: [{ name: "filekeeper-bot", status: "running" }] });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.machine, "mellonbot");
  assert.deepEqual(body.commands, []);
});

test("people must sign in, even when a floor token is presented", async () => {
  const { app } = await hub({ devNoAuth: true });
  for (const path of ["/api/agents", "/api/commands", "/api/floors", "/api/me"]) {
    assert.equal((await call(app, path)).status, 403, path);
  }
  const spoof = await call(app, "/api/agents", { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(spoof.status, 403);
  assert.equal((await call(app, "/api/agents", { headers: { cookie: "wr_session=made-up-value" } })).status, 403);
  assert.equal((await call(app, "/api/agents", undefined, LOCAL)).status, 200);

  const headers = await signIn(app);
  assert.equal((await call(app, "/api/agents", { headers })).status, 200);
  assert.deepEqual(await (await call(app, "/api/me", { headers })).json(), { username: "ethan", displayName: "Ethan", role: "owner" });
  // A session is not a floor token.
  const asFloor = await call(app, "/api/report", { method: "POST", headers: { ...headers, ...JSON_TYPE }, body: "{}" });
  assert.equal(asFloor.status, 401);
});

test("without devNoAuth, loopback browsers must sign in too", async () => {
  const { app } = await hub();
  assert.equal((await call(app, "/api/agents", undefined, LOCAL)).status, 403);
  const post = await call(app, "/api/commands", { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ action: "stop", agentId: "x" }) }, LOCAL);
  assert.equal(post.status, 403);
});

test("sign-in sets a locked-down cookie and refuses bad credentials the same way", async () => {
  const { app } = await hub();
  const ok = await login(app, "Ethan", PASSWORD);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).user.role, "owner");
  const set = ok.headers.get("set-cookie");
  assert.match(set, /^wr_session=[\w-]{40,}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
  assert.doesNotMatch(set, /Secure/);

  const overTls = await app.fetch(new Request("https://hub.lan/api/login", {
    method: "POST", headers: JSON_TYPE, body: JSON.stringify({ username: "ethan", password: PASSWORD }),
  }), LAN);
  assert.match(overTls.headers.get("set-cookie"), /; Secure$/);

  for (const [u, p] of [["ethan", "wrong password!"], ["nobody", PASSWORD], ["", ""], [42, null]]) {
    const res = await login(app, u, p);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "bad_credentials" });
    assert.equal(res.headers.get("set-cookie"), null);
  }
  const form = await call(app, "/api/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `username=ethan&password=${PASSWORD}`,
  });
  assert.equal(form.status, 415);
});

test("repeated wrong passwords lock sign-in for a while, then it opens again", async () => {
  const { app, time } = await hub();
  for (let i = 0; i < 8; i++) assert.equal((await login(app, "ethan", "wrong password!")).status, 401);
  assert.equal((await login(app, "ethan", PASSWORD)).status, 429);
  // Another address is locked out for that username too; another username is not.
  assert.equal((await login(app, "ethan", PASSWORD, { remoteAddress: "192.168.1.77" })).status, 429);
  assert.equal((await login(app, "someone-else", "x", { remoteAddress: "192.168.1.77" })).status, 401);
  time.now += 10 * 60_000;
  assert.equal((await login(app, "ethan", PASSWORD)).status, 200);
});

test("sessions end on sign-out, expiry, a password change, and a disabled account", async () => {
  const { app, auth, time } = await hub();
  const me = async (headers) => (await call(app, "/api/me", { headers })).status;

  let headers = await signIn(app);
  const out = await call(app, "/api/logout", { method: "POST", headers: { ...headers, ...JSON_TYPE }, body: "{}" });
  assert.match(out.headers.get("set-cookie"), /^wr_session=; .*Max-Age=0/);
  assert.equal(await me(headers), 403);

  headers = await signIn(app);
  time.now += SESSION_MS - 1;
  assert.equal(await me(headers), 200);
  time.now += 1;
  assert.equal(await me(headers), 403);

  headers = await signIn(app);
  await auth.setPassword("ethan", "a brand new password");
  assert.equal(await me(headers), 403);
  assert.equal((await login(app, "ethan", PASSWORD)).status, 401);
  headers = await signIn(app, "ethan", "a brand new password");

  auth.setDisabled("ethan", true);
  assert.equal(await me(headers), 403);
  assert.equal((await login(app, "ethan", "a brand new password")).status, 401);
  auth.setDisabled("ethan", false);
  assert.equal((await login(app, "ethan", "a brand new password")).status, 200);
});

test("accounts: two roles, sane usernames, real passwords, no duplicates", async () => {
  const { app, auth } = await hub();
  const sam = await auth.addUser({ username: "Sam", role: "manager", password: "another long one" });
  assert.deepEqual(sam, { username: "sam", displayName: "sam", role: "manager" });
  const headers = await signIn(app, "sam", "another long one");
  assert.equal((await (await call(app, "/api/me", { headers })).json()).role, "manager");
  assert.equal((await call(app, "/api/agents", { headers })).status, 200);

  await assert.rejects(auth.addUser({ username: "sam", role: "manager", password: "another long one" }), /already/);
  await assert.rejects(auth.addUser({ username: "x y", role: "owner", password: "another long one" }), /username/);
  await assert.rejects(auth.addUser({ username: "pat", role: "admin", password: "another long one" }), /role/);
  await assert.rejects(auth.addUser({ username: "pat", role: "owner", password: "short" }), /at least 10/);
  await assert.rejects(auth.setPassword("nobody", "another long one"), /no account/);
  assert.deepEqual(auth.users().map((u) => u.username), ["ethan", "sam"]);
});

test("a signed-in POST that is not JSON is refused, so a cross-site form cannot act", async () => {
  const { app } = await hub();
  const headers = await signIn(app);
  await report(app, { agents: [{ name: "filekeeper-bot", status: "running" }] });
  const form = await call(app, "/api/commands", {
    method: "POST",
    headers: { ...headers, "content-type": "text/plain" },
    body: JSON.stringify({ action: "stop", agentId: "mellonbot/filekeeper-bot" }),
  });
  assert.equal(form.status, 415);
  assert.equal((await (await call(app, "/api/commands", { headers })).json()).commands.length, 0);
});

test("the site name is public; floors are listed for people, including empty ones", async () => {
  const { app, auth, site, time } = await hub();
  assert.deepEqual(await (await call(app, "/api/site")).json(), { name: null, hasLogo: false, setupNeeded: false });
  site.setName("  Mellon Household ");
  assert.deepEqual(await (await call(app, "/api/site")).json(), { name: "Mellon Household", hasLogo: false, setupNeeded: false });
  assert.throws(() => site.setName("   "), /empty/);

  const headers = await signIn(app);
  await report(app, { agents: [{ name: "filekeeper-bot", status: "running" }] });
  auth.addFloor("laptop");
  auth.revokeFloor("office");
  time.now += 60_000;
  const { floors } = await (await call(app, "/api/floors", { headers })).json();
  assert.deepEqual(floors.map((f) => [f.id, f.presence]), [["laptop", "offline"], ["mellonbot", "stale"]]);
  assert.equal(floors[0].lastReport, null);

  // A report stamped earlier than the last one does not move the check-in back.
  const seen = floors[1].lastReport;
  time.now -= 3600_000;
  await report(app, {});
  time.now += 3600_000;
  const again = await (await call(app, "/api/floors", { headers })).json();
  assert.equal(again.floors[1].lastReport, seen);
});

test("heartbeat, control, ack, and result round trip", async () => {
  const { app } = await hub();
  const headers = await signIn(app);
  await report(app, {
    agents: [{
      name: "filekeeper-bot",
      status: "running",
      version: "0.6.0",
      playgroundUrl: "http://mellonbot.tailnet:3000/file-keeper/playground",
      logs: ["booted"],
    }],
  });
  const listed = await (await call(app, "/api/agents", { headers })).json();
  assert.equal(listed.agents[0].presence, "online");
  assert.equal(listed.agents[0].machine, "mellonbot");
  const queued = await call(app, "/api/commands", {
    method: "POST",
    headers: { ...headers, ...JSON_TYPE },
    body: JSON.stringify({ action: "restart", agentId: listed.agents[0].id }),
  });
  assert.equal(queued.status, 200);
  const pulled = await (await report(app, {})).json();
  assert.equal(pulled.commands.length, 1);
  assert.equal(pulled.commands[0].action, "restart");
  assert.equal(pulled.commands[0].agent, "filekeeper-bot");
  const held = await (await report(app, { acks: [pulled.commands[0].id] })).json();
  assert.equal(held.commands.length, 0);
  await report(app, { results: [{ id: pulled.commands[0].id, ok: true, output: "restarted" }] });
  const history = await (await call(app, "/api/commands", { headers })).json();
  assert.equal(history.commands[0].state, "done");
  assert.equal(history.commands[0].output, "restarted");
});

test("a floor can post an answer on its own, and hears which runs ended", async () => {
  const { app } = await hub();
  const headers = await signIn(app);
  await report(app, { agents: [{ name: "claude", status: "running", answers: true, logs: ["booted"] }] });
  await call(app, "/api/commands", {
    method: "POST",
    headers: { ...headers, ...JSON_TYPE },
    body: JSON.stringify({ action: "direct", agentId: "mellonbot/claude", message: "Run the timers" }),
  });
  const [cmd] = (await (await report(app, {})).json()).commands;
  assert.equal(cmd.conversation, null);
  await report(app, { acks: [cmd.id] });
  await report(app, { results: [{ id: cmd.id, ok: true, output: "started claude" }] });
  const res = await report(app, { answers: [{ id: cmd.id, text: "The timers ran." }] });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).ended, [{ commandId: cmd.id, note: "answered" }]);
  const listed = await (await call(app, "/api/agents", { headers })).json();
  assert.deepEqual(listed.agents.map((a) => [a.name, a.logs]), [["claude", ["booted"]]]);
});

test("an office token cannot pull a mellonbot command", async () => {
  const { app } = await hub();
  const headers = await signIn(app);
  await report(app, { agents: [{ name: "filekeeper-bot", status: "running" }] });
  const agents = await (await call(app, "/api/agents", { headers })).json();
  await call(app, "/api/commands", {
    method: "POST",
    body: JSON.stringify({ action: "stop", agentId: agents.agents[0].id }),
    headers: { ...headers, ...JSON_TYPE },
  });
  const office = await (await report(app, { agents: [{ name: "notes", status: "running" }] }, OFFICE)).json();
  assert.equal(office.machine, "office");
  assert.equal(office.commands.length, 0);
  const pi = await (await report(app, {})).json();
  assert.equal(pi.commands[0].action, "stop");
});

test("oversized and broken reports are rejected", async () => {
  const { app } = await hub();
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
  const { app, auth } = await hub();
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

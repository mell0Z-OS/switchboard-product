// The hub over a real socket and a real database file: persistence across a
// restart, the body limit, and the floor service checking in unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Auth } from "../src/auth.js";
import { createApp } from "../src/app.js";
import { serve } from "../../shared/server.js";
import { loadConfig, loadState, tick } from "../../floor/floor.mjs";

const PASSWORD = "correct horse battery";

async function start(file, opts = {}) {
  const db = openDb(file);
  const auth = new Auth(db, opts);
  const app = createApp({ registry: new Registry(db), auth, version: "test" });
  // Sign in over the socket; returns the headers a browser would then send.
  const signIn = async (username, password) => {
    const res = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(res.status, 200);
    return { cookie: res.headers.get("set-cookie").split(";")[0], "content-type": "application/json" };
  };
  const server = await serve(app, { host: "127.0.0.1", port: 0 });
  const base = `http://127.0.0.1:${server.address().port}`;
  const stop = () => new Promise((r) => {
    server.close(() => { db.close(); r(); });
    server.closeAllConnections();
  });
  return { auth, base, stop, signIn };
}

test("state survives a hub restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "switchboard-hub-"));
  const file = join(dir, "hub.db");
  try {
    let hub = await start(file);
    const token = hub.auth.addFloor("mellonbot");
    await hub.auth.addUser({ username: "ethan", role: "owner", password: PASSWORD });
    const viewer = await hub.signIn("ethan", PASSWORD);
    const post = (path, body, headers) => fetch(hub.base + path, { method: "POST", headers, body: JSON.stringify(body) });
    const floor = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    assert.equal((await post("/api/report", { agents: [{ name: "filekeeper-bot", status: "running" }] }, floor)).status, 200);
    const queued = await (await post("/api/commands", { action: "direct", agentId: "mellonbot/filekeeper-bot", message: "hello" }, viewer)).json();
    assert.equal(queued.commands[0].state, "queued");
    await hub.stop();

    hub = await start(file);
    // The account and the session both survive the restart.
    const agents = await (await fetch(hub.base + "/api/agents", { headers: viewer })).json();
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

test("HTTPS uses the supplied certificate and marks the owner session secure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "switchboard-tls-"));
  let server;
  const db = openDb(":memory:");
  try {
    const keyFile = join(dir, "key.pem");
    const certFile = join(dir, "cert.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile,
      "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
    const [key, cert] = await Promise.all([readFile(keyFile), readFile(certFile)]);
    const auth = new Auth(db);
    await auth.addUser({ username: "ethan", role: "owner", password: PASSWORD });
    const app = createApp({ registry: new Registry(db), auth, version: "test" });
    server = await serve(app, { host: "127.0.0.1", port: 0, tls: { key, cert } });
    const response = await new Promise((resolve, reject) => {
      const req = httpsRequest({
        host: "127.0.0.1", servername: "localhost", port: server.address().port,
        path: "/api/login", method: "POST", ca: cert, headers: { "content-type": "application/json" },
      }, (res) => { res.resume(); res.on("end", () => resolve(res)); });
      req.on("error", reject);
      req.end(JSON.stringify({ username: "ethan", password: PASSWORD }));
    });
    assert.equal(response.statusCode, 200);
    assert.match(response.headers["set-cookie"][0], /;\s*Secure/i);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the floor service checks in, runs a command, and reports the result", async () => {
  const dir = await mkdtemp(join(tmpdir(), "switchboard-floor-"));
  const hub = await start(":memory:");
  try {
    const token = hub.auth.addFloor("mellonbot");
    await hub.auth.addUser({ username: "ethan", role: "owner", password: PASSWORD });
    const viewer = await hub.signIn("ethan", PASSWORD);
    const cfg = loadConfig(JSON.stringify({
      machine: "mellonbot",
      endpoint: `${hub.base}/api/report`,
      discover: { claudeCode: false, claudeAgents: false, systemd: false },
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

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import {
  executeCommand,
  loadConfig,
  loadState,
  snapshot,
  tick,
} from "../floor.mjs";

const TOKEN = "mellonbot-dev-token-000000000000";

function fakeSpawn(map) {
  return (cmd, args) => {
    const key = [cmd, ...args].join(" ");
    const script = map[key];
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { write() {}, end() {} };
    child.kill = () => {};
    queueMicrotask(() => {
      if (!script) {
        const err = new Error("missing");
        err.code = "ENOENT";
        child.emit("error", err);
        return;
      }
      if (script.out) child.stdout.emit("data", Buffer.from(script.out));
      child.emit("close", script.code ?? 0);
    });
    return child;
  };
}

test("config rejects a bad machine, a shell-string hook, and a weird unit", () => {
  assert.throws(() => loadConfig(JSON.stringify({ machine: "bad machine", agents: [{ name: "a" }] })), /machine/);
  assert.throws(() => loadConfig(JSON.stringify({
    machine: "mellonbot",
    agents: [{ name: "filekeeper-bot", hooks: { restart: "systemctl restart filekeeper-bot" } }],
  })), /argv/);
  assert.throws(() => loadConfig(JSON.stringify({
    machine: "mellonbot",
    agents: [{ name: "filekeeper-bot", unit: "filekeeper-bot;rm" }],
  })), /unit/);
  assert.throws(() => loadConfig(JSON.stringify({ machine: "mellonbot", agents: [{ name: "a" }] })), /endpoint is required/);
  assert.throws(() => loadConfig(JSON.stringify({ machine: "mellonbot", endpoint: "file:///etc/passwd", agents: [{ name: "a" }] })), /http/);
  const cfg = loadConfig(JSON.stringify({
    machine: "mellonbot",
    endpoint: "http://hub.example:7420/api/report",
    intervalSec: 1,
    tokenFile: "~/.config/switchboard/token",
    agents: [{ name: "filekeeper-bot" }],
  }), "/home/mellon");
  assert.equal(cfg.intervalSec, 5);
  assert.equal(cfg.tokenFile, "/home/mellon/.config/switchboard/token");
  assert.equal(cfg.endpoint, "http://hub.example:7420/api/report");
});

test("stop and restart use systemctl or pm2 argv, never a shell", async () => {
  let seen;
  const spawnImpl = (cmd, args) => {
    seen = [cmd, ...args];
    return fakeSpawn({ [seen.join(" ")]: { out: "ok\n", code: 0 } })(cmd, args);
  };
  const unit = await executeCommand({ action: "restart", id: "cmd_1", message: "ignored" }, { unit: "filekeeper-bot", hooks: {} }, { spawnImpl });
  assert.deepEqual(seen, ["systemctl", "--user", "restart", "filekeeper-bot"]);
  assert.equal(unit.ok, true);
  const pm2 = await executeCommand({ action: "stop", id: "cmd_2" }, { pm2: "filekeeper", hooks: {} }, { spawnImpl });
  assert.deepEqual(seen, ["pm2", "stop", "filekeeper"]);
  assert.equal(pm2.ok, true);
  const missing = await executeCommand({ action: "stop", id: "cmd_3" }, { hooks: {} }, { spawnImpl });
  assert.equal(missing.ok, false);
});

test("direct messages go to stdin or messageUrl, not argv", async () => {
  const message = "PWN$(rm -rf /)";
  const hook = [process.execPath, "-e", "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{ if (process.argv.slice(2).some(a=>a.includes('PWN'))) process.exit(3); process.stdout.write(s); });"];
  const ran = await executeCommand({ action: "direct", id: "cmd_d", message }, { hooks: { direct: hook } });
  assert.equal(ran.ok, true);
  assert.equal(ran.output, message);

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(body.message, message);
      res.end(JSON.stringify({ ok: true, sessionId: "ses_1" }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  try {
    const posted = await executeCommand(
      { action: "broadcast", id: "cmd_b", message },
      { messageUrl: `http://127.0.0.1:${port}/v1/session`, hooks: {} },
    );
    assert.equal(posted.ok, true);
    assert.equal(posted.output, "session ses_1");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("snapshot reads systemctl and does not throw when it is missing", async () => {
  const cfg = loadConfig(JSON.stringify({
    machine: "mellonbot",
    endpoint: "http://hub.example:7420/api/report",
    discover: { claudeCode: false, claudeAgents: false, systemd: false },
    agents: [
      { name: "filekeeper-bot", unit: "filekeeper-bot", version: "0.6.0", playgroundUrl: "http://pi:3000/playground" },
      { name: "quiet", status: "running" },
    ],
  }));
  const agents = await snapshot(cfg, {
    spawnImpl: fakeSpawn({ "systemctl --user is-active filekeeper-bot": { out: "active\n", code: 0 } }),
  });
  assert.equal(agents[0].status, "running");
  assert.equal(agents[0].version, "0.6.0");
  assert.equal(agents[1].status, "running");
});

test("a crashed inflight command is finished, then a new one is acked and run once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "switchboard-"));
  const posts = [];
  let delivered = false;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      posts.push({ auth: req.headers.authorization, body });
      let commands = [];
      if (Array.isArray(body.agents) && !delivered) {
        delivered = true;
        commands = [{ id: "cmd_new", agent: "filekeeper-bot", agentId: "mellonbot/filekeeper-bot", action: "restart", message: null }];
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, commands }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const cfg = loadConfig(JSON.stringify({
    machine: "mellonbot",
    endpoint: `http://127.0.0.1:${port}/api/report`,
    discover: { claudeCode: false, claudeAgents: false, systemd: false },
    token: TOKEN,
    stateFile: join(dir, "state.json"),
    agents: [{
      name: "filekeeper-bot",
      playgroundUrl: "http://pi:3000/file-keeper/playground",
      hooks: {
        stop: [process.execPath, "-e", "process.stdout.write('stopped')"],
        restart: [process.execPath, "-e", "process.stdout.write('restarted')"],
      },
    }],
  }));
  const state = {
    inflight: { cmd_old: { command: { id: "cmd_old", agent: "filekeeper-bot", action: "stop" } } },
    results: {},
  };
  try {
    await tick(cfg, TOKEN, state);
    const auths = new Set(posts.map((p) => p.auth));
    assert.deepEqual([...auths], [`Bearer ${TOKEN}`]);
    assert.ok(posts.some((p) => p.body.results?.some((r) => r.id === "cmd_old" && r.ok && r.output === "stopped")));
    assert.ok(posts.some((p) => p.body.agents?.[0]?.name === "filekeeper-bot"));
    assert.ok(posts.some((p) => p.body.acks?.[0] === "cmd_new"));
    assert.equal(posts.filter((p) => p.body.results?.some((r) => r.id === "cmd_new" && r.output === "restarted")).length, 1);
    const disk = JSON.parse(await readFile(cfg.stateFile, "utf8"));
    assert.deepEqual(disk.inflight, {});
    assert.deepEqual(disk.results, {});
    const fresh = await loadState(cfg.stateFile);
    assert.deepEqual(fresh.inflight, {});
  } finally {
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  }
});

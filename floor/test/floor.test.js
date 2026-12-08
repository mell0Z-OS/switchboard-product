import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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

test("config expands the answers, outbox and reports folders, and leaves them null when unset", () => {
  const base = { machine: "mellonbot", endpoint: "http://hub.example:7420/api/report", agents: [{ name: "a" }] };
  const cfg = loadConfig(JSON.stringify({
    ...base,
    answersDir: "~/switchboard-team/answers",
    outboxDir: "~/switchboard-team/outbox",
    reportsDir: "~/switchboard-team/reports",
  }), "/home/mellon");
  assert.equal(cfg.answersDir, "/home/mellon/switchboard-team/answers");
  assert.equal(cfg.outboxDir, "/home/mellon/switchboard-team/outbox");
  assert.equal(cfg.reportsDir, "/home/mellon/switchboard-team/reports");
  const bare = loadConfig(JSON.stringify(base), "/home/mellon");
  assert.equal(bare.answersDir, null);
  assert.equal(bare.outboxDir, null);
  assert.equal(bare.reportsDir, null);
});

test("the direct hook gets the command id and conversation flag in its env", async () => {
  let opts;
  const spawnImpl = (cmd, args, o) => {
    opts = o;
    return fakeSpawn({ dispatch: { out: "started chief-of-staff", code: 0 } })(cmd, args);
  };
  const agent = { hooks: { direct: ["dispatch"] } };
  const run = (conversation) => executeCommand({ id: "cmd_a", action: "direct", message: "hi", conversation }, agent, { spawnImpl });

  assert.equal((await run("message")).ok, true);
  assert.equal(opts.env.SWITCHBOARD_COMMAND_ID, "cmd_a");
  assert.equal(opts.env.SWITCHBOARD_CONVERSATION, "1");
  assert.equal(opts.env.PATH, process.env.PATH);

  await run("followup");
  assert.equal(opts.env.SWITCHBOARD_CONVERSATION, "1");
  await run("fresh");
  assert.equal(opts.env.SWITCHBOARD_CONVERSATION, "fresh");
  await run(null);
  assert.equal(opts.env.SWITCHBOARD_COMMAND_ID, "cmd_a");
  assert.equal(opts.env.SWITCHBOARD_CONVERSATION, undefined);
  await executeCommand({ id: "cmd_b", action: "direct", message: "hi" }, agent, { spawnImpl });
  assert.equal(opts.env.SWITCHBOARD_CONVERSATION, undefined);
});

test("the order text stays on stdin when the hook also gets the env", async () => {
  const hook = [process.execPath, "-e", "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>process.stdout.write([s,process.env.SWITCHBOARD_COMMAND_ID,process.env.SWITCHBOARD_CONVERSATION].join('|')));"];
  const ran = await executeCommand({ id: "cmd_s", action: "direct", message: "what ran?", conversation: "message" }, { hooks: { direct: hook } });
  assert.equal(ran.output, "what ran?|cmd_s|1");
});

test("snapshot marks agents with a direct hook as answering when answersDir is set", async () => {
  const raw = {
    machine: "mellonbot",
    endpoint: "http://hub.example:7420/api/report",
    discover: { claudeCode: false, claudeAgents: false, systemd: false },
    agents: [
      { name: "chief-of-staff", hooks: { direct: ["dispatch"] } },
      { name: "hook-less", messageUrl: "http://pi:3000/v1/session" },
    ],
  };
  const withDir = await snapshot(loadConfig(JSON.stringify({ ...raw, answersDir: "/srv/answers" })), { spawnImpl: fakeSpawn({}) });
  assert.equal(withDir[0].answers, true);
  assert.equal("answers" in withDir[1], false);
  const without = await snapshot(loadConfig(JSON.stringify(raw)), { spawnImpl: fakeSpawn({}) });
  assert.equal("answers" in without[0], false);
});

// A hub that answers every report 200 with no commands, except a request that
// `fail.when` picks, which gets a 500. `bodies` is every request it received.
async function answersFixture(files) {
  const dir = await mkdtemp(join(tmpdir(), "switchboard-"));
  const answersDir = join(dir, "answers");
  await mkdir(answersDir);
  for (const [name, text] of Object.entries(files)) await writeFile(join(answersDir, name), text);
  const bodies = [];
  const fail = { when: () => false };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const body = JSON.parse(raw.toString() || "{}");
      bodies.push(body);
      const down = fail.when(body);
      res.statusCode = down ? 500 : 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(down ? { error: "down" } : { ok: true, commands: [] }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const cfg = loadConfig(JSON.stringify({
    machine: "mellonbot",
    endpoint: `http://127.0.0.1:${server.address().port}/api/report`,
    discover: { claudeCode: false, claudeAgents: false, systemd: false },
    token: TOKEN,
    stateFile: join(dir, "state.json"),
    answersDir,
    agents: [{ name: "chief-of-staff", hooks: { direct: ["dispatch"] } }],
  }));
  const state = { inflight: {}, results: {} };
  const close = async () => {
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  };
  return { cfg, state, bodies, fail, answersDir, close };
}

const answerPosts = (bodies) => bodies.filter((b) => b.answers);

test("each answer is posted on its own after the report, then renamed .sent", async () => {
  const f = await answersFixture({
    "cmd_a.md": "The timers ran.",
    "cmd_b.md": "Two files changed.",
    "notes.md": "not an answer",
    "cmd_old.md.sent": "already sent",
    "cmd_bad name.md": "no spaces in an id",
  });
  try {
    await tick(f.cfg, TOKEN, f.state);
    assert.ok(f.bodies[0].agents);
    assert.equal("answers" in f.bodies[0], false);
    assert.deepEqual(f.bodies.slice(1), [
      { answers: [{ id: "cmd_a", text: "The timers ran." }] },
      { answers: [{ id: "cmd_b", text: "Two files changed." }] },
    ]);
    assert.deepEqual((await readdir(f.answersDir)).sort(), ["cmd_a.md.sent", "cmd_b.md.sent", "cmd_bad name.md", "cmd_old.md.sent", "notes.md"]);
    await tick(f.cfg, TOKEN, f.state);
    assert.equal(answerPosts(f.bodies).length, 2);
  } finally {
    await f.close();
  }
});

test("a failed answer post leaves only that file, and the report and the other answers still go", async () => {
  const f = await answersFixture({ "cmd_1.md": "one", "cmd_2.md": "two" });
  const logged = mock.method(console, "error", () => {});
  try {
    f.fail.when = (b) => b.answers?.[0].id === "cmd_1";
    await tick(f.cfg, TOKEN, f.state);
    assert.ok(f.bodies[0].agents);
    assert.deepEqual((await readdir(f.answersDir)).sort(), ["cmd_1.md", "cmd_2.md.sent"]);
    assert.equal(logged.mock.calls.length, 1);
    assert.match(logged.mock.calls[0].arguments[0], /answer cmd_1 failed: down/);
    f.fail.when = () => false;
    await tick(f.cfg, TOKEN, f.state);
    assert.deepEqual(answerPosts(f.bodies).map((b) => b.answers[0].id), ["cmd_1", "cmd_2", "cmd_1"]);
    assert.deepEqual((await readdir(f.answersDir)).sort(), ["cmd_1.md.sent", "cmd_2.md.sent"]);
  } finally {
    logged.mock.restore();
    await f.close();
  }
});

test("no answer is posted, or renamed, when the report itself fails", async () => {
  const f = await answersFixture({ "cmd_a.md": "The timers ran." });
  try {
    f.fail.when = () => true;
    await assert.rejects(tick(f.cfg, TOKEN, f.state), /down/);
    assert.equal(answerPosts(f.bodies).length, 0);
    assert.deepEqual(await readdir(f.answersDir), ["cmd_a.md"]);
  } finally {
    await f.close();
  }
});

test("an answer over 20 KB is cut", async () => {
  const f = await answersFixture({ "cmd_big.md": "x".repeat(30 * 1024) });
  try {
    await tick(f.cfg, TOKEN, f.state);
    const [{ text }] = answerPosts(f.bodies)[0].answers;
    assert.equal(Buffer.byteLength(text) <= 20 * 1024 + 80, true);
    assert.equal(text.startsWith("x".repeat(20 * 1024)), true);
    assert.match(text, /cut short/);
  } finally {
    await f.close();
  }
});

test("a non-ASCII answer is cut at 20 KB of bytes, between characters", async () => {
  // 10,000 characters is under 20 K characters but 30,000 bytes. The 20 KB
  // byte mark (20480 = 3 * 6826 + 2) falls inside a character.
  const f = await answersFixture({ "cmd_cjk.md": "漢".repeat(10_000), "cmd_short.md": "日本語" });
  try {
    await tick(f.cfg, TOKEN, f.state);
    const [cjk, short] = answerPosts(f.bodies).map((b) => b.answers[0].text);
    assert.equal(Buffer.byteLength(cjk) <= 20 * 1024 + 80, true);
    assert.equal(cjk.startsWith("漢".repeat(6826)), true);
    assert.equal(cjk.includes("\ufffd"), false);
    assert.match(cjk, /cut short/);
    assert.equal(short, "日本語");
  } finally {
    await f.close();
  }
});

test("an unreadable answers folder is logged, and the report still goes out", async () => {
  const f = await answersFixture({});
  const logged = mock.method(console, "error", () => {});
  try {
    await rm(f.answersDir, { recursive: true });
    await tick(f.cfg, TOKEN, f.state);
    assert.equal(f.bodies.length, 1);
    assert.equal(answerPosts(f.bodies).length, 0);
    assert.equal(logged.mock.calls.length, 1);
    assert.match(logged.mock.calls[0].arguments[0], /answers folder unreadable/);
  } finally {
    logged.mock.restore();
    await f.close();
  }
});

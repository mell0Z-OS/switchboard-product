import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  executeCommand,
  fitBody,
  loadConfig,
  loadState,
  runCaptured,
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

test("control characters are removed before an answer or report is cut, so its request stays under 64 KB", async () => {
  // 12 KB of NULs is under 20 KB as bytes, but 72 KB once escaped in JSON.
  const nuls = "\u0000".repeat(12 * 1024);
  const f = await answersFixture({ "cmd_nul.md": `The timers\u0007 ran.${nuls}\r\n\tDone.\u001b` });
  try {
    await tick(f.cfg, TOKEN, f.state);
    const [post] = answerPosts(f.bodies);
    assert.equal(post.answers[0].text, "The timers ran.\n\tDone.");
    assert.ok(Buffer.byteLength(JSON.stringify(post)) < 64 * 1024);
  } finally {
    await f.close();
  }
  const g = await teamFixture({
    outbox: null,
    reports: { "sentinel/nul.md": `# Nul\n${nuls}x` },
    reply: (body) => (body.reports ? { wantReports: body.reports.map(({ staff, file }) => ({ staff, file })) } : {}),
  });
  try {
    await tick(g.cfg, TOKEN, g.state);
    const [body] = reportBodies(g.bodies);
    assert.equal(body.reportBodies[0].text, "# Nul\nx");
    assert.ok(g.sizes.every((n) => n < 64 * 1024));
  } finally {
    await g.close();
  }
});

test("a body whose JSON is still too big has its text cut further until it fits", () => {
  const build = (text) => ({ answers: [{ id: "cmd_a", text }] });
  // Quotes and backslashes take two bytes each in JSON.
  const text = '"\\'.repeat(2000);
  const body = fitBody(text, build, 3000);
  const size = Buffer.byteLength(JSON.stringify(body));
  assert.ok(size <= 3000, `${size} bytes`);
  assert.ok(body.answers[0].text.startsWith('"\\"\\'));
  assert.match(body.answers[0].text, /cut short to fit/);
  // A body that fits is left alone.
  assert.deepEqual(fitBody("short", build, 3000), build("short"));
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

test("an answer that is not a regular file is skipped, quietly: a pipe cannot stop the floor", async () => {
  const f = await answersFixture({ "cmd_a.md": "The timers ran." });
  const logged = mock.method(console, "error", () => {});
  try {
    namedPipe(join(f.answersDir, "cmd_pipe.md"));
    await mkdir(join(f.answersDir, "cmd_dir.md"));
    await symlink(join(f.answersDir, "cmd_a.md"), join(f.answersDir, "cmd_link.md"));
    const started = Date.now();
    await tick(f.cfg, TOKEN, f.state);
    assert.ok(Date.now() - started < 1500, "the pipe was opened");
    assert.deepEqual(answerPosts(f.bodies).map((b) => b.answers[0].id), ["cmd_a"]);
    assert.deepEqual((await readdir(f.answersDir)).sort(), ["cmd_a.md.sent", "cmd_dir.md", "cmd_link.md", "cmd_pipe.md"]);
    assert.equal(logged.mock.calls.length, 0);
  } finally {
    logged.mock.restore();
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

// A hub for the outbox and the reports. `reply(body)` is merged into its 200
// answer to every request, `fail.when(body)` picks requests that get a 500, and
// `bodies` is every request it received and `sizes` their sizes in bytes. An
// `outbox` or `reports` of null leaves that folder out of the config. Reports
// are keyed "<staff>/<file>". `proposals` is how many proposal files to put in
// a proposals folder, and `agentLogs` how many agents (besides the lead) have
// a full 60-line log to report.
async function teamFixture({ outbox = {}, reports = {}, reply = () => ({}), proposals = 0, agentLogs = 0 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "switchboard-"));
  const proposalsDir = proposals ? join(dir, "proposals") : null;
  if (proposals) {
    await mkdir(proposalsDir);
    for (let i = 0; i < proposals; i++) await writeFile(join(proposalsDir, `proposal-${String(i).padStart(3, "0")}-${"p".repeat(30)}.md`), `# ${i}\n`);
  }
  const logged = [];
  for (let i = 0; i < agentLogs; i++) {
    const logFile = join(dir, `bot${i}.log`);
    await writeFile(logFile, `${"l".repeat(240)}\n`.repeat(60));
    logged.push({ name: `bot${i}`, logFile });
  }
  const outboxDir = outbox && join(dir, "outbox");
  const reportsDir = reports && join(dir, "reports");
  if (outbox) {
    await mkdir(outboxDir);
    for (const [name, text] of Object.entries(outbox)) await writeFile(join(outboxDir, name), text);
  }
  if (reports) {
    await mkdir(reportsDir);
    for (const [name, text] of Object.entries(reports)) {
      await mkdir(dirname(join(reportsDir, name)), { recursive: true });
      await writeFile(join(reportsDir, name), text);
    }
  }
  const bodies = [];
  const sizes = [];
  const fail = { when: () => false };
  const ctl = { reply };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const body = JSON.parse(raw.toString() || "{}");
      bodies.push(body);
      sizes.push(raw.length);
      const down = fail.when(body);
      res.statusCode = down ? 500 : 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(down ? { error: "down" } : { ok: true, commands: [], ...ctl.reply(body) }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const cfg = loadConfig(JSON.stringify({
    machine: "mellonbot",
    endpoint: `http://127.0.0.1:${server.address().port}/api/report`,
    discover: { claudeCode: false, claudeAgents: false, systemd: false },
    token: TOKEN,
    stateFile: join(dir, "state.json"),
    ...(outbox && { outboxDir }),
    ...(reports && { reportsDir }),
    ...(proposalsDir && { proposalsDir }),
    agents: [{ name: "chief-of-staff" }, ...logged],
  }));
  const state = { inflight: {}, results: {} };
  const close = async () => {
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  };
  return { cfg, state, bodies, sizes, fail, ctl, outboxDir, reportsDir, close };
}

// A named pipe nobody writes to, so reading it never ends. Code that opens it
// anyway would hang the run; a valve opens it from this side after 1.5 s, so
// that code fails the test instead.
function namedPipe(path) {
  execFileSync("mkfifo", [path]);
  setTimeout(() => open(path, "r+").then((h) => h.close(), () => {}), 1500).unref();
}

const order = (to, text, why) => JSON.stringify({ to, text, why });
const answerAll = (result, reason) => (body) => ({
  outbox: (body.outbox || []).map(({ file }) => ({ file, result, ...(reason && { reason }) })),
});
const withOutbox = (bodies) => bodies.filter((b) => b.outbox);
const reportBodies = (bodies) => bodies.filter((b) => b.reportBodies);
const setMtime = (path, sec) => utimes(path, sec, sec);

test("an outbox file is sent once and renamed", async () => {
  const f = await teamFixture({
    outbox: { "o1.json": order("fleet-steward", "check timers", "asked") },
    reply: answerAll("sent"),
  });
  try {
    await tick(f.cfg, TOKEN, f.state);
    await tick(f.cfg, TOKEN, f.state);
    const seen = withOutbox(f.bodies);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].agents.length, 1);
    assert.deepEqual(seen[0].outbox.map(({ mtime, ...rest }) => rest), [
      { file: "o1.json", to: "fleet-steward", text: "check timers", why: "asked" },
    ]);
    assert.equal(Number.isInteger(seen[0].outbox[0].mtime), true);
    assert.deepEqual((await readdir(f.outboxDir)).sort(), ["o1.json.sent"]);
  } finally {
    await f.close();
  }
});

test("refused and expired outbox files get a reason file", async () => {
  const f = await teamFixture({
    outbox: { "o1.json": order("nobody", "hello", "why"), "o2.json": order("sentinel", "audit", "why") },
    reply: () => ({
      outbox: [
        { file: "o1.json", result: "refused", reason: "unknown member of staff" },
        { file: "o2.json", result: "expired" },
      ],
    }),
  });
  try {
    await tick(f.cfg, TOKEN, f.state);
    assert.deepEqual((await readdir(f.outboxDir)).sort(), ["o1.json.reason", "o1.json.refused", "o2.json.expired", "o2.json.reason"]);
    assert.equal(await readFile(join(f.outboxDir, "o1.json.reason"), "utf8"), "unknown member of staff\n");
    assert.equal(await readFile(join(f.outboxDir, "o2.json.reason"), "utf8"), "expired\n");
  } finally {
    await f.close();
  }
});

test("an outbox file stays until the hub names it, and the hub cannot name what was not sent", async () => {
  const f = await teamFixture({
    outbox: { "o1.json": order("a", "one"), "o2.json": order("b", "two"), "notes.txt": "x", ".hidden.json": "{}", "o3.json.sent": "{}" },
    reply: () => ({
      outbox: [
        { file: "o1.json", result: "sent" },
        { file: "notes.txt", result: "sent" },
        { file: ".hidden.json", result: "refused", reason: "x" },
        { file: "../outside.json", result: "sent" },
        { file: "o2.json", result: "maybe" },
        null,
      ],
    }),
  });
  try {
    await tick(f.cfg, TOKEN, f.state);
    assert.deepEqual(f.bodies[0].outbox.map((o) => o.file), ["o1.json", "o2.json"]);
    assert.deepEqual((await readdir(f.outboxDir)).sort(), [".hidden.json", "notes.txt", "o1.json.sent", "o2.json", "o3.json.sent"]);
  } finally {
    await f.close();
  }
});

test("a bad outbox file is sent as bad_json and does not stop the others", async () => {
  const f = await teamFixture({
    outbox: { "a.json": "{ not json", "b.json": order("sentinel", "audit", "asked"), "c.json": "[1,2]", "d.json": "" },
    reply: answerAll("refused", "bad_json"),
  });
  const logged = mock.method(console, "error", () => {});
  try {
    await tick(f.cfg, TOKEN, f.state);
    const byFile = Object.fromEntries(f.bodies[0].outbox.map((o) => [o.file, o]));
    assert.deepEqual(Object.keys(byFile).sort(), ["a.json", "b.json", "c.json", "d.json"]);
    for (const bad of ["a.json", "c.json", "d.json"]) {
      assert.deepEqual(Object.keys(byFile[bad]).sort(), ["error", "file", "mtime"]);
      assert.equal(byFile[bad].error, "bad_json");
    }
    assert.equal(byFile["b.json"].to, "sentinel");
    assert.equal(logged.mock.calls.length, 0);
    assert.equal((await readdir(f.outboxDir)).includes("b.json.refused"), true);
  } finally {
    logged.mock.restore();
    await f.close();
  }
});

test("outbox text and why are cut, without splitting a surrogate pair", async () => {
  const f = await teamFixture({
    outbox: {
      "o1.json": order("t".repeat(300), "a".repeat(9000), "b".repeat(5000)),
      "o2.json": order("sentinel", `a${"😀".repeat(3000)}`, `a${"😀".repeat(3000)}`),
      "o3.json": JSON.stringify({ to: 7, text: ["x"] }),
    },
  });
  try {
    await tick(f.cfg, TOKEN, f.state);
    const [o1, o2, o3] = f.bodies[0].outbox;
    assert.deepEqual([o1.to.length, o1.text.length, o1.why.length], [200, 4000, 1000]);
    for (const k of ["text", "why"]) assert.equal(o2[k].isWellFormed() && o2[k].length <= 4000, true);
    assert.deepEqual([o3.to, o3.text, o3.why], [null, null, null]);
  } finally {
    await f.close();
  }
});

test("an outbox file's command (the work order that wrote it) is passed on, cut; one that is not a string goes as null, for the hub to refuse", async () => {
  const f = await teamFixture({
    outbox: {
      "o1.json": JSON.stringify({ to: "sentinel", text: "audit", command: "cmd_0b5a2a7e-1c1f-4d6e-9d0a-2f4b8b1c9e11" }),
      "o2.json": JSON.stringify({ to: "sentinel", text: "audit", command: `cmd_${"x".repeat(300)}` }),
      "o3.json": JSON.stringify({ to: "sentinel", text: "audit", command: 7 }),
      "o4.json": JSON.stringify({ to: "sentinel", text: "audit" }),
    },
  });
  try {
    await tick(f.cfg, TOKEN, f.state);
    const [o1, o2, o3, o4] = [...f.bodies[0].outbox].sort((a, b) => (a.file < b.file ? -1 : 1));
    assert.equal(o1.command, "cmd_0b5a2a7e-1c1f-4d6e-9d0a-2f4b8b1c9e11");
    assert.equal(o2.command.length, 100);
    assert.equal(o3.command, null);
    assert.equal("command" in o4, false);
  } finally {
    await f.close();
  }
});

test("at most 20 outbox files go in a report, oldest first, and the rest follow once those are renamed", async () => {
  const outbox = {};
  for (let i = 0; i < 25; i++) outbox[`o${String(i).padStart(2, "0")}.json`] = order("sentinel", `order ${i}`, "why");
  const f = await teamFixture({ outbox, reply: answerAll("sent") });
  try {
    // Newer files get the lower numbers, so name order and age order disagree.
    for (let i = 0; i < 25; i++) await setMtime(join(f.outboxDir, `o${String(i).padStart(2, "0")}.json`), 2_000_000_000 - i * 100);
    await tick(f.cfg, TOKEN, f.state);
    assert.deepEqual(f.bodies[0].outbox.map((o) => o.file), Array.from({ length: 20 }, (_, i) => `o${String(24 - i).padStart(2, "0")}.json`));
    await tick(f.cfg, TOKEN, f.state);
    assert.deepEqual(f.bodies[1].outbox.map((o) => o.file), ["o04.json", "o03.json", "o02.json", "o01.json", "o00.json"]);
    assert.equal((await readdir(f.outboxDir)).filter((n) => n.endsWith(".sent")).length, 25);
  } finally {
    await f.close();
  }
});

test("the outbox in a report is held to its share of 64 KB, even in non-ASCII, and still drains", async () => {
  const outbox = {};
  for (let i = 0; i < 20; i++) outbox[`o${i}.json`] = order("sentinel", "漢".repeat(4000), "漢".repeat(1000));
  const f = await teamFixture({ outbox, reply: answerAll("sent") });
  try {
    for (let i = 0; i < 20; i++) await setMtime(join(f.outboxDir, `o${i}.json`), 2_000_000_000 + i);
    await tick(f.cfg, TOKEN, f.state);
    const first = f.bodies[0];
    assert.equal(first.outbox.length >= 1 && first.outbox.length < 20, true);
    assert.equal(Buffer.byteLength(JSON.stringify(first.outbox)) <= 20 * 1024, true);
    assert.equal(Buffer.byteLength(JSON.stringify(first)) < 64 * 1024, true);
    assert.equal(first.outbox[0].file, "o0.json");
    for (let i = 0; i < 40 && (await readdir(f.outboxDir)).some((n) => n.endsWith(".json")); i++) await tick(f.cfg, TOKEN, f.state);
    assert.equal((await readdir(f.outboxDir)).filter((n) => n.endsWith(".sent")).length, 20);
  } finally {
    await f.close();
  }
});

test("reports are listed, then bodies sent only when asked", async () => {
  const text = "# UFW audit\n\nPort 7420 is open to the LAN.\n";
  const f = await teamFixture({
    outbox: null,
    reports: { "sentinel/2026-12-08-ufw.md": text, "sentinel/2026-12-07-backups.md": "no heading here\n" },
    reply: (body) => (body.reports ? { wantReports: [{ staff: "sentinel", file: "2026-12-08-ufw.md" }] } : {}),
  });
  try {
    await setMtime(join(f.reportsDir, "sentinel/2026-12-08-ufw.md"), 2_000_000_100);
    await setMtime(join(f.reportsDir, "sentinel/2026-12-07-backups.md"), 2_000_000_000);
    await tick(f.cfg, TOKEN, f.state);
    const list = f.bodies[0].reports;
    assert.equal(list.length, 2);
    assert.deepEqual(list[0], {
      staff: "sentinel",
      file: "2026-12-08-ufw.md",
      title: "UFW audit",
      mtime: 2_000_000_100_000,
      sha: createHash("sha256").update(text).digest("hex"),
    });
    assert.equal(list[1].title, "2026-12-07-backups");
    assert.equal(f.bodies[0].agents.length, 1);
    const bodies = reportBodies(f.bodies);
    assert.equal(bodies.length, 1);
    assert.deepEqual(bodies[0], { reportBodies: [{ ...list[0], text }] });
    assert.equal(bodies[0].reportBodies[0].text.startsWith("# UFW audit"), true);
    assert.equal("outbox" in f.bodies[0], false);
  } finally {
    await f.close();
  }
});

test("no body is sent unless the hub asks, and it cannot ask for a file that was not listed", async () => {
  const f = await teamFixture({
    outbox: null,
    reports: { "sentinel/a.md": "# A\n", "sentinel/notes.txt": "x", "has space/b.md": "# B\n", ".git/c.md": "# C\n", "README.md": "x" },
    reply: () => ({
      wantReports: [
        { staff: "sentinel", file: "notes.txt" },
        { staff: "has space", file: "b.md" },
        { staff: "..", file: "reports/sentinel/a.md" },
        { staff: "sentinel", file: "../../state.json" },
        { staff: "sentinel", file: "gone.md" },
        null,
      ],
    }),
  });
  try {
    await tick(f.cfg, TOKEN, f.state);
    assert.deepEqual(f.bodies[0].reports.map((r) => `${r.staff}/${r.file}`), ["sentinel/a.md"]);
    assert.equal(reportBodies(f.bodies).length, 0);
    f.ctl.reply = () => ({ wantReports: [{ staff: "sentinel", file: "a.md" }, { staff: "sentinel", file: "a.md" }] });
    await tick(f.cfg, TOKEN, f.state);
    assert.equal(reportBodies(f.bodies).length, 1);
  } finally {
    await f.close();
  }
});

test("the reports list is the 200 newest .md files, newest first", async () => {
  const reports = {};
  for (let i = 0; i < 205; i++) reports[`staff${i % 5}/r${String(i).padStart(3, "0")}.md`] = `# Report ${i}\n`;
  const f = await teamFixture({ outbox: null, reports });
  try {
    for (let i = 0; i < 205; i++) await setMtime(join(f.reportsDir, `staff${i % 5}/r${String(i).padStart(3, "0")}.md`), 2_000_000_000 + i);
    await tick(f.cfg, TOKEN, f.state);
    const list = f.bodies[0].reports;
    assert.equal(list.length, 200);
    assert.deepEqual([list[0].file, list[0].title, list[199].file], ["r204.md", "Report 204", "r005.md"]);
    assert.equal(list.some((r) => r.file === "r004.md"), false);
  } finally {
    await f.close();
  }
});

test("the reports list is held to its share of 64 KB, newest kept", async () => {
  const reports = {};
  for (let i = 0; i < 200; i++) reports[`sentinel/${String(i).padStart(3, "0")}-${"n".repeat(150)}.md`] = `# ${"T".repeat(300)}\n`;
  const f = await teamFixture({ outbox: null, reports });
  try {
    const names = Object.keys(reports);
    for (let i = 0; i < 200; i++) await setMtime(join(f.reportsDir, names[i]), 2_000_000_000 + i);
    await tick(f.cfg, TOKEN, f.state);
    const list = f.bodies[0].reports;
    assert.equal(list.length > 20 && list.length < 200, true);
    assert.equal(Buffer.byteLength(JSON.stringify(list)) <= 32 * 1024, true);
    assert.equal(list[0].file.startsWith("199-"), true);
    assert.equal(list[0].title.length, 160);
    assert.equal(Buffer.byteLength(JSON.stringify(f.bodies[0])) < 64 * 1024, true);
  } finally {
    await f.close();
  }
});

test("when the reports list cannot hold them all, the ones the hub already has give way in turn, so every report is offered", async () => {
  const reports = {};
  for (let i = 0; i < 200; i++) reports[`sentinel/${String(i).padStart(3, "0")}-${"n".repeat(150)}.md`] = `# ${"T".repeat(300)}\n`;
  // The hub has every file already, so it asks for none.
  const f = await teamFixture({ outbox: null, reports, reply: () => ({ wantReports: [] }) });
  try {
    const names = Object.keys(reports);
    for (let i = 0; i < 200; i++) await setMtime(join(f.reportsDir, names[i]), 2_000_000_000 + i);
    const offered = new Set();
    for (let i = 0; i < 8; i++) {
      await tick(f.cfg, TOKEN, f.state);
      for (const r of f.bodies.at(-1).reports) offered.add(r.file);
    }
    assert.equal(f.bodies[0].reports.length < 200, true);
    assert.equal(offered.size, 200);

    // A rewritten file goes first, whatever its age.
    const old = join(f.reportsDir, names[3]);
    await writeFile(old, "# Rewritten\n");
    await setMtime(old, 2_000_000_003);
    await tick(f.cfg, TOKEN, f.state);
    assert.equal(f.bodies.at(-1).reports[0].file, names[3].split("/")[1]);
    assert.equal(f.bodies.at(-1).reports[0].title, "Rewritten");
  } finally {
    await f.close();
  }
});

test("a report the hub asked for but did not get is offered first again", async () => {
  const reports = {};
  for (let i = 0; i < 200; i++) reports[`sentinel/${String(i).padStart(3, "0")}-${"n".repeat(150)}.md`] = `# ${"T".repeat(300)}\n`;
  const names = Object.keys(reports);
  const lost = names[0].split("/")[1];
  const f = await teamFixture({ outbox: null, reports, reply: (body) => (body.reports?.some((r) => r.file === lost) ? { wantReports: [{ staff: "sentinel", file: lost }] } : { wantReports: [] }) });
  try {
    for (let i = 0; i < 200; i++) await setMtime(join(f.reportsDir, names[i]), 2_000_000_000 + i);
    f.fail.when = (body) => Boolean(body.reportBodies);
    const logged = mock.method(console, "error", () => {});
    try {
      for (let i = 0; i < 8 && !f.bodies.some((b) => b.reportBodies); i++) await tick(f.cfg, TOKEN, f.state);
      assert.ok(f.bodies.some((b) => b.reportBodies));
      await tick(f.cfg, TOKEN, f.state);
    } finally {
      logged.mock.restore();
    }
    const last = f.bodies.filter((b) => b.reports).at(-1);
    assert.equal(last.reports[0].file, lost);
  } finally {
    await f.close();
  }
});

test("a report body over 20 KB is cut at 20 KB of bytes, between characters", async () => {
  const f = await teamFixture({
    outbox: null,
    reports: { "sentinel/cjk.md": `# 漢字\n${"漢".repeat(10_000)}`, "sentinel/short.md": "# Short\n日本語" },
    reply: (body) => (body.reports ? { wantReports: body.reports.map(({ staff, file }) => ({ staff, file })) } : {}),
  });
  try {
    await tick(f.cfg, TOKEN, f.state);
    const byFile = Object.fromEntries(reportBodies(f.bodies).map((b) => [b.reportBodies[0].file, b.reportBodies[0]]));
    const { text, sha, title } = byFile["cjk.md"];
    assert.equal(Buffer.byteLength(text) <= 20 * 1024 + 80, true);
    assert.equal(text.startsWith("# 漢字\n漢"), true);
    assert.equal(text.includes("�"), false);
    assert.match(text, /cut short/);
    assert.equal(title, "漢字");
    assert.equal(sha, createHash("sha256").update(`# 漢字\n${"漢".repeat(10_000)}`).digest("hex"));
    assert.equal(byFile["short.md"].text, "# Short\n日本語");
  } finally {
    await f.close();
  }
});

test("each report body is its own request, and a failed one stops neither the others nor the report", async () => {
  const f = await teamFixture({
    outbox: null,
    reports: { "a/one.md": "# One\n", "a/two.md": "# Two\n", "b/three.md": "# Three\n" },
    reply: (body) => (body.reports ? { wantReports: body.reports.map(({ staff, file }) => ({ staff, file })) } : {}),
  });
  const logged = mock.method(console, "error", () => {});
  try {
    f.fail.when = (b) => b.reportBodies?.[0].file === "one.md";
    await tick(f.cfg, TOKEN, f.state);
    assert.ok(f.bodies[0].reports);
    assert.deepEqual(reportBodies(f.bodies).map((b) => b.reportBodies.length), [1, 1, 1]);
    assert.deepEqual(reportBodies(f.bodies).map((b) => b.reportBodies[0].file).sort(), ["one.md", "three.md", "two.md"]);
    assert.equal(logged.mock.calls.length, 1);
    assert.match(logged.mock.calls[0].arguments[0], /report a\/one\.md failed: down/);
  } finally {
    logged.mock.restore();
    await f.close();
  }
});

test("an unreadable report is logged and skipped, and an unreadable folder does not stop the report", async () => {
  const f = await teamFixture({ reports: { "sentinel/ok.md": "# Fine\n" }, reply: answerAll("sent") });
  const logged = mock.method(console, "error", () => {});
  try {
    await tick(f.cfg, TOKEN, f.state);
    assert.deepEqual(f.bodies[0].reports.map((r) => r.file), ["ok.md"]);

    await rm(f.outboxDir, { recursive: true });
    await rm(f.reportsDir, { recursive: true });
    await tick(f.cfg, TOKEN, f.state);
    assert.ok(f.bodies.at(-1).agents);
    assert.equal("outbox" in f.bodies.at(-1), false);
    assert.equal("reports" in f.bodies.at(-1), false);
    assert.deepEqual(logged.mock.calls.map((c) => c.arguments[0].replace(/:.*/, "")).sort(), ["outbox folder unreadable", "reports folder unreadable"]);
  } finally {
    logged.mock.restore();
    await f.close();
  }
});

test("a floor without an outbox or reports folder sends neither, and an empty reports folder sends an empty list", async () => {
  const bare = await teamFixture({ outbox: null, reports: null });
  try {
    await tick(bare.cfg, TOKEN, bare.state);
    assert.equal("outbox" in bare.bodies[0] || "reports" in bare.bodies[0], false);
  } finally {
    await bare.close();
  }
  const empty = await teamFixture({ reports: {} });
  try {
    await tick(empty.cfg, TOKEN, empty.state);
    assert.deepEqual(empty.bodies[0].reports, []);
    assert.equal("outbox" in empty.bodies[0], false);
  } finally {
    await empty.close();
  }
});

test("a file that cannot be read is logged and skipped, in the outbox and in the reports", { skip: process.getuid?.() === 0 }, async () => {
  const f = await teamFixture({
    outbox: { "locked.json": order("a", "x"), "open.json": order("b", "y") },
    reports: { "sentinel/locked.md": "# Locked\n", "sentinel/open.md": "# Open\n" },
  });
  const logged = mock.method(console, "error", () => {});
  try {
    await chmod(join(f.outboxDir, "locked.json"), 0);
    await chmod(join(f.reportsDir, "sentinel/locked.md"), 0);
    await tick(f.cfg, TOKEN, f.state);
    assert.deepEqual(f.bodies[0].outbox.map((o) => o.file), ["open.json"]);
    assert.deepEqual(f.bodies[0].reports.map((r) => r.file), ["open.md"]);
    assert.deepEqual(logged.mock.calls.map((c) => c.arguments[0].replace(/ unreadable:.*/, "")).sort(), ["outbox file locked.json", "report sentinel/locked.md"]);
  } finally {
    logged.mock.restore();
    await f.close();
  }
});

test("only regular files are read: a pipe, a directory or a link in either folder is skipped, quietly", async () => {
  const f = await teamFixture({
    outbox: { "real.json": order("sentinel", "audit", "asked") },
    reports: { "sentinel/real.md": "# Real\n" },
  });
  const logged = mock.method(console, "error", () => {});
  try {
    namedPipe(join(f.outboxDir, "pipe.json"));
    await mkdir(join(f.outboxDir, "dir.json"));
    await symlink(join(f.outboxDir, "real.json"), join(f.outboxDir, "link.json"));
    namedPipe(join(f.reportsDir, "sentinel/pipe.md"));
    await mkdir(join(f.reportsDir, "sentinel/dir.md"));
    await symlink(join(f.reportsDir, "sentinel/real.md"), join(f.reportsDir, "sentinel/link.md"));
    namedPipe(join(f.reportsDir, "pipe-staff"));
    await tick(f.cfg, TOKEN, f.state);
    assert.deepEqual(f.bodies[0].outbox.map((o) => o.file), ["real.json"]);
    assert.deepEqual(f.bodies[0].reports.map((r) => `${r.staff}/${r.file}`), ["sentinel/real.md"]);
    assert.equal(logged.mock.calls.length, 0);
  } finally {
    logged.mock.restore();
    await f.close();
  }
});

// The rest of a heartbeat (agent logs, proposal names) has no bound of its own.
// Two agents with a full 60-line log are about 30 KB, 100 proposals about 15 KB.
test("with a full outbox, a full reports folder, proposals and agent logs, every heartbeat stays under 64 KB, and the outbox still drains", async () => {
  const outbox = {};
  for (let i = 0; i < 20; i++) outbox[`o${String(i).padStart(2, "0")}.json`] = order("sentinel", "a".repeat(4000), "b".repeat(1000));
  const reports = {};
  for (let i = 0; i < 200; i++) reports[`sentinel/${String(i).padStart(3, "0")}-${"n".repeat(150)}.md`] = `# ${"T".repeat(300)}\n`;
  const f = await teamFixture({ outbox, reports, proposals: 100, agentLogs: 2, reply: answerAll("sent") });
  try {
    let ticks = 0;
    do {
      await tick(f.cfg, TOKEN, f.state);
      ticks++;
    } while ((await readdir(f.outboxDir)).some((n) => n.endsWith(".json")) && ticks < 30);
    const first = f.bodies[0];
    assert.equal(first.agents.length, 3);
    assert.equal(first.agents[1].logs.length, 60);
    assert.equal(first.proposals.length, 100);
    // Both lists got something, and neither got everything.
    assert.equal(first.outbox.length >= 1 && first.outbox.length < 20, true);
    assert.equal(first.reports.length >= 1 && first.reports.length < 200, true);
    assert.equal(f.sizes.every((n) => n <= 56 * 1024 + 1024), true, `largest heartbeat was ${Math.max(...f.sizes)} bytes`);
    assert.equal((await readdir(f.outboxDir)).filter((n) => n.endsWith(".sent")).length, 20);
    // Once the outbox is empty, the reports list has all the room.
    await tick(f.cfg, TOKEN, f.state);
    assert.equal(f.bodies.at(-1).reports.length > first.reports.length, true);
    assert.equal(f.sizes.at(-1) <= 56 * 1024 + 1024, true);
  } finally {
    await f.close();
  }
});

test("when the rest of the heartbeat is already over the target, neither list is sent, and nothing is renamed or asked for", async () => {
  // 130 proposals and three full logs: about 61 KB before the outbox or reports.
  const f = await teamFixture({
    outbox: { "o1.json": order("sentinel", "audit", "asked") },
    reports: { "sentinel/a.md": "# A\n" },
    proposals: 130,
    agentLogs: 3,
    reply: () => ({ outbox: [{ file: "o1.json", result: "sent" }], wantReports: [{ staff: "sentinel", file: "a.md" }] }),
  });
  try {
    await tick(f.cfg, TOKEN, f.state);
    assert.equal(f.sizes[0] > 56 * 1024 && f.sizes[0] < 64 * 1024, true, `heartbeat was ${f.sizes[0]} bytes`);
    assert.equal("outbox" in f.bodies[0] || "reports" in f.bodies[0], false);
    assert.equal(f.bodies.length, 1);
    assert.deepEqual(await readdir(f.outboxDir), ["o1.json"]);
  } finally {
    await f.close();
  }
});

test("a command that cannot even be spawned is a failed result, not a thrown error", async () => {
  const out = await runCaptured(["systemctl", "--user", "list-units"], { spawnImpl: () => { throw new Error("spawn EACCES"); } });
  assert.deepEqual(out, { ok: false, output: "spawn EACCES" });
});

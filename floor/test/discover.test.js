import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverClaudeAgents, discoverClaudeCode, discoverSystemd, subagentFrontMatter } from "../discover.mjs";
import { loadConfig, snapshot } from "../floor.mjs";

async function fakeHome(sessions) {
  const home = await mkdtemp(join(tmpdir(), "switchboard-home-"));
  if (sessions) {
    const dir = join(home, ".claude", "sessions");
    await mkdir(dir, { recursive: true });
    for (const [file, body] of Object.entries(sessions)) {
      await writeFile(join(dir, file), typeof body === "string" ? body : JSON.stringify(body));
    }
  }
  return home;
}

const session = (pid, extra = {}) => ({
  pid, sessionId: `ses-${pid}`, cwd: `/home/u/project-${pid}`, startedAt: 1000 + pid, version: "2.1.325",
  name: `job ${pid}`, status: "idle", updatedAt: 5000 + pid, statusUpdatedAt: 4000 + pid, ...extra,
});

test("live Claude Code sessions become assignments under one member of staff", async () => {
  const home = await fakeHome({
    "101.json": session(101, { status: "busy", name: "switchboard build plans" }),
    "102.json": session(102),
    "103.json": session(103, { name: "a session whose process has gone" }),
    "104.json": "{ not json",
    "105.json": { pid: 105 }, // no sessionId
    "106.json": session(106, { name: "  ", statusUpdatedAt: undefined }),
    "101.abcdef.key": "secret key material",
    "notes.txt": "ignored",
  });
  try {
    const found = await discoverClaudeCode({ home, isAlive: (pid) => pid !== 103, checkProcess: async () => true });
    assert.equal(found.name, "Claude Code");
    assert.equal(found.source, "claude-code");
    assert.equal(found.status, "running");
    assert.equal(found.version, "2.1.325");
    assert.equal(found.currentTask, "Working on 1 assignment.");
    assert.deepEqual(found.assignments.map((a) => [a.id, a.title, a.status]), [
      ["ses-106", "Untitled session", "idle"],
      ["ses-102", "job 102", "idle"],
      ["ses-101", "switchboard build plans", "busy"],
    ]);
    assert.deepEqual(found.assignments[2], { id: "ses-101", title: "switchboard build plans", status: "busy", startedAt: 1101, updatedAt: 4101, where: "/home/u/project-101" });
    // Nothing from the .key file is ever read.
    assert.ok(!JSON.stringify(found).includes("secret"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a reused pid does not revive a dead session, and no Claude Code means nothing reported", async () => {
  const home = await fakeHome({ "201.json": session(201, { procStart: "999" }) });
  const bare = await fakeHome(null);
  try {
    const reused = await discoverClaudeCode({ home, isAlive: () => true, checkProcess: async (pid, start) => start !== "999" });
    assert.deepEqual(reused.assignments, []);
    assert.equal(reused.currentTask, null);
    assert.equal(await discoverClaudeCode({ home: bare }), null);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(bare, { recursive: true, force: true });
  }
});

// A fake systemctl: answers list-units and show from a table of units.
function systemctl(units) {
  const calls = [];
  const run = async (argv) => {
    calls.push(argv.join(" "));
    const user = argv.includes("--user");
    const mine = units.filter((u) => Boolean(u.user) === user);
    if (argv.includes("list-units")) {
      return { ok: true, output: mine.map((u) => `${u.id} loaded ${u.state} running ${u.desc}`).join("\n") };
    }
    const asked = argv.filter((a) => a.endsWith(".service"));
    const blocks = mine.filter((u) => asked.includes(u.id))
      .map((u) => `Id=${u.id}\nDescription=${u.desc}\nActiveState=${u.state}\nFragmentPath=${u.path}`);
    return { ok: true, output: blocks.join("\n\n") };
  };
  return { run, calls };
}

test("systemd discovery keeps services a person installed and leaves the OS's alone", async () => {
  const { run, calls } = systemctl([
    { user: true, id: "filekeeper-bot.service", state: "active", desc: "Filekeeper agent", path: "/home/u/.config/systemd/user/filekeeper-bot.service" },
    { user: true, id: "notes-sync.service", state: "failed", desc: "notes-sync.service", path: "/home/u/.config/systemd/user/notes-sync.service" },
    { user: true, id: "pipewire.service", state: "active", desc: "PipeWire", path: "/usr/lib/systemd/user/pipewire.service" },
    { user: true, id: "switchboard-floor.service", state: "active", desc: "Switchboard floor service", path: "/home/u/.config/systemd/user/switchboard-floor.service" },
    { user: true, id: "sweatshop-reporter.service", state: "active", desc: "Sweat Shop reporter", path: "/home/u/.config/systemd/user/sweatshop-reporter.service" },
    { user: true, id: "configured-bot.service", state: "active", desc: "In the config already", path: "/home/u/.config/systemd/user/configured-bot.service" },
    { user: false, id: "ollama.service", state: "active", desc: "Ollama Service", path: "/etc/systemd/system/ollama.service" },
    { user: false, id: "ssh.service", state: "active", desc: "OpenBSD Secure Shell server", path: "/usr/lib/systemd/system/ssh.service" },
    { user: false, id: "evil;rm -rf.service", state: "active", desc: "bad name", path: "/etc/systemd/system/x.service" },
  ]);
  const found = await discoverSystemd({ home: "/home/u", run, skipUnits: ["configured-bot"] });
  assert.deepEqual(found.map((u) => [u.name, u.status, u.detail]), [
    ["filekeeper-bot", "running", "Filekeeper agent · service for this user"],
    ["notes-sync", "stopped", "service for this user"],
    ["ollama", "running", "Ollama Service · service for the whole machine"],
  ]);
  assert.ok(found.every((u) => u.source === "systemd"));
  // Unit names are passed as separate arguments, and odd ones never reach systemctl.
  assert.ok(calls.every((c) => !c.includes("evil")));
});

test("a service a timer starts is reported with its next and last run", async () => {
  const next = 1795176000000;
  const last = 1795164661741;
  const run = async (argv) => {
    const user = argv.includes("--user");
    if (argv.includes("list-timers")) {
      return { ok: true, output: JSON.stringify(user ? [] : [
        { next: next * 1000, left: next * 1000, last: last * 1000, passed: 1, unit: "mell0z-core.timer", activates: "mell0z-core.service" },
        { next: 0, left: 0, last: 0, passed: 0, unit: "odd.timer", activates: "not a unit name" },
      ]) };
    }
    if (user) return { ok: true, output: "" };
    if (argv.includes("list-units")) return { ok: true, output: "mell0z-core.service loaded inactive dead Mell0Z core\nollama.service loaded active running Ollama" };
    return { ok: true, output: "Id=mell0z-core.service\nDescription=Mell0Z core\nActiveState=inactive\nFragmentPath=/etc/systemd/system/mell0z-core.service\n\nId=ollama.service\nDescription=Ollama\nActiveState=active\nFragmentPath=/etc/systemd/system/ollama.service" };
  };
  const found = await discoverSystemd({ home: "/home/u", run });
  const core = found.find((u) => u.name === "mell0z-core");
  assert.deepEqual(core.schedule, { next, last, timer: "mell0z-core.timer" });
  assert.equal(core.status, "stopped");
  assert.equal(found.find((u) => u.name === "ollama").schedule, null);
  // A systemd too old for JSON timers just reports no schedule.
  const old = async (argv) => (argv.includes("list-timers") ? { ok: false, output: "unknown option" } : run(argv));
  assert.equal((await discoverSystemd({ home: "/home/u", run: old })).find((u) => u.name === "mell0z-core").schedule, null);
});

test("no systemd, or a systemctl that fails, finds nothing and does not throw", async () => {
  assert.deepEqual(await discoverSystemd({ home: "/home/u", run: async () => ({ ok: false, output: "command not found: systemctl" }) }), []);
  assert.deepEqual(await discoverSystemd({ home: "/home/u", run: async () => ({ ok: true, output: "" }) }), []);
});

test("a floor needs no agents in its config, and a configured agent wins over a discovered one", async () => {
  const base = { machine: "laptop", endpoint: "http://hub.example:7420/api/report" };
  const cfg = loadConfig(JSON.stringify(base), "/home/u");
  assert.deepEqual(cfg.discover, { claudeCode: true, claudeAgents: true, systemd: true });
  assert.deepEqual(cfg.agents, []);
  assert.throws(() => loadConfig(JSON.stringify({ ...base, discover: { claudeCode: false, claudeAgents: false, systemd: false } })), /at least one agent/);
  assert.throws(() => loadConfig(JSON.stringify({ ...base, agents: "claude" })), /list/);

  const claude = { name: "Claude Code", source: "claude-code", status: "running", assignments: [{ id: "s1", title: "t", status: "busy" }], logs: [] };
  const deps = { discoverClaudeCode: async ({ home }) => (home === "/home/u" ? claude : null), spawnImpl: () => { throw new Error("no systemctl here"); } };
  assert.deepEqual((await snapshot(cfg, deps)).map((a) => a.name), ["Claude Code"]);

  const placeholder = loadConfig(JSON.stringify({ ...base, agents: [{ name: "claude-code", status: "running" }] }), "/home/u");
  const agents = await snapshot(placeholder, deps);
  assert.deepEqual(agents.map((a) => [a.name, a.source]), [["claude-code", undefined]]);

  const broken = { ...deps, discoverClaudeCode: async () => { throw new Error("boom"); } };
  assert.deepEqual(await snapshot(cfg, broken), []);
});

async function agentsHome(files) {
  const home = await mkdtemp(join(tmpdir(), "switchboard-agents-"));
  const dir = join(home, ".claude", "agents");
  await mkdir(dir, { recursive: true });
  for (const [file, body] of Object.entries(files)) await writeFile(join(dir, file), body);
  return home;
}

test("each Claude Code subagent definition is reported as its own member of staff", async () => {
  const home = await agentsHome({
    "lab-ops.md": "---\nname: lab-ops\ndescription: Use for the lab Pis — health checks.\ntools: Read, Bash\n---\n\nSECRET PROMPT BODY\n",
    "builder-bot.agent.md": "---\ndescription: \"Quoted: general builds\"\ntools: Read # a comment\n---\nbody\n",
    "folded.md": "---\nname: folded\ndescription: >\n  first line\n  second line\n---\n",
    "z-dupe.md": "---\nname: LAB-OPS\n---\n", // same name as lab-ops.md, read after it: dropped
    "no-front-matter.md": "just text",
    ".hidden.md": "---\nname: hidden\n---\n",
    "notes.txt": "---\nname: txt\n---\n",
  });
  await mkdir(join(home, ".claude", "agents", "dir.md"));
  try {
    const found = await discoverClaudeAgents({ home });
    assert.deepEqual(found.map((a) => [a.name, a.source, a.status, a.detail]), [
      ["builder-bot", "claude-agent", "running", "Quoted: general builds"],
      ["folded", "claude-agent", "running", "first line second line"],
      ["lab-ops", "claude-agent", "running", "Use for the lab Pis — health checks."],
    ]);
    assert.deepEqual(found[0].assignments, []);
    // The prompt below the front matter is never read into the report.
    assert.ok(!JSON.stringify(found).includes("SECRET"));
    assert.deepEqual(await discoverClaudeAgents({ home: join(home, "nowhere") }), []);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("front matter parsing tolerates CRLF and rejects files without it", () => {
  assert.deepEqual(subagentFrontMatter("---\r\nname: a\r\ndescription: 'b'\r\n---\r\n"), { name: "a", description: "b" });
  assert.equal(subagentFrontMatter("name: a\n"), null);
  assert.deepEqual(subagentFrontMatter("---\nname:\n---\n"), {});
});

test("subagents are reported next to Claude Code, and turning them off stops it", async () => {
  const base = { machine: "hq", endpoint: "http://hub.example:7420/api/report" };
  const sub = { name: "lab-ops", source: "claude-agent", status: "running", detail: "d", assignments: [], logs: [] };
  const deps = {
    discoverClaudeCode: async () => ({ name: "Claude Code", source: "claude-code", status: "running", assignments: [], logs: [] }),
    discoverClaudeAgents: async () => [sub],
    spawnImpl: () => { throw new Error("no systemctl here"); },
  };
  const on = await snapshot(loadConfig(JSON.stringify(base), "/home/u"), deps);
  assert.deepEqual(on.map((a) => [a.name, a.source, a.can]), [["Claude Code", "claude-code", []], ["lab-ops", "claude-agent", []]]);
  const off = await snapshot(loadConfig(JSON.stringify({ ...base, discover: { claudeAgents: false } }), "/home/u"), deps);
  assert.deepEqual(off.map((a) => a.name), ["Claude Code"]);
  const broken = await snapshot(loadConfig(JSON.stringify(base), "/home/u"), { ...deps, discoverClaudeAgents: async () => { throw new Error("boom"); } });
  assert.deepEqual(broken.map((a) => a.name), ["Claude Code"]);
});

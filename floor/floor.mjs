#!/usr/bin/env node
// Switchboard floor service. Runs on each machine at a site and checks in to the
// hub. Started from the Sweat Shop lab reporter; the wire protocol is the same.
// No dependencies. One long-running process, one systemd user service.
//
// Every interval it POSTs the hub's /api/report (config "endpoint") with the
// machine bearer token. The response is the command queue for this machine.
// Acks and results go back on the same path.
//
// Commands are executed from local config (systemd, pm2, an argv hook, or a
// stateless model endpoint).
// The hub never chooses the shell command. Direct messages are stdin to a
// hook, or a JSON POST to messageUrl. They are not interpolated into a shell.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { discoverClaudeAgents, discoverClaudeCode, discoverSystemd } from "./discover.mjs";
import { executeModel, modelConfig } from "./model.mjs";

const UNIT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9@:._-]{0,63}$/;

export function expandHome(p, home = process.env.HOME || "") {
  if (!p) return p;
  if (p === "~") return home;
  if (p.startsWith("~/")) return home + p.slice(1);
  return p;
}

function cleanEndpoint(v) {
  if (typeof v !== "string" || !v) throw new Error("endpoint is required: the hub's /api/report URL");
  let u;
  try {
    u = new URL(v);
  } catch {
    throw new Error("endpoint is not a URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("endpoint must be http or https");
  return u.toString();
}

function cleanHook(v, label) {
  if (v == null) return null;
  if (!Array.isArray(v) || !v.length || v.some((x) => typeof x !== "string" || !x)) {
    throw new Error(`${label} must be an argv array of strings`);
  }
  return v.slice();
}

export function loadConfig(text, home = process.env.HOME || "") {
  const raw = JSON.parse(text);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("config must be an object");
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(raw.machine || "")) throw new Error("machine id missing or invalid");
  if (raw.agents != null && !Array.isArray(raw.agents)) throw new Error("agents must be a list");
  const listed = raw.agents || [];
  // Discovery is on unless the config turns it off.
  const discover = {
    claudeCode: raw.discover?.claudeCode !== false,
    claudeAgents: raw.discover?.claudeAgents !== false,
    systemd: raw.discover?.systemd !== false,
  };
  if (!listed.length && !discover.claudeCode && !discover.claudeAgents && !discover.systemd) {
    throw new Error("config needs at least one agent, or discovery left on");
  }
  const interval = raw.intervalSec == null ? 15 : Number(raw.intervalSec);
  if (!Number.isFinite(interval)) throw new Error("intervalSec must be a number");
  const agents = listed.map((a, i) => {
    if (!a || typeof a !== "object" || typeof a.name !== "string" || !a.name.trim()) {
      throw new Error(`agents[${i}].name is required`);
    }
    const unit = a.unit == null ? null : String(a.unit);
    const pm2 = a.pm2 == null ? null : String(a.pm2);
    const journal = a.journal == null ? null : String(a.journal);
    if (unit && !UNIT_NAME.test(unit)) throw new Error(`agents[${i}].unit has unexpected characters`);
    if (pm2 && !UNIT_NAME.test(pm2)) throw new Error(`agents[${i}].pm2 has unexpected characters`);
    if (journal && !UNIT_NAME.test(journal)) throw new Error(`agents[${i}].journal has unexpected characters`);
    const model = a.model == null ? null : modelConfig(a.model, `agents[${i}].model`, (p) => expandHome(p, home));
    if (model && (a.messageUrl || a.hooks?.direct || unit || pm2 || a.hooks?.stop || a.hooks?.restart)) {
      throw new Error(`agents[${i}].model cannot be combined with command hooks, messageUrl, unit, or pm2`);
    }
    return {
      name: a.name.trim(),
      model,
      playgroundUrl: typeof a.playgroundUrl === "string" ? a.playgroundUrl : null,
      messageUrl: typeof a.messageUrl === "string" ? a.messageUrl : null,
      version: typeof a.version === "string" ? a.version : null,
      package: a.package ? expandHome(String(a.package), home) : null,
      unit,
      pm2,
      journal,
      logFile: a.logFile ? expandHome(String(a.logFile), home) : null,
      status: typeof a.status === "string" ? a.status : null,
      hooks: {
        stop: cleanHook(a.hooks?.stop, `agents[${i}].hooks.stop`),
        restart: cleanHook(a.hooks?.restart, `agents[${i}].hooks.restart`),
        direct: cleanHook(a.hooks?.direct, `agents[${i}].hooks.direct`),
      },
    };
  });
  return {
    machine: raw.machine,
    home,
    discover,
    endpoint: cleanEndpoint(raw.endpoint),
    intervalSec: Math.min(120, Math.max(5, interval)),
    token: typeof raw.token === "string" ? raw.token.trim() : null,
    tokenFile: raw.tokenFile ? expandHome(String(raw.tokenFile), home) : null,
    stateFile: expandHome(raw.stateFile || "~/.local/state/switchboard/floor.json", home),
    proposalsDir: raw.proposalsDir ? expandHome(String(raw.proposalsDir), home) : null,
    answersDir: raw.answersDir ? expandHome(String(raw.answersDir), home) : null,
    outboxDir: raw.outboxDir ? expandHome(String(raw.outboxDir), home) : null,
    reportsDir: raw.reportsDir ? expandHome(String(raw.reportsDir), home) : null,
    agents,
  };
}

export function runCaptured(argv, { input = "", timeoutMs = 20_000, maxBytes = 4000, spawnImpl = spawn, env } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    // Declared before finish can run: a spawn that throws finishes before any timer is set.
    let timer = null;
    const finish = (row) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(row);
    };
    let child;
    try {
      child = spawnImpl(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "pipe"], ...(env && { env: { ...process.env, ...env } }) });
    } catch (err) {
      finish({ ok: false, output: String(err?.message || err) });
      return;
    }
    let out = "";
    let timed = false;
    const take = (buf) => {
      if (out.length >= maxBytes) return;
      out += buf.toString();
      if (out.length > maxBytes) out = out.slice(0, maxBytes);
    };
    timer = setTimeout(() => {
      timed = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    child.on("error", (err) => {
      const missing = err?.code === "ENOENT";
      finish({ ok: false, output: missing ? `command not found: ${argv[0]}` : String(err.message || err) });
    });
    child.on("close", (code) => {
      const output = out.trim().slice(0, maxBytes);
      if (timed) finish({ ok: false, output: output || "timed out" });
      else finish({ ok: code === 0, output: output || (code === 0 ? "ok" : `exit ${code}`) });
    });
    if (input) child.stdin?.write(input);
    child.stdin?.end();
  });
}

async function postMessage(url, message, fetchImpl) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message }),
    signal: AbortSignal.timeout(25_000),
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!res.ok || body?.ok === false) {
    const detail = body?.message || body?.error || text || `HTTP ${res.status}`;
    return { ok: false, output: String(detail).slice(0, 2000) };
  }
  return { ok: true, output: body?.sessionId ? `session ${body.sessionId}` : "accepted" };
}

export async function executeCommand(cmd, agent, deps = {}) {
  const action = cmd.action === "broadcast" ? "direct" : cmd.action;
  const spawnImpl = deps.spawnImpl || spawn;
  const fetchImpl = deps.fetchImpl || fetch;
  if (action === "direct") {
    if (agent.model) {
      if (cmd.conversation) return { ok: false, output: "Stateless model staff cannot participate in conversations." };
      return executeModel(agent.model, cmd.message || "", fetchImpl);
    }
    if (agent.hooks?.direct) {
      // The hook names its answer file after the command id; a conversation
      // message is "1", the first one after Start fresh is "fresh".
      const env = { SWITCHBOARD_COMMAND_ID: cmd.id };
      if (cmd.conversation === "message" || cmd.conversation === "followup") env.SWITCHBOARD_CONVERSATION = "1";
      else if (cmd.conversation === "fresh") env.SWITCHBOARD_CONVERSATION = "fresh";
      return runCaptured(agent.hooks.direct, { input: cmd.message || "", timeoutMs: 25_000, spawnImpl, env });
    }
    if (agent.messageUrl) return postMessage(agent.messageUrl, cmd.message || "", fetchImpl);
    return { ok: false, output: "no direct hook or messageUrl" };
  }
  if (action === "stop" || action === "restart") {
    const hook = agent.hooks?.[action];
    if (hook) return runCaptured(hook, { timeoutMs: 25_000, spawnImpl });
    if (agent.unit) return runCaptured(["systemctl", "--user", action, agent.unit], { timeoutMs: 25_000, spawnImpl });
    if (agent.pm2) {
      const verb = action === "restart" ? "restart" : "stop";
      return runCaptured(["pm2", verb, agent.pm2], { timeoutMs: 25_000, spawnImpl });
    }
    return { ok: false, output: `no ${action} hook` };
  }
  return { ok: false, output: `unknown action ${cmd.action}` };
}

async function reportedStatus(agent, deps) {
  const spawnImpl = deps.spawnImpl || spawn;
  try {
    if (agent.unit) {
      const r = await runCaptured(["systemctl", "--user", "is-active", agent.unit], { timeoutMs: 5_000, spawnImpl });
      const s = r.output.split("\n").pop()?.trim();
      if (s === "active") return "running";
      if (s === "inactive" || s === "failed" || s === "deactivating") return "stopped";
      return "unknown";
    }
    if (agent.pm2) {
      const r = await runCaptured(["pm2", "jlist"], { timeoutMs: 8_000, maxBytes: 200_000, spawnImpl });
      if (!r.ok) return "unknown";
      const list = JSON.parse(r.output);
      const row = Array.isArray(list) ? list.find((p) => p?.name === agent.pm2) : null;
      const st = row?.pm2_env?.status;
      if (st === "online") return "running";
      if (st === "stopped" || st === "stopping" || st === "errored") return "stopped";
      return "unknown";
    }
  } catch {
    return "unknown";
  }
  if (agent.status === "running" || agent.status === "stopped") return agent.status;
  return "unknown";
}

// Enough lines for the Staff page to follow a whole run live.
const LOG_LINES = 60;

async function recentLogs(agent, deps) {
  const spawnImpl = deps.spawnImpl || spawn;
  try {
    if (agent.logFile) {
      const text = await readFile(agent.logFile, "utf8");
      return text.split(/\r?\n/).map((l) => l.slice(0, 240)).filter(Boolean).slice(-LOG_LINES);
    }
    if (agent.journal && UNIT_NAME.test(agent.journal)) {
      const r = await runCaptured(
        ["journalctl", "--user", "-u", agent.journal, "-n", String(LOG_LINES), "-o", "cat", "--no-pager"],
        { timeoutMs: 5_000, maxBytes: 24_000, spawnImpl },
      );
      if (!r.output) return [];
      return r.output.split("\n").map((l) => l.slice(0, 240)).filter(Boolean).slice(-LOG_LINES);
    }
  } catch {
    return [];
  }
  return [];
}

async function readVersion(agent) {
  if (agent.version) return agent.version.slice(0, 40);
  if (!agent.package) return null;
  try {
    const pkg = JSON.parse(await readFile(agent.package, "utf8"));
    return typeof pkg.version === "string" ? pkg.version.slice(0, 40) : null;
  } catch {
    return null;
  }
}

// Which actions this floor can carry out for an agent. Mirrors executeCommand.
export function capabilities(agent) {
  const can = [];
  if (agent.model || agent.hooks?.direct || agent.messageUrl) can.push("direct");
  for (const action of ["stop", "restart"]) {
    if (agent.hooks?.[action] || agent.unit || agent.pm2) can.push(action);
  }
  return can;
}

export async function snapshot(cfg, deps = {}) {
  const agents = [];
  for (const agent of cfg.agents) {
    agents.push({
      name: agent.name,
      status: agent.model ? "running" : await reportedStatus(agent, deps),
      version: await readVersion(agent),
      playgroundUrl: agent.playgroundUrl,
      logs: await recentLogs(agent, deps),
      can: capabilities(agent),
      ...(agent.model && { detail: "Stateless text responses only; no tools, conversation history, or delegation." }),
      // A run of this agent ends with an answer file in answersDir.
      ...(cfg.answersDir && agent.hooks?.direct && { answers: true }),
    });
  }
  // An agent written in the config wins over a discovered one of the same name.
  const taken = new Set(agents.map((a) => slug(a.name)));
  for (const found of await discovered(cfg, deps)) {
    if (taken.has(slug(found.name))) continue;
    taken.add(slug(found.name));
    // Discovered things are reported, not controlled.
    agents.push({ ...found, can: [] });
  }
  return agents;
}

const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

async function discovered(cfg, deps) {
  const out = [];
  if (cfg.discover?.claudeCode) {
    try {
      const claude = await (deps.discoverClaudeCode || discoverClaudeCode)({ home: cfg.home });
      if (claude) out.push(claude);
    } catch (err) {
      console.error(`claude code discovery failed: ${err.message}`);
    }
  }
  if (cfg.discover?.claudeAgents) {
    try {
      out.push(...(await (deps.discoverClaudeAgents || discoverClaudeAgents)({ home: cfg.home })));
    } catch (err) {
      console.error(`claude subagent discovery failed: ${err.message}`);
    }
  }
  if (cfg.discover?.systemd) {
    try {
      const run = (argv, opts) => runCaptured(argv, { timeoutMs: 8_000, ...opts, spawnImpl: deps.spawnImpl || spawn });
      const skipUnits = cfg.agents.flatMap((a) => [a.unit, a.journal]).filter(Boolean);
      out.push(...(await discoverSystemd({ home: cfg.home, run, skipUnits })));
    } catch (err) {
      console.error(`systemd discovery failed: ${err.message}`);
    }
  }
  return out;
}

export function findAgent(cfg, cmd) {
  return cfg.agents.find((a) => a.name === cmd.agent) || null;
}

// Action proposals: <name>.md files in proposalsDir. <name>.STATUS.md beside
// one is a note on how it went; <name>.DECISION.md is the owner's decision,
// written here from the hub. The hub takes 64 KB a request, so a long file is cut.
const PROPOSAL_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}\.md$/;
const SIDECAR = /\.(STATUS|DECISION)\.md$/;
const MAX_PROPOSAL = 40 * 1024;

export async function readProposals(dir) {
  const names = (await readdir(dir)).filter((f) => PROPOSAL_FILE.test(f) && !SIDECAR.test(f)).sort();
  const out = [];
  for (const file of names.slice(0, 200)) {
    let body = await readFile(join(dir, file), "utf8");
    if (body.length > MAX_PROPOSAL) body = `${body.slice(0, MAX_PROPOSAL)}\n\n… (cut short here; the full file is ${join(dir, file)})`;
    const status = await readFile(join(dir, file.replace(/\.md$/, ".STATUS.md")), "utf8").catch(() => "");
    const sha = createHash("sha256").update(`${body}\0${status}`).digest("hex");
    out.push({ file, sha, body, status });
  }
  return out;
}

// The hub takes 64 KB a request, so run answers and report bodies, which go in
// requests of their own, are cut at 20 KB.
const MAX_TEXT = 20 * 1024;
// Control characters other than newline and tab. The hub removes them anyway,
// and in JSON each is six bytes, so they go before the text is cut.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
// What one request with a single answer or report body may come to.
const BODY_MAX = 60 * 1024;

// The front of a string that is at most `max` bytes of UTF-8, cut between characters.
function frontBytes(s, max) {
  const buf = Buffer.from(s);
  if (buf.length <= max) return s;
  let end = Math.max(0, max);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

// A file's text without control characters, at most MAX_TEXT bytes.
function cutText(buf) {
  const s = buf.toString("utf8").replace(CONTROL, "");
  const front = frontBytes(s, MAX_TEXT);
  return front === s ? s : `${front}\n\n… (cut short at 20 KB)`;
}

// build(text) as a request body, its text cut further if the JSON would be
// over `limit` (quotes and backslashes take two bytes each): the front of the
// text is kept in the proportion that fits, less each pass until it does.
export function fitBody(text, build, limit = BODY_MAX) {
  const NOTE = "\n\n… (cut short to fit)";
  const bytes = (v) => Buffer.byteLength(JSON.stringify(v));
  let body = build(text);
  if (bytes(body) <= limit) return body;
  const room = limit - bytes(build("")) - bytes(NOTE);
  let keep = Buffer.byteLength(text);
  let front = text;
  while (keep > 0 && bytes(body) > limit) {
    keep = Math.min(keep - 1, Math.floor((keep * room) / Math.max(1, bytes(front))));
    front = keep > 0 ? frontBytes(text, keep) : "";
    body = build(front ? `${front}${NOTE}` : "");
  }
  return body;
}

// Run answers: <command id>.md files in answersDir, written by the direct hook
// when a run ends. Each goes in a request of its own, like a proposal body, so
// one big answer cannot push a report past the hub's 64 KB limit; its file is
// renamed <command id>.md.sent only once the hub has taken it.
const ANSWER_FILE = /^cmd_[A-Za-z0-9-]{1,80}\.md$/;

// Only regular files are read from the answers, outbox and reports folders:
// reading a FIFO would never finish (and stop the heartbeat), and a link may
// lead anywhere.
// Its stats if it is one, else null.
async function regularFile(path) {
  const st = await lstat(path);
  return st.isFile() ? st : null;
}

async function syncAnswers(cfg, token, fetchImpl) {
  let names;
  try {
    names = (await readdir(cfg.answersDir)).filter((f) => ANSWER_FILE.test(f)).sort();
  } catch (err) {
    console.error(`answers folder unreadable: ${err.message}`);
    return;
  }
  for (const file of names) {
    const id = file.slice(0, -3);
    try {
      if (!(await regularFile(join(cfg.answersDir, file)))) continue;
      const text = cutText(await readFile(join(cfg.answersDir, file)));
      await postReport(cfg.endpoint, token, fitBody(text, (t) => ({ answers: [{ id, text: t }] })), fetchImpl);
      await rename(join(cfg.answersDir, file), join(cfg.answersDir, `${file}.sent`));
    } catch (err) {
      console.error(`answer ${id} failed: ${err.message}`);
    }
  }
}

// The outbox and the reports ride in the heartbeat as lists. The hub refuses a
// body over 64 KB and the rest of the heartbeat (agent logs, proposals) has no
// bound of its own, so tick() builds that first and gives these two what is
// left under BODY_TARGET, outbox first, each also held to its own cap. Report
// bodies do not ride there: a report's text goes in a request of its own, and
// only when the hub asks for it.
const BODY_TARGET = 56 * 1024;

// Strings go out cut to `max` characters, never between the halves of a pair.
function clip(v, max) {
  if (typeof v !== "string") return null;
  if (v.length <= max) return v;
  const last = v.charCodeAt(max - 1);
  return v.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

// The front of `list` that serialises to at most `maxBytes`.
function withinBytes(list, maxBytes) {
  const out = [];
  let used = 2;
  for (const item of list) {
    used += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (used > maxBytes) break;
    out.push(item);
  }
  return out;
}

// Outbox: the lead's delegation orders, one small <name>.json each in outboxDir.
// They go in the report, oldest first, and a file is renamed <name>.json.<result>
// only when the hub's reply names it with a result. A refusal or expiry also
// leaves its reason in <name>.json.reason for the lead to read.
const OUTBOX_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.json$/;
const OUTBOX_RESULTS = new Set(["sent", "refused", "expired"]);
const OUTBOX_PER_REPORT = 20;
// Room for one entry of the longest text, which in CJK is about 16 KB.
const OUTBOX_BYTES = 24 * 1024;

function orderEntry(file, mtime, text) {
  let o;
  try {
    o = JSON.parse(text);
  } catch {
    o = null;
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return { file, error: "bad_json", mtime };
  // command: the work order whose run wrote the file (the hook's
  // SWITCHBOARD_COMMAND_ID), so the hub can tie it to that reply. Not a
  // string, it goes as null and the hub refuses the file.
  return {
    file, to: clip(o.to, 200), text: clip(o.text, 4000), why: clip(o.why, 1000), mtime,
    ...(o.command !== undefined && { command: clip(o.command, 100) }),
  };
}

async function readOutbox(dir) {
  const found = [];
  for (const file of (await readdir(dir)).filter((f) => OUTBOX_FILE.test(f))) {
    try {
      const st = await regularFile(join(dir, file));
      if (st) found.push({ file, mtime: Math.floor(st.mtimeMs) });
    } catch (err) {
      console.error(`outbox file ${file} unreadable: ${err.message}`);
    }
  }
  found.sort((a, b) => a.mtime - b.mtime || (a.file < b.file ? -1 : 1));
  const out = [];
  for (const { file, mtime } of found.slice(0, OUTBOX_PER_REPORT)) {
    try {
      out.push(orderEntry(file, mtime, await readFile(join(dir, file), "utf8")));
    } catch (err) {
      console.error(`outbox file ${file} unreadable: ${err.message}`);
    }
  }
  return out;
}

// Only files that went in this report can be renamed, whatever the reply names.
async function syncOutbox(cfg, listed, results) {
  const sent = new Set(listed.map((o) => o.file));
  for (const r of Array.isArray(results) ? results : []) {
    if (!sent.has(r?.file) || !OUTBOX_RESULTS.has(r.result)) continue;
    const path = join(cfg.outboxDir, r.file);
    try {
      if (r.result !== "sent") {
        const reason = clip(String(r.reason ?? "").replace(/\s+/g, " ").trim(), 500) || r.result;
        await writeFile(`${path}.reason`, `${reason}\n`);
      }
      await rename(path, `${path}.${r.result}`);
    } catch (err) {
      console.error(`outbox ${r.file} not renamed: ${err.message}`);
    }
  }
}

// Reports: <staff>/<date>-<topic>.md in reportsDir, one subfolder per member of
// staff. The report lists the 200 newest; the hub names the ones it wants the
// text of, and each goes in a request of its own, like a proposal body.
const STAFF_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REPORT_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}\.md$/;
const REPORTS_LISTED = 200;
const REPORTS_BYTES = 32 * 1024;

async function readReports(dir) {
  const found = [];
  for (const staff of (await readdir(dir)).filter((f) => STAFF_NAME.test(f))) {
    let files;
    try {
      files = (await readdir(join(dir, staff))).filter((f) => REPORT_FILE.test(f));
    } catch (err) {
      if (err.code !== "ENOTDIR") console.error(`reports folder ${staff} unreadable: ${err.message}`);
      continue;
    }
    for (const file of files) {
      try {
        const st = await regularFile(join(dir, staff, file));
        if (st) found.push({ staff, file, mtime: Math.floor(st.mtimeMs) });
      } catch (err) {
        console.error(`report ${staff}/${file} unreadable: ${err.message}`);
      }
    }
  }
  found.sort((a, b) => b.mtime - a.mtime || (`${a.staff}/${a.file}` < `${b.staff}/${b.file}` ? -1 : 1));
  const out = [];
  for (const { staff, file, mtime } of found.slice(0, REPORTS_LISTED)) {
    try {
      const buf = await readFile(join(dir, staff, file));
      const text = cutText(buf);
      const title = clip(/^#{1,6}[ \t]+(.*\S)/m.exec(text)?.[1] ?? file.replace(/\.md$/, ""), 160);
      out.push({ staff, file, title, mtime, sha: createHash("sha256").update(buf).digest("hex"), text });
    } catch (err) {
      console.error(`report ${staff}/${file} unreadable: ${err.message}`);
    }
  }
  return out;
}

// The list may not hold every report. state.reports remembers, by
// "<staff>/<file>", the sha the hub has and the tick it was last offered at;
// state.reportTick counts ticks. Reports the hub lacks, or has an older
// version of, are offered first (newest first); then the ones it has, those
// offered longest ago first, so across ticks every one is offered in turn.
const reportKey = (r) => `${r.staff}/${r.file}`;

function reportOrder(reports, known) {
  const has = (r) => known[reportKey(r)]?.sha === r.sha;
  const fresh = reports.filter((r) => !has(r));
  const held = reports.filter(has).sort((a, b) => known[reportKey(a)].at - known[reportKey(b)].at);
  return [...fresh, ...held];
}

// `offered` is what the report listed; the hub can only ask for those. Every
// one it did not ask for, or whose text went, it now has.
async function syncReports(cfg, token, offered, want, fetchImpl, state) {
  const tickNo = state.reportTick;
  const known = state.reports;
  const byName = new Map(offered.map((r) => [reportKey(r), r]));
  const wanted = new Set();
  for (const w of Array.isArray(want) ? want : []) {
    const key = `${w?.staff}/${w?.file}`;
    const r = byName.get(key);
    if (!r || wanted.has(key)) continue;
    wanted.add(key);
    try {
      await postReport(cfg.endpoint, token, fitBody(r.text, (text) => ({ reportBodies: [{ ...r, text }] })), fetchImpl);
      known[key] = { sha: r.sha, at: tickNo };
    } catch (err) {
      delete known[key];
      console.error(`report ${key} failed: ${err.message}`);
    }
  }
  for (const [key, r] of byName) if (!wanted.has(key)) known[key] = { sha: r.sha, at: tickNo };
}

export function decisionText(d) {
  const verb = d.decision === "approved" ? "Approved" : "Declined";
  const lines = [`# Decision: ${d.file}`, "", `${verb} by ${d.by} on ${new Date(d.at).toISOString()} (from the Staff page).`];
  if (d.note) lines.push("", `Note: ${d.note}`);
  // The SHA-256 of the proposal text the owner decided on. Anything acting on an
  // approval checks the file still hashes to this; an edited proposal does not.
  if (d.sha) lines.push("", `Text sha256: ${d.sha}`);
  return `${lines.join("\n")}\n`;
}

// After a report: send the proposals the hub asked for, one per request, and
// write each decision next to its proposal when it is new or changed.
async function syncProposals(cfg, token, list, reply, fetchImpl) {
  const byFile = new Map(list.map((p) => [p.file, p]));
  for (const file of Array.isArray(reply?.want) ? reply.want : []) {
    const p = byFile.get(file);
    if (p) await postReport(cfg.endpoint, token, { proposalBodies: [p] }, fetchImpl);
  }
  for (const d of Array.isArray(reply?.decisions) ? reply.decisions : []) {
    if (!byFile.has(d?.file)) continue;
    const path = join(cfg.proposalsDir, d.file.replace(/\.md$/, ".DECISION.md"));
    const want = decisionText(d);
    if ((await readFile(path, "utf8").catch(() => null)) !== want) await writeFile(path, want);
  }
}

export async function postReport(endpoint, token, body, fetchImpl = fetch) {
  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = {};
  }
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function saveState(cfg, state) {
  const file = cfg.stateFile;
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify({
    inflight: state.inflight, results: state.results, reports: state.reports ?? {}, reportTick: state.reportTick ?? 0,
  }), { mode: 0o600 });
  await rename(tmp, file);
}

export async function loadState(file) {
  try {
    const raw = JSON.parse(await readFile(file, "utf8"));
    const state = {
      inflight: raw?.inflight && typeof raw.inflight === "object" ? raw.inflight : {},
      results: raw?.results && typeof raw.results === "object" ? raw.results : {},
      reports: raw?.reports && typeof raw.reports === "object" && !Array.isArray(raw.reports) ? raw.reports : {},
      reportTick: Number.isSafeInteger(raw?.reportTick) ? raw.reportTick : 0,
    };
    for (const inf of Object.values(state.inflight)) delete inf.running;
    return state;
  } catch (err) {
    if (err?.code !== "ENOENT") console.error(`state file unreadable, starting fresh: ${err.message}`);
    return { inflight: {}, results: {}, reports: {}, reportTick: 0 };
  }
}

async function handle(cfg, token, state, cmd, deps, alreadyAcked) {
  if (state.results[cmd.id]) return;
  state.inflight[cmd.id] = { command: cmd, running: true };
  await saveState(cfg, state);
  if (!alreadyAcked) {
    try {
      await postReport(cfg.endpoint, token, { acks: [cmd.id] }, deps.fetchImpl || fetch);
    } catch (err) {
      delete state.inflight[cmd.id];
      await saveState(cfg, state);
      console.error(`ack failed for ${cmd.id}: ${err.message}`);
      return;
    }
  }
  const agent = findAgent(cfg, cmd);
  console.log(`${cmd.action} ${cmd.agent || cmd.agentId} (${cmd.id})`);
  const result = agent
    ? await executeCommand(cmd, agent, deps)
    : { ok: false, output: `agent ${cmd.agent || cmd.agentId} is not in this reporter config` };
  const row = { id: cmd.id, ok: result.ok === true, output: String(result.output || "").slice(0, 2000) };
  delete state.inflight[cmd.id];
  state.results[cmd.id] = row;
  await saveState(cfg, state);
  try {
    await postReport(cfg.endpoint, token, { results: [row] }, deps.fetchImpl || fetch);
    delete state.results[cmd.id];
    await saveState(cfg, state);
  } catch (err) {
    console.error(`result post failed for ${cmd.id}: ${err.message}`);
  }
}

export async function tick(cfg, token, state, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  for (const inf of Object.values({ ...state.inflight })) {
    if (!inf.running && inf.command) await handle(cfg, token, state, inf.command, deps, true);
  }
  const sent = Object.keys(state.results);
  let proposals = null;
  if (cfg.proposalsDir) {
    proposals = await readProposals(cfg.proposalsDir).catch((err) => {
      console.error(`proposals folder unreadable: ${err.message}`);
      return null;
    });
  }
  const outbox = cfg.outboxDir
    ? await readOutbox(cfg.outboxDir).catch((err) => {
      console.error(`outbox folder unreadable: ${err.message}`);
      return null;
    })
    : null;
  let reports = cfg.reportsDir
    ? await readReports(cfg.reportsDir).catch((err) => {
      console.error(`reports folder unreadable: ${err.message}`);
      return null;
    })
    : null;
  const rest = {
    agents: await snapshot(cfg, deps),
    results: Object.values(state.results),
    ...(proposals && { proposals: proposals.map(({ file, sha }) => ({ file, sha })) }),
  };
  // If the rest alone is over the target, neither list has room this tick.
  let room = BODY_TARGET - Buffer.byteLength(JSON.stringify(rest));
  const outboxSent = outbox ? withinBytes(outbox, Math.min(OUTBOX_BYTES, room)) : [];
  room -= Buffer.byteLength(JSON.stringify(outboxSent));
  if (reports) {
    state.reports ??= {};
    state.reportTick = (state.reportTick ?? 0) + 1;
    // Forget files no longer listed, then put the ones to offer first in front.
    const listed = new Set(reports.map(reportKey));
    for (const key of Object.keys(state.reports)) if (!listed.has(key)) delete state.reports[key];
    reports = reportOrder(reports, state.reports);
  }
  const reportList = reports && withinBytes(reports.map(({ text, ...meta }) => meta), Math.min(REPORTS_BYTES, room));
  // A list with no room is left out, not sent empty: [] would say the folder is empty.
  const reportsSent = reportList && (reportList.length || !reports.length) ? reportList : null;
  const data = await postReport(cfg.endpoint, token, {
    ...rest,
    ...(outboxSent.length && { outbox: outboxSent }),
    ...(reportsSent && { reports: reportsSent }),
  }, fetchImpl);
  for (const id of sent) delete state.results[id];
  await saveState(cfg, state);
  if (proposals) {
    await syncProposals(cfg, token, proposals, data.proposals, fetchImpl).catch((err) => console.error(`proposal sync failed: ${err.message}`));
  }
  if (cfg.answersDir) await syncAnswers(cfg, token, fetchImpl);
  if (outboxSent.length) await syncOutbox(cfg, outboxSent, data.outbox);
  // The list is a front part of `reports`, so its length says how many were offered.
  if (reportsSent) await syncReports(cfg, token, reports.slice(0, reportsSent.length), data.wantReports, fetchImpl, state);
  const commands = Array.isArray(data.commands) ? data.commands : [];
  for (const cmd of commands) {
    if (!cmd || typeof cmd.id !== "string") continue;
    if (state.results[cmd.id] || state.inflight[cmd.id]?.running) continue;
    await handle(cfg, token, state, cmd, deps, false);
  }
  await saveState(cfg, state);
  return data;
}

function parseArgs(argv) {
  const out = { config: null, print: false, once: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--print") out.print = true;
    else if (a === "--once") out.once = true;
    else if (a === "--config") out.config = argv[++i];
    else if (a === "--help" || a === "-h") out.help = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!out.config) out.config = expandHome("~/.config/switchboard/floor.json");
  return out;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function readToken(cfg) {
  let token = cfg.token || "";
  if (!token && cfg.tokenFile) token = (await readFile(cfg.tokenFile, "utf8")).trim();
  if (token.length < 24) throw new Error("bearer token missing or shorter than 24 characters (token or tokenFile)");
  return token;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("usage: floor.mjs --config floor.json [--once | --print]");
    return;
  }
  const cfg = loadConfig(await readFile(args.config, "utf8"));
  if (args.print) {
    console.log(JSON.stringify({ machine: cfg.machine, agents: await snapshot(cfg) }, null, 2));
    return;
  }
  const token = await readToken(cfg);
  const state = await loadState(cfg.stateFile);
  // Installed from the package, VERSION sits next to this folder. When an
  // update replaces it, exit so systemd starts the new version.
  const versionFile = new URL("../VERSION", import.meta.url);
  const startedOn = await readFile(versionFile, "utf8").catch(() => null);
  let stop = false;
  const halt = () => { stop = true; };
  process.on("SIGINT", halt);
  process.on("SIGTERM", halt);
  do {
    try {
      await tick(cfg, token, state);
    } catch (err) {
      console.error(`report failed: ${err.message}`);
    }
    if (args.once || stop) break;
    await sleep(cfg.intervalSec * 1000);
    if (startedOn !== null && (await readFile(versionFile, "utf8").catch(() => null)) !== startedOn) {
      console.log("updated on disk; restarting on the new version");
      break;
    }
  } while (!stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}

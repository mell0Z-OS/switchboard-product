// Discovery: find what is on this floor without hand-written config.
//
//  claudeCode  Claude Code keeps one small file per live session in
//              ~/.claude/sessions/<pid>.json. Each live session becomes an
//              assignment under one member of staff, "Claude Code". That file
//              layout is Claude Code's own and may change between versions, so
//              every field is optional here and a file that does not parse is
//              skipped, never fatal.
//
//  claudeAgents
//              Claude Code subagents defined for this user, one Markdown file
//              each in ~/.claude/agents/*.md with a YAML front matter (name,
//              description). They are staff on call: a session brings them in
//              when it needs them, so each is reported as its own member of
//              staff whether or not a session is open. Only the name and the
//              description are read; the prompt below the front matter is not.
//
//  systemd     Services a person installed (unit file under /etc/systemd/system
//              or ~/.config/systemd/user), as opposed to ones the OS ships.
//              Whether each is staff or equipment is not something a floor can
//              know; the owner decides on the hub's review step.
//
// Discovered things are reported, not controlled: the floor still only runs
// commands for agents written in its own config.

import { open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const MAX_ASSIGNMENTS = 20;
const MAX_UNITS = 25;
const UNIT = /^[a-zA-Z0-9][a-zA-Z0-9@:._-]{0,63}\.service$/;

// Units that are part of Adsumus or the lab reporter, never staff or equipment.
// wardroom-* are the same units from before the rename.
const OWN_UNITS = /^((adsumus|wardroom)-(hub|floor)|sweatshop-reporter)(@.*)?\.service$/;

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// On Linux, check the process is the one that wrote the file, not a later
// process that was handed the same pid.
async function sameProcess(pid, procStart) {
  if (!procStart) return true;
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[19] === String(procStart);
  } catch {
    return true; // no /proc (not Linux) or unreadable: the liveness check stands
  }
}

// One agent, or null when Claude Code is not installed for this user.
export async function discoverClaudeCode({ home, isAlive = alive, checkProcess = sameProcess } = {}) {
  const dir = join(home, ".claude", "sessions");
  let files;
  try {
    files = (await readdir(dir)).filter((f) => /^\d+\.json$/.test(f));
  } catch {
    return null;
  }
  const assignments = [];
  let version = null;
  for (const file of files) {
    let s;
    try {
      s = JSON.parse(await readFile(join(dir, file), "utf8"));
    } catch {
      continue;
    }
    if (!s || typeof s !== "object" || typeof s.sessionId !== "string") continue;
    const pid = Number(s.pid);
    if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid) || !(await checkProcess(pid, s.procStart))) continue;
    if (typeof s.version === "string") version = s.version;
    assignments.push({
      id: s.sessionId,
      title: typeof s.name === "string" && s.name.trim() ? s.name.trim() : "Untitled session",
      status: s.status === "busy" ? "busy" : "idle",
      startedAt: Number(s.startedAt) || null,
      updatedAt: Number(s.statusUpdatedAt) || Number(s.updatedAt) || null,
      where: typeof s.cwd === "string" ? s.cwd : null,
    });
  }
  assignments.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const busy = assignments.filter((a) => a.status === "busy").length;
  return {
    name: "Claude Code",
    source: "claude-code",
    status: "running",
    version,
    currentTask: busy ? `Working on ${busy} ${busy === 1 ? "assignment" : "assignments"}.` : null,
    assignments: assignments.slice(0, MAX_ASSIGNMENTS),
    logs: [],
  };
}

const MAX_SUBAGENTS = 25;
const MAX_AGENT_FILE = 64_000;
const CONTROL = /[\u0000-\u001f\u007f]/g;

// name and description from a subagent file's front matter, or null. Handles
// plain, quoted and folded (> or |) one-level values; anything else is skipped.
export function subagentFrontMatter(text) {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(text);
  if (!m) return null;
  const lines = m[1].split(/\r?\n/);
  const out = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = /^(name|description):[ \t]*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[2].trim();
    if (value === "" || /^[>|][+-]?$/.test(value)) {
      const parts = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) parts.push(lines[++i].trim());
      value = parts.join(" ");
    } else if (/^(["']).*\1$/.test(value)) {
      value = value.slice(1, -1);
    }
    value = value.replace(CONTROL, " ").trim();
    if (value) out[kv[1]] = value;
  }
  return out;
}

// One member of staff per subagent definition; [] when there are none.
export async function discoverClaudeAgents({ home } = {}) {
  const dir = join(home, ".claude", "agents");
  let files;
  try {
    files = (await readdir(dir, { withFileTypes: true }))
      .filter((d) => d.isFile() && /^[^.].*\.md$/.test(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
  const found = new Map();
  for (const file of files) {
    let text;
    try {
      const fh = await open(join(dir, file), "r");
      try {
        const buf = Buffer.alloc(MAX_AGENT_FILE);
        const { bytesRead } = await fh.read(buf, 0, MAX_AGENT_FILE, 0);
        text = buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        await fh.close();
      }
    } catch {
      continue;
    }
    const fm = subagentFrontMatter(text);
    if (!fm) continue;
    const name = (fm.name || file.replace(/(\.agent)?\.md$/, "")).slice(0, 64);
    const key = name.toLowerCase();
    if (!name || found.has(key)) continue;
    found.set(key, {
      name,
      source: "claude-agent",
      status: "running",
      version: null,
      currentTask: null,
      detail: fm.description ? fm.description.slice(0, 200) : null,
      assignments: [],
      logs: [],
    });
    if (found.size >= MAX_SUBAGENTS) break;
  }
  return [...found.values()];
}

// "a.service loaded active running Description…" lines -> unit names.
function unitNames(listing) {
  const names = [];
  for (const line of listing.split("\n")) {
    const name = line.trim().split(/\s+/)[0];
    if (name && UNIT.test(name) && !OWN_UNITS.test(name)) names.push(name);
  }
  return names;
}

// `systemctl show` prints Key=Value blocks separated by blank lines.
function showBlocks(text) {
  return text.split(/\n\s*\n/).map((block) => {
    const out = {};
    for (const line of block.split("\n")) {
      const i = line.indexOf("=");
      if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
    }
    return out;
  });
}

// Services a timer starts: service name -> { next, last } in epoch ms (null when none).
async function timers(run, scopeArgs) {
  const listed = await run(["systemctl", ...scopeArgs, "list-timers", "--all", "--output=json", "--no-pager"], { maxBytes: 128_000 });
  const out = new Map();
  if (!listed.ok) return out;
  let rows;
  try {
    rows = JSON.parse(listed.output);
  } catch {
    return out;
  }
  if (!Array.isArray(rows)) return out;
  const ms = (us) => (Number.isFinite(us) && us > 0 ? Math.round(us / 1000) : null);
  for (const t of rows) {
    if (typeof t?.activates !== "string" || !UNIT.test(t.activates)) continue;
    out.set(t.activates.replace(/\.service$/, ""), { next: ms(t.next), last: ms(t.last), timer: String(t.unit || "").slice(0, 64) });
  }
  return out;
}

async function scope(run, scopeArgs, roots, label) {
  const listed = await run(["systemctl", ...scopeArgs, "list-units", "--type=service", "--all", "--plain", "--no-legend", "--no-pager"], { maxBytes: 64_000 });
  if (!listed.ok) return [];
  const names = unitNames(listed.output);
  if (!names.length) return [];
  const scheduled = await timers(run, scopeArgs);
  const shown = await run(["systemctl", ...scopeArgs, "show", ...names, "-p", "Id,FragmentPath,Description,ActiveState"], { maxBytes: 128_000 });
  if (!shown.ok) return [];
  const found = [];
  for (const u of showBlocks(shown.output)) {
    if (!u.Id || !UNIT.test(u.Id) || !u.FragmentPath) continue;
    if (!roots.some((root) => u.FragmentPath.startsWith(root))) continue;
    const name = u.Id.replace(/\.service$/, "");
    const busy = u.ActiveState === "active" || u.ActiveState === "activating" || u.ActiveState === "reloading";
    found.push({
      name,
      source: "systemd",
      status: busy ? "running" : "stopped",
      detail: [u.Description && u.Description !== u.Id ? u.Description : null, label].filter(Boolean).join(" · "),
      schedule: scheduled.get(name) || null,
      logs: [],
    });
  }
  return found;
}

// run is floor.mjs's runCaptured: (argv, opts) -> { ok, output }.
export async function discoverSystemd({ home, run, skipUnits = [] }) {
  const skip = new Set(skipUnits.map((u) => u.replace(/\.service$/, "")));
  const found = [
    ...(await scope(run, ["--user"], [join(home, ".config/systemd/user") + "/"], "service for this user")),
    ...(await scope(run, [], ["/etc/systemd/system/"], "service for the whole machine")),
  ];
  const seen = new Set();
  return found
    .filter((u) => !skip.has(u.name) && !seen.has(u.name) && seen.add(u.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_UNITS);
}

// Agent registry: every machine's agents and the command queue.
//
// Ported from the lab's Durable Object (melltron-sweatshop src/registry.js).
// Behaviour is the same; storage is SQLite tables instead of one state blob.
// Callers have already authenticated the machine or the viewer.
//
// Presence is derived from lastSeen, not stored:
//   online   last heartbeat < 45s   (floor interval is 15s; three misses)
//   stale    < 3 min
//   offline  3 min or more
//
// Commands stay queued until the floor acks them, then acked until a result
// arrives. An ack with no result for 10 minutes becomes failed. A late result
// still closes the row. Delivery is at-least-once until ack; the floor dedupes.

import { randomUUID } from "node:crypto";
import { openDb, tx } from "./db.js";

export const ONLINE_MS = 45_000;
export const STALE_MS = 180_000;
export const ACK_TIMEOUT_MS = 600_000;
// Finished commands kept as history. Open commands are never trimmed.
export const MAX_FINISHED = 10_000;
const MAX_DELIVER = 8;
const MAX_AGENTS = 40;

const MACHINE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const ACTIONS = new Set(["stop", "restart", "direct", "broadcast"]);
const REPORTED = new Set(["running", "stopped", "unknown"]);

export function presence(lastSeen, now) {
  const age = now - lastSeen;
  if (age < ONLINE_MS) return "online";
  if (age < STALE_MS) return "stale";
  return "offline";
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;
const clip = (v, n) => (typeof v === "string" ? v.replace(CONTROL, "").trim().slice(0, n) : "");
const orNull = (v, n) => clip(v, n) || null;

function cleanName(v) {
  const s = clip(v, 64);
  if (!s || !/^[A-Za-z0-9]/.test(s)) return null;
  return s;
}

export function slug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

function cleanUrl(v) {
  if (typeof v !== "string" || v.length > 300) return null;
  try {
    const u = new URL(v);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.toString();
  } catch {
    return null;
  }
}

function cleanLogs(v) {
  if (!Array.isArray(v)) return [];
  const lines = [];
  for (const line of v) {
    if (typeof line !== "string") continue;
    const s = line.replace(CONTROL, "").slice(0, 240);
    if (s) lines.push(s);
  }
  return lines.slice(-30);
}

const SOURCES = new Set(["config", "systemd", "claude-code"]);
const MAX_ASSIGNMENTS = 20;
const stamp = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : null);

function cleanAssignments(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const raw of v.slice(0, MAX_ASSIGNMENTS)) {
    if (!raw || typeof raw !== "object") continue;
    const id = clip(raw.id, 80);
    const title = clip(raw.title, 120);
    if (!id || !title) continue;
    out.push({
      id,
      title,
      status: raw.status === "busy" ? "busy" : "idle",
      startedAt: stamp(raw.startedAt),
      updatedAt: stamp(raw.updatedAt),
      where: orNull(raw.where, 200),
    });
  }
  return out;
}

function normaliseAgent(raw, machine, now) {
  if (!raw || typeof raw !== "object") return null;
  const name = cleanName(raw.name);
  const idSlug = slug(name || "");
  if (!name || !idSlug) return null;
  return {
    id: `${machine}/${idSlug}`,
    machine,
    name,
    status: REPORTED.has(raw.status) ? raw.status : "unknown",
    lastSeen: now,
    version: orNull(raw.version, 40),
    playgroundUrl: cleanUrl(raw.playgroundUrl),
    currentTask: orNull(raw.currentTask, 200),
    logs: cleanLogs(raw.logs),
    source: SOURCES.has(raw.source) ? raw.source : "config",
    detail: orNull(raw.detail, 200),
    assignments: cleanAssignments(raw.assignments),
  };
}

function publicAgent(row, now) {
  return {
    id: row.id,
    machine: row.machine,
    name: row.name,
    status: row.status,
    presence: presence(row.last_seen, now),
    lastSeen: row.last_seen,
    version: row.version,
    playgroundUrl: row.playground_url,
    currentTask: row.current_task,
    logs: JSON.parse(row.logs),
    source: row.source,
    detail: row.detail,
    assignments: JSON.parse(row.assignments),
  };
}

function publicCommand(row) {
  return {
    id: row.id,
    machine: row.machine,
    agentId: row.agent_id,
    agentName: row.agent_name,
    action: row.action,
    via: row.via,
    message: row.message,
    state: row.state,
    createdAt: row.created_at,
    ackedAt: row.acked_at,
    finishedAt: row.finished_at,
    ok: row.ok === null ? null : row.ok === 1,
    output: row.output,
  };
}

function deliver(row) {
  return { id: row.id, agentId: row.agent_id, agent: row.agent_name, action: row.action, message: row.message };
}

export class Registry {
  constructor(db) {
    this.db = db;
    this.q = {
      command: db.prepare("SELECT * FROM commands WHERE id = ?"),
      finish: db.prepare(
        "UPDATE commands SET state = ?, ok = ?, output = ?, finished_at = ?, acked_at = COALESCE(acked_at, ?) WHERE id = ?",
      ),
      expire: db.prepare(
        "UPDATE commands SET state = 'failed', ok = 0, output = 'reporter acked but sent no result', finished_at = ? " +
          "WHERE state = 'acked' AND acked_at IS NOT NULL AND ? - acked_at >= ?",
      ),
      ack: db.prepare("UPDATE commands SET state = 'acked', acked_at = ? WHERE id = ? AND machine = ? AND state = 'queued'"),
      dropAgents: db.prepare("DELETE FROM agents WHERE machine = ?"),
      putAgent: db.prepare(
        "INSERT OR REPLACE INTO agents (id, machine, name, status, last_seen, version, playground_url, current_task, logs, source, detail, assignments) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ),
      agent: db.prepare("SELECT * FROM agents WHERE id = ?"),
      allAgents: db.prepare("SELECT * FROM agents"),
      queued: db.prepare("SELECT * FROM commands WHERE machine = ? AND state = 'queued' ORDER BY seq LIMIT ?"),
      recent: db.prepare("SELECT * FROM commands ORDER BY seq DESC LIMIT 50"),
      addCommand: db.prepare(
        "INSERT INTO commands (id, machine, agent_id, agent_name, action, via, message, state, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)",
      ),
      finishedCount: db.prepare("SELECT COUNT(*) AS n FROM commands WHERE state IN ('done', 'failed')"),
      trim: db.prepare(
        "DELETE FROM commands WHERE seq IN (SELECT seq FROM commands WHERE state IN ('done', 'failed') ORDER BY seq LIMIT ?)",
      ),
      // Never moves backwards, whatever time a caller passes.
      touchFloor: db.prepare("UPDATE floors SET last_report = MAX(COALESCE(last_report, 0), ?) WHERE id = ?"),
    };
  }

  // Floor → hub. One call carries heartbeats, acks and results, and returns
  // the commands still queued for that machine.
  report({ machine, agents, acks, results, now }) {
    if (!MACHINE.test(machine || "")) return { error: "bad_machine", status: 400 };
    const at = Number(now) || Date.now();
    let cleaned = null;
    if (agents !== undefined) {
      if (!Array.isArray(agents)) return { error: "bad_agents", status: 400 };
      if (agents.length > MAX_AGENTS) return { error: "too_many_agents", status: 400 };
      cleaned = [];
      for (const raw of agents) {
        const agent = normaliseAgent(raw, machine, at);
        if (agent) cleaned.push(agent);
      }
      if (agents.length && !cleaned.length) return { error: "no_valid_agents", status: 400 };
    }

    return tx(this.db, () => {
      this.#applyResults(machine, results, at);
      this.#expireAcks(at);
      this.#applyAcks(machine, acks, at);
      if (cleaned) {
        this.q.dropAgents.run(machine);
        for (const a of cleaned) {
          this.q.putAgent.run(a.id, a.machine, a.name, a.status, a.lastSeen, a.version, a.playgroundUrl, a.currentTask, JSON.stringify(a.logs), a.source, a.detail, JSON.stringify(a.assignments));
        }
      }
      this.q.touchFloor.run(at, machine);
      const commands = this.q.queued.all(machine, MAX_DELIVER).map(deliver);
      return { ok: true, machine, commands };
    });
  }

  agents(now) {
    const at = Number(now) || Date.now();
    const list = this.q.allAgents.all().map((row) => publicAgent(row, at));
    const rank = { online: 0, stale: 1, offline: 2 };
    list.sort((a, b) => rank[a.presence] - rank[b.presence] || a.machine.localeCompare(b.machine) || a.name.localeCompare(b.name));
    return { agents: list, now: at };
  }

  history(now) {
    this.#expireAcks(Number(now) || Date.now());
    return { commands: this.q.recent.all().map(publicCommand) };
  }

  // Staff page → queue. action is stop, restart, direct, or broadcast.
  // takesOrders(agentRow) says whether that agent may be given instructions;
  // equipment and things awaiting review may not.
  enqueue({ action, agentId, message, now, takesOrders = () => true }) {
    const at = Number(now) || Date.now();
    if (!ACTIONS.has(action)) return { error: "bad_action", status: 400 };
    const text = clip(message, 2000);
    if ((action === "direct" || action === "broadcast") && !text) return { error: "message_required", status: 400 };

    return tx(this.db, () => {
      this.#expireAcks(at);
      const made = [];
      if (action === "broadcast") {
        const targets = this.q.allAgents.all().filter((a) => presence(a.last_seen, at) === "online" && takesOrders(a));
        if (!targets.length) return { error: "no_online_agents", status: 409 };
        for (const agent of targets) made.push(this.#add(agent, "broadcast", text, "broadcast", at));
      } else {
        const agent = this.q.agent.get(typeof agentId === "string" ? agentId : "");
        if (!agent) return { error: "unknown_agent", status: 404 };
        if (!takesOrders(agent)) return { error: "not_staff", status: 409 };
        made.push(this.#add(agent, action, action === "direct" ? text : null, null, at));
      }
      const over = this.q.finishedCount.get().n - MAX_FINISHED;
      if (over > 0) this.q.trim.run(over);
      return { ok: true, commands: made.map((id) => publicCommand(this.q.command.get(id))) };
    });
  }

  #add(agent, action, message, via, now) {
    const id = `cmd_${randomUUID()}`;
    this.q.addCommand.run(id, agent.machine, agent.id, agent.name, action, via, message, now);
    return id;
  }

  #applyResults(machine, results, now) {
    if (!Array.isArray(results)) return;
    for (const raw of results) {
      if (!raw || typeof raw !== "object" || typeof raw.id !== "string") continue;
      const cmd = this.q.command.get(raw.id);
      if (!cmd || cmd.machine !== machine || cmd.state === "done") continue;
      const ok = raw.ok === true;
      this.q.finish.run(ok ? "done" : "failed", ok ? 1 : 0, clip(raw.output, 2000) || (ok ? "ok" : "failed"), now, now, raw.id);
    }
  }

  #applyAcks(machine, acks, now) {
    if (!Array.isArray(acks)) return;
    for (const id of acks) {
      if (typeof id === "string") this.q.ack.run(now, id, machine);
    }
  }

  #expireAcks(now) {
    this.q.expire.run(now, now, ACK_TIMEOUT_MS);
  }
}

// In-memory registry for tests.
export function createRegistry() {
  return new Registry(openDb(":memory:"));
}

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
//
// A work order from the Conversation tab (a turn to the lead, or the lead's
// order) that the owner signs off becomes approved, not queued: it waits in
// the hub until its member of staff is free, then release() queues it. Orders
// from the Staff page are queued at once, as before.

import { randomUUID } from "node:crypto";
import { openDb, tx } from "./db.js";
import { Ledger, orderTitle } from "./ledger.js";
import { Runs } from "./runs.js";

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
  return lines.slice(-60);
}

const SOURCES = new Set(["config", "systemd", "claude-code", "claude-agent", "routine"]);
const CAN = ["direct", "stop", "restart"];
// May this agent row be given this action? An all-staff memo is delivered as a direct message.
const able = (row, action) => row.can === null || JSON.parse(row.can).includes(action === "broadcast" ? "direct" : action);
const MAX_ASSIGNMENTS = 20;
const stamp = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : null);

// { next, last } in epoch ms from a timer, or null. Times more than a year
// away either side are dropped as nonsense.
function cleanSchedule(v, now) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const year = 366 * 24 * 3600_000;
  const t = (x) => (Number.isFinite(x) && x > 0 && Math.abs(x - now) < year ? Math.floor(x) : null);
  return { next: t(v.next), last: t(v.last), timer: typeof v.timer === "string" ? v.timer.slice(0, 64) : null };
}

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
    can: Array.isArray(raw.can) ? CAN.filter((a) => raw.can.includes(a)) : null,
    schedule: cleanSchedule(raw.schedule, now),
    answers: raw.answers === true,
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
    can: row.can === null ? null : JSON.parse(row.can),
    schedule: row.schedule ? JSON.parse(row.schedule) : null,
    answers: row.answers === 1,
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
    sentBy: row.sent_by,
    sentByName: row.sent_by_name,
    sentRole: row.sent_role,
    batch: row.batch,
    risk: row.risk,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
  };
}

function deliver(row) {
  return { id: row.id, agentId: row.agent_id, agent: row.agent_name, action: row.action, message: row.message, conversation: row.conversation };
}

export class Registry {
  constructor(db, { ledger = new Ledger(db) } = {}) {
    this.db = db;
    this.ledger = ledger;
    this.runs = new Runs(db, ledger);
    this.q = {
      command: db.prepare("SELECT * FROM commands WHERE id = ?"),
      finish: db.prepare(
        "UPDATE commands SET state = ?, ok = ?, output = ?, finished_at = ?, acked_at = COALESCE(acked_at, ?) WHERE id = ?",
      ),
      expiring: db.prepare("SELECT * FROM commands WHERE state = 'acked' AND acked_at IS NOT NULL AND ? - acked_at >= ?"),
      expire: db.prepare(
        "UPDATE commands SET state = 'failed', ok = 0, output = 'reporter acked but sent no result', finished_at = ? " +
          "WHERE state = 'acked' AND acked_at IS NOT NULL AND ? - acked_at >= ?",
      ),
      ack: db.prepare("UPDATE commands SET state = 'acked', acked_at = ? WHERE id = ? AND machine = ? AND state = 'queued'"),
      dropAgents: db.prepare("DELETE FROM agents WHERE machine = ?"),
      putAgent: db.prepare(
        "INSERT OR REPLACE INTO agents (id, machine, name, status, last_seen, version, playground_url, current_task, logs, source, detail, assignments, can, schedule, answers) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ),
      agent: db.prepare("SELECT * FROM agents WHERE id = ?"),
      allAgents: db.prepare("SELECT * FROM agents"),
      queued: db.prepare("SELECT * FROM commands WHERE machine = ? AND state = 'queued' ORDER BY seq LIMIT ?"),
      recent: db.prepare("SELECT * FROM commands ORDER BY seq DESC LIMIT 50"),
      failedSince: db.prepare("SELECT * FROM commands WHERE state = 'failed' AND finished_at >= ?"),
      addCommand: db.prepare(
        "INSERT INTO commands (id, machine, agent_id, agent_name, action, via, message, state, created_at, sent_by, sent_by_name, sent_role, batch, risk, conversation, from_lead) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ),
      finishedCount: db.prepare("SELECT COUNT(*) AS n FROM commands WHERE state IN ('done', 'failed', 'declined')"),
      trim: db.prepare(
        "DELETE FROM commands WHERE seq IN (SELECT seq FROM commands WHERE state IN ('done', 'failed', 'declined') ORDER BY seq LIMIT ?)",
      ),
      pending: db.prepare("SELECT * FROM commands WHERE state = 'pending' ORDER BY seq LIMIT 100"),
      approve: db.prepare(
        "UPDATE commands SET state = CASE WHEN conversation IS NOT NULL OR from_lead IS NOT NULL THEN 'approved' ELSE 'queued' END, " +
          "decided_by = ?, decided_at = ? WHERE state = 'pending' AND (id = ? OR (batch IS NOT NULL AND batch = ?))",
      ),
      approved: db.prepare("SELECT id, agent_id FROM commands WHERE state = 'approved' ORDER BY seq"),
      release: db.prepare("UPDATE commands SET state = 'queued' WHERE id = ? AND state = 'approved'"),
      decline: db.prepare(
        "UPDATE commands SET state = 'declined', ok = 0, output = ?, finished_at = ?, decided_by = ?, decided_at = ? " +
          "WHERE state = 'pending' AND (id = ? OR (batch IS NOT NULL AND batch = ?))",
      ),
      // Never moves backwards, whatever time a caller passes.
      touchFloor: db.prepare("UPDATE floors SET last_report = MAX(COALESCE(last_report, 0), ?) WHERE id = ?"),
    };
  }

  // Floor → hub. One call carries heartbeats, acks, results and answers, and
  // returns the commands still queued for that machine and the runs it ended.
  // A report without agents leaves the stored agents as they were.
  report({ machine, agents, acks, results, answers, now }) {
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
    if (answers !== undefined && !Array.isArray(answers)) return { error: "bad_answers", status: 400 };

    return tx(this.db, () => {
      this.#applyResults(machine, results, at);
      this.#expireAcks(at);
      this.#applyAcks(machine, acks, at);
      if (cleaned) {
        this.q.dropAgents.run(machine);
        for (const a of cleaned) {
          this.q.putAgent.run(a.id, a.machine, a.name, a.status, a.lastSeen, a.version, a.playgroundUrl, a.currentTask, JSON.stringify(a.logs), a.source, a.detail, JSON.stringify(a.assignments), a.can === null ? null : JSON.stringify(a.can), a.schedule ? JSON.stringify(a.schedule) : null, a.answers ? 1 : 0);
        }
      }
      const ended = [...this.runs.update({ machine, answers, now: at }), ...this.runs.sweep(at)];
      this.q.touchFloor.run(at, machine);
      const commands = this.q.queued.all(machine, MAX_DELIVER).map(deliver);
      return { ok: true, machine, commands, ended };
    });
  }

  agents(now) {
    const at = Number(now) || Date.now();
    const list = this.q.allAgents.all().map((row) => publicAgent(row, at));
    const rank = { online: 0, stale: 1, offline: 2 };
    list.sort((a, b) => rank[a.presence] - rank[b.presence] || a.machine.localeCompare(b.machine) || a.name.localeCompare(b.name));
    return { agents: list, now: at };
  }

  // The latest work orders, plus every one still waiting for sign-off (those
  // must not scroll out of the latest 50 unseen).
  history(now) {
    tx(this.db, () => this.#expireAcks(Number(now) || Date.now()));
    return { commands: this.q.recent.all().map(publicCommand), pending: this.q.pending.all().map(publicCommand) };
  }

  // Every work order that failed, or expired, at or after `since` (epoch ms), in no
  // particular order. Unlike history() this is not limited to the latest 50: an
  // order acked and then pushed out of that window can still fail.
  failedSince(since, now) {
    tx(this.db, () => this.#expireAcks(Number(now) || Date.now()));
    return this.q.failedSince.all(since).map(publicCommand);
  }

  // The owner signs off or declines a pending work order. An all-staff memo is
  // decided as a whole. by is { username, displayName }.
  decide({ id, approve, by, now }) {
    const at = Number(now) || Date.now();
    return tx(this.db, () => {
      const cmd = this.q.command.get(typeof id === "string" ? id : "");
      if (!cmd) return { error: "unknown_command", status: 404 };
      if (cmd.state !== "pending") return { error: "not_pending", status: 409 };
      const n = approve
        ? this.q.approve.run(by.username, at, cmd.id, cmd.batch).changes
        : this.q.decline.run(`Declined by ${by.displayName || by.username}`, at, by.username, at, cmd.id, cmd.batch).changes;
      this.ledger.record({
        at, kind: "order", event: approve ? "signed-off" : "declined", subject: cmd.batch || cmd.id, title: orderTitle(cmd),
        staff: cmd.batch ? null : cmd.agent_name, machine: cmd.batch ? null : cmd.machine, by,
        note: [cmd.risk, cmd.sent_by_name ? `sent by ${cmd.sent_by_name}` : null].filter(Boolean).join(" · ") || null,
      });
      const state = approve ? this.q.command.get(cmd.id).state : "declined";
      return { ok: true, decided: n, state };
    });
  }

  stateOf(id) {
    return this.q.command.get(id)?.state ?? null;
  }

  // Signed-off conversation work goes out once its member of staff is free,
  // oldest first. busy(agentId) is Runs.busy at the caller's time.
  release(busy) {
    tx(this.db, () => {
      for (const row of this.q.approved.all()) if (!busy(row.agent_id)) this.q.release.run(row.id);
    });
  }

  // Staff page → queue. action is stop, restart, direct, or broadcast.
  // takesOrders(agentRow) says whether that agent may be given instructions;
  // equipment and things awaiting review may not.
  // sender is { username, displayName, role }. hold is a reason string when the
  // order must wait for the owner's sign-off; it is then stored as pending and
  // not delivered until decide() approves it.
  // conversation ("message", "fresh" or "followup") and fromLead (the
  // conversation message that produced it) mark a turn in the conversation.
  enqueue({ action, agentId, message, now, takesOrders = () => true, sender = null, hold = null, conversation = null, fromLead = null }) {
    const at = Number(now) || Date.now();
    if (!ACTIONS.has(action)) return { error: "bad_action", status: 400 };
    const text = clip(message, 4000);
    if ((action === "direct" || action === "broadcast") && !text) return { error: "message_required", status: 400 };

    return tx(this.db, () => {
      this.#expireAcks(at);
      const made = [];
      if (action === "broadcast") {
        const targets = this.q.allAgents.all().filter((a) => presence(a.last_seen, at) === "online" && takesOrders(a) && able(a, "broadcast"));
        if (!targets.length) return { error: "no_online_agents", status: 409 };
        const batch = `memo_${randomUUID()}`;
        for (const agent of targets) made.push(this.#add(agent, "broadcast", text, "broadcast", at, sender, hold, batch, conversation, fromLead));
        this.#sent(this.q.command.get(made[0]), at, sender, hold, `to ${targets.length} staff`);
      } else {
        const agent = this.q.agent.get(typeof agentId === "string" ? agentId : "");
        if (!agent) return { error: "unknown_agent", status: 404 };
        if (!takesOrders(agent)) return { error: "not_staff", status: 409 };
        if (!able(agent, action)) return { error: "cannot_do_that", status: 409 };
        made.push(this.#add(agent, action, action === "direct" ? text : null, null, at, sender, hold, null, conversation, fromLead));
        this.#sent(this.q.command.get(made[0]), at, sender, hold, null);
      }
      const over = this.q.finishedCount.get().n - MAX_FINISHED;
      if (over > 0) this.q.trim.run(over);
      return { ok: true, held: Boolean(hold), commands: made.map((id) => publicCommand(this.q.command.get(id))) };
    });
  }

  #add(agent, action, message, via, now, sender, hold, batch, conversation, fromLead) {
    const id = `cmd_${randomUUID()}`;
    this.q.addCommand.run(
      id, agent.machine, agent.id, agent.name, action, via, message, hold ? "pending" : "queued", now,
      sender?.username ?? null, sender?.displayName ?? null, sender?.role ?? null, batch, hold, conversation, fromLead,
    );
    return id;
  }

  // An order given, or held for sign-off: one ledger line, one per all-staff memo.
  #sent(row, at, sender, hold, extra) {
    this.ledger.record({
      at, kind: "order", event: hold ? "held" : "sent", subject: row.batch || row.id, title: orderTitle(row),
      staff: row.batch ? null : row.agent_name, machine: row.batch ? null : row.machine, by: sender,
      note: [hold ? `Waits for sign-off: ${hold}` : null, extra].filter(Boolean).join(" · ") || null,
    });
  }

  #finished(row, ok, output, at) {
    this.ledger.record({
      at, kind: "order", event: ok ? "done" : "failed", subject: row.id, title: orderTitle(row),
      staff: row.agent_name, machine: row.machine, note: output === "ok" ? null : output,
    });
  }

  #applyResults(machine, results, now) {
    if (!Array.isArray(results)) return;
    for (const raw of results) {
      if (!raw || typeof raw !== "object" || typeof raw.id !== "string") continue;
      const cmd = this.q.command.get(raw.id);
      if (!cmd || cmd.machine !== machine || cmd.state === "done") continue;
      // A floor is never sent an order that is waiting for sign-off, was
      // declined, or is signed off but still waiting in the hub.
      if (cmd.state === "pending" || cmd.state === "declined" || cmd.state === "approved") continue;
      const ok = raw.ok === true;
      const output = clip(raw.output, 2000) || (ok ? "ok" : "failed");
      this.q.finish.run(ok ? "done" : "failed", ok ? 1 : 0, output, now, now, raw.id);
      // A floor may resend a failure it already reported; the ledger needs it once.
      if (ok || cmd.state !== "failed") this.#finished(cmd, ok, output, now);
    }
  }

  #applyAcks(machine, acks, now) {
    if (!Array.isArray(acks)) return;
    for (const id of acks) {
      if (typeof id === "string") this.q.ack.run(now, id, machine);
    }
  }

  #expireAcks(now) {
    const late = this.q.expiring.all(now, ACK_TIMEOUT_MS);
    if (!late.length) return;
    this.q.expire.run(now, now, ACK_TIMEOUT_MS);
    for (const row of late) this.#finished(row, false, "reporter acked but sent no result", now);
  }
}

// In-memory registry for tests.
export function createRegistry() {
  return new Registry(openDb(":memory:"));
}

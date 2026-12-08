// The Conversation tab: the owner or a manager writes to the hub's lead, the
// lead answers and may delegate through its floor's outbox, results come
// back, and the lead is sent one follow-up to sum up.
//
// Lines (table conversation), by kind:
//   message   a person's message; who is their username. state: waiting,
//             sent, held, answered, failed or not sent (note says why)
//   followup  the hub's one follow-up for a message (parent); states as message
//   reply     the lead's answer, or how its run ended; parent the message or follow-up
//   order     an order the lead wrote; who is the member of staff, note the
//             lead's why, parent the message or follow-up it was answering.
//             state: waiting for <name>, sent, held, started, ended, failed or declined.
//             waiting for <name> with a work order: signed off, and waiting in
//             the hub until that member of staff is free
//   refusal   an outbox order not sent; who_name the name the lead wrote,
//             note the reason. state: refused or expired
//   result    how a delegated order's run ended; parent the order, state its end note
//   divider   "started fresh"
//
// Safety:
//   - every order the lead writes goes through holdReason with `lead` set, so
//     it is never let through more easily than a manager's
//   - one turn to the lead at a time; at most 5 orders per reply; one
//     follow-up per person's message
//   - an outbox file is tied to the reply that wrote it: the one running or
//     just ended, never one still queued. If two could have written it, or its
//     `command` names a reply other than that one, its order is held
//   - a refused or expired file never brings a follow-up on its own
//
// The hub calls pump() after every floor report and sign-off. It reads the
// work orders' own state, so a missed report cannot strand a line.

import { randomUUID } from "node:crypto";
import { holdReason } from "./signoff.js";
import { tx } from "./db.js";

export const MAX_ORDERS_PER_REPLY = 5;
export const OUTBOX_MAX_AGE_MS = 10 * 60_000;
export const MAX_TEXT = 4000;
const LIST_LIMIT = 500;
const FOLLOWUP_SENDER = "hub:followup";

const str = (v) => (typeof v === "string" ? v.trim() : "");
const firstLine = (s) => (s || "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
// A follow-up line per order, cut so that every order fits in one work order.
const SUMMARY_MAX = 300;
function cut(s, max) {
  if (s.length <= max) return s;
  const end = /[\ud800-\udbff]/.test(s.charAt(max - 2)) ? max - 2 : max - 1;
  return `${s.slice(0, end)}…`;
}
const sentence = (s) => s.charAt(0).toUpperCase() + s.slice(1);

export class Conversation {
  // agents() lists the decorated public agents (kind, displayName); isStaff
  // says whether one takes instructions; usableLead() is the lead or null.
  constructor({ db, registry, runs = registry.runs, lead, usableLead, agents, isStaff }) {
    this.db = db;
    this.registry = registry;
    this.runs = runs;
    this.lead = lead;
    this.usableLead = usableLead;
    this.agents = agents;
    this.isStaff = isStaff;
    this.q = {
      add: db.prepare("INSERT INTO conversation (id, at, kind, who, who_name, text, command_id, parent, state, note, unsure) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"),
      get: db.prepare("SELECT * FROM conversation WHERE id = ?"),
      set: db.prepare("UPDATE conversation SET state = ?, command_id = COALESCE(?, command_id) WHERE id = ?"),
      after: db.prepare("SELECT * FROM conversation WHERE seq > ? ORDER BY seq LIMIT ?"),
      newest: db.prepare("SELECT * FROM (SELECT * FROM conversation ORDER BY seq DESC LIMIT ?) ORDER BY seq"),
      turnCommands: db.prepare("SELECT command_id FROM conversation WHERE kind IN ('message', 'followup') AND command_id IS NOT NULL"),
      ordersSince: db.prepare("SELECT * FROM conversation WHERE kind = 'order' AND at >= ? ORDER BY seq"),
      openTurns: db.prepare("SELECT * FROM conversation WHERE kind IN ('message', 'followup') AND state IN ('sent', 'held') ORDER BY seq"),
      // An order with a work order is open until it ends; one waiting for a
      // busy member of staff has no work order yet (or a signed-off one that
      // waits in the hub, which release() sends).
      openOrders: db.prepare(
        "SELECT * FROM conversation WHERE kind = 'order' AND command_id IS NOT NULL " +
          "AND (state IN ('sent', 'held', 'started') OR state LIKE 'waiting for %') ORDER BY seq",
      ),
      waitingOrders: db.prepare("SELECT * FROM conversation WHERE kind = 'order' AND command_id IS NULL AND state LIKE 'waiting for %' ORDER BY seq"),
      nextTurn: db.prepare("SELECT * FROM conversation WHERE kind IN ('message', 'followup') AND state = 'waiting' ORDER BY seq LIMIT 1"),
      midRun: db.prepare(
        "SELECT 1 FROM conversation r JOIN commands c ON c.id = r.command_id " +
          "WHERE r.kind IN ('message', 'followup') AND r.state = 'sent' AND c.agent_id = ? LIMIT 1",
      ),
      // The divider or the person's message actually sent to the lead that
      // came last before a line. Follow-ups, and messages never sent (still
      // held or waiting in the hub, declined, or that could not start), do
      // not count. A work order no longer kept had been sent.
      turnBefore: db.prepare(
        "SELECT r.kind FROM conversation r LEFT JOIN commands c ON c.id = r.command_id WHERE r.seq < ? " +
          "AND (r.kind = 'divider' OR (r.kind = 'message' AND r.command_id IS NOT NULL AND (c.state IS NULL OR c.state IN ('queued', 'acked', 'done')))) " +
          "ORDER BY r.seq DESC LIMIT 1",
      ),
      // The turns that could have written an outbox file: the lead's run
      // picked them up (acked, or started and not ended) or ended within the
      // outbox's age limit (the floor may send the answer before the files
      // written during the same run). Never one still queued: its run has not
      // begun. Running first, then the latest to end.
      candidates: db.prepare(
        "SELECT r.* FROM conversation r JOIN commands c ON c.id = r.command_id " +
          "WHERE r.kind IN ('message', 'followup') AND r.state IN ('sent', 'answered', 'failed') AND c.agent_id = ? " +
          "AND c.state IN ('acked', 'done') AND (c.ended_at IS NULL OR ? - c.ended_at < ?) " +
          "ORDER BY (c.ended_at IS NULL) DESC, c.ended_at DESC, r.seq DESC LIMIT 2",
      ),
      // The turn an outbox file names by its work order's id.
      turnOf: db.prepare(
        "SELECT r.*, c.agent_id AS c_agent, c.machine AS c_machine, c.state AS c_state, c.ended_at AS c_ended " +
          "FROM conversation r JOIN commands c ON c.id = r.command_id WHERE r.command_id = ? AND r.kind IN ('message', 'followup')",
      ),
      accepted: db.prepare("SELECT COUNT(*) AS n FROM conversation WHERE parent = ? AND kind = 'order'"),
      delegated: db.prepare("SELECT * FROM conversation WHERE parent = ? AND kind IN ('order', 'refusal') ORDER BY seq"),
      // A message with at least one order: refusals alone never bring a
      // follow-up (a late or misnamed file may land on a long-finished message).
      dueFollowUps: db.prepare(
        "SELECT m.* FROM conversation m WHERE m.kind = 'message' AND m.state IN ('answered', 'failed') " +
          "AND EXISTS (SELECT 1 FROM conversation o WHERE o.parent = m.id AND o.kind = 'order') " +
          "AND NOT EXISTS (SELECT 1 FROM conversation f WHERE f.parent = m.id AND f.kind = 'followup') ORDER BY m.seq",
      ),
      notSent: db.prepare("UPDATE conversation SET state = 'not sent', note = ? WHERE kind IN ('message', 'followup') AND state = 'waiting'"),
      seen: db.prepare("SELECT result, reason FROM outbox_seen WHERE machine = ? AND file = ? AND mtime IS ?"),
      see: db.prepare(
        "INSERT INTO outbox_seen (machine, file, at, result, reason, mtime) VALUES (?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (machine, file) DO UPDATE SET at = excluded.at, result = excluded.result, reason = excluded.reason, mtime = excluded.mtime",
      ),
      setNote: db.prepare("UPDATE conversation SET state = ?, note = ? WHERE id = ?"),
      command: db.prepare("SELECT * FROM commands WHERE id = ?"),
      role: db.prepare("SELECT role FROM users WHERE username = ?"),
      owner: db.prepare("SELECT display_name FROM users WHERE role = 'owner' AND disabled_at IS NULL ORDER BY id LIMIT 1"),
    };
  }

  // who is the signed-in person { username, displayName, role }.
  post({ text, who, now }) {
    const clean = str(text);
    if (!clean || clean.length > MAX_TEXT) return { error: "bad_text", status: 400 };
    const id = this.#add({ now, kind: "message", who: who.username, whoName: who.displayName, text: clean, state: "waiting" });
    this.pump(now);
    return { ok: true, item: this.#item(this.q.get.get(id)) };
  }

  fresh({ who, now }) {
    const id = this.#add({ now, kind: "divider", who: who.username, whoName: who.displayName, text: "started fresh" });
    return { ok: true, item: this.#item(this.q.get.get(id)) };
  }

  // With after, the lines after that seq (the oldest first, at most 500).
  // Without, the newest 500, still oldest first, so a long thread keeps moving.
  list({ after = 0, now }) {
    // The page's poll may be the only thing calling: on a single-floor hub
    // whose floor went quiet, this is what ends a run at its time limit.
    this.pump(now);
    const from = Number.parseInt(after, 10);
    const rows = from > 0 ? this.q.after.all(from, LIST_LIMIT) : this.q.newest.all(LIST_LIMIT);
    const items = rows.map((row) => this.#item(row));
    const lead = this.usableLead();
    return { items, lead, busy: Boolean(lead) && this.runs.busy(lead.agentId, now) };
  }

  // The work orders that are turns to the lead (messages and follow-ups): the
  // thread shows them, so Between staff does not.
  turnCommands() {
    return new Set(this.q.turnCommands.all().map((r) => r.command_id));
  }

  // The lead's orders written since `since`, for Between staff. lead is the
  // display name of the lead that was asked (null if its turn is no longer kept).
  orders(since) {
    return this.q.ordersSince.all(since).map((row) => {
      const turn = this.q.get.get(row.parent);
      const cmd = turn?.command_id ? this.q.command.get(turn.command_id) : null;
      return {
        at: row.at, lead: cmd ? this.#nameOf(cmd.agent_id, cmd.agent_name) : null, leadId: cmd?.agent_id ?? null,
        to: row.who_name, toId: row.who, text: row.text, state: row.state, commandId: row.command_id,
      };
    });
  }

  // After a floor's report: its outbox first (the run that wrote it may have
  // ended in this same report), then everything that moved. Every outbox entry
  // gets a result, or the floor would send it again forever.
  afterReport({ machine, ended = [], outbox, now }) {
    const results = [];
    for (const entry of Array.isArray(outbox) ? outbox : []) {
      if (!entry || typeof entry !== "object" || typeof entry.file !== "string" || !entry.file) continue;
      // The same name with another mtime is a new file: the floor renamed the old one.
      const mtime = Number.isSafeInteger(entry.mtime) ? entry.mtime : null;
      // One transaction, so a crash cannot leave an order whose file is not marked seen.
      const done = this.q.seen.get(machine, entry.file, mtime) ?? tx(this.db, () => {
        const out = this.#takeOrder(machine, entry, now);
        this.q.see.run(machine, entry.file, now, out.result, out.reason ?? null, mtime);
        return out;
      });
      results.push({ file: entry.file, result: done.result, ...(done.reason && { reason: done.reason }) });
    }
    this.pump(now, ended);
    return { outbox: results };
  }

  leadChanged() {
    this.q.notSent.run("lead changed");
  }

  // Settle every open line from its work order, send waiting orders whose
  // member of staff is free, add due follow-ups, then the next turn to the lead.
  // One transaction: a work order is never made without the line that links
  // it, and a turn never closes without its reply.
  pump(now, ended = []) {
    tx(this.db, () => {
      const lastLogs = new Map(ended.map((e) => [e.commandId, e.lastLog]));
      // The two-hour limit, so a floor gone quiet cannot hold up the conversation.
      for (const e of this.runs.sweep(now)) lastLogs.set(e.commandId, null);
      // Signed-off work whose member of staff is free goes before anything new.
      this.registry.release((agentId) => this.runs.busy(agentId, now));
      this.#settleTurns(now, lastLogs);
      this.#settleOrders(now, lastLogs);
      for (const order of this.q.waitingOrders.all()) {
        if (!this.runs.busy(order.who, now)) this.#sendOrder(order, now);
      }
      for (const message of this.q.dueFollowUps.all()) this.#followUp(message, now);
      this.#sendNextTurn(now);
    });
  }

  #add({ now, kind, who, whoName = null, text = null, commandId = null, parent = null, state = null, note = null, unsure = false }) {
    const id = `cv_${randomUUID()}`;
    this.q.add.run(id, now, kind, who, whoName, text, commandId, parent, state, note, unsure ? 1 : null);
    return id;
  }

  #item(row) {
    const cmd = row.command_id ? this.q.command.get(row.command_id) : null;
    return {
      seq: row.seq, id: row.id, at: row.at, kind: row.kind, who: row.who, whoName: row.who_name, text: row.text,
      note: row.note, parent: row.parent, state: row.state, commandId: row.command_id,
      command: cmd ? { state: cmd.state, risk: cmd.risk, output: cmd.output, endedAt: cmd.ended_at, endNote: cmd.end_note } : null,
    };
  }

  #nameOf(agentId, fallback) {
    return this.agents().find((a) => a.id === agentId)?.displayName ?? fallback;
  }

  // A person's role now; anyone not in the accounts (remote support) is a manager.
  #roleOf(username) {
    return this.q.role.get(username)?.role ?? "manager";
  }

  // The person's message a turn belongs to.
  #root(turn) {
    return turn.kind === "followup" ? this.q.get.get(turn.parent) : turn;
  }

  // Which of the lead's turns wrote an outbox entry: the turn running, else
  // the latest to end. Unsure when another could have written it too, and the
  // order is then held. An entry naming its work order (`command`, from the
  // hook's SWITCHBOARD_COMMAND_ID) is certain only when it names that latest
  // turn; naming an earlier one that is still within the age limit is unsure
  // and tied to the latest, so it never spends the earlier reply's cap or
  // skips the follow-up's hold. Naming anything else is refused.
  // Returns { turn, unsure } or { refusal }.
  #turnFor(lead, machine, entry, now) {
    const [turn, other] = this.q.candidates.all(lead.agentId, now, OUTBOX_MAX_AGE_MS);
    if (entry.command !== undefined) {
      if (typeof entry.command !== "string" || !entry.command) return { refusal: "command is not a work order id" };
      const row = this.q.turnOf.get(entry.command);
      if (!row || row.c_agent !== lead.agentId || row.c_machine !== machine) return { refusal: `${entry.command.slice(0, 100)} is not a message to the lead` };
      if (!["acked", "done"].includes(row.c_state) || (row.c_ended !== null && now - row.c_ended >= OUTBOX_MAX_AGE_MS)) {
        return { turn: row, refusal: "that reply is not running and did not just end" };
      }
      if (turn && turn.id !== row.id) return { turn, unsure: true };
      return { turn: row, unsure: false };
    }
    if (!turn) return { refusal: "the lead is not answering a message" };
    return { turn, unsure: Boolean(other) };
  }

  #takeOrder(machine, entry, now) {
    const lead = this.usableLead();
    if (!lead || lead.machine !== machine) return { result: "refused", reason: "not the lead's floor" };
    const found = this.#turnFor(lead, machine, entry, now);
    const turn = found.turn ?? null;
    const to = str(entry.to);
    const text = str(entry.text);
    const refuse = (reason, result = "refused") => {
      this.#add({ now, kind: "refusal", who: lead.agentId, whoName: to || null, text: text || null, parent: turn?.id ?? null, state: result, note: reason });
      return { result, reason };
    };
    if (entry.error === "bad_json") return refuse("not valid JSON");
    if (!Number.isSafeInteger(entry.mtime) || now - entry.mtime > OUTBOX_MAX_AGE_MS) return refuse("older than 10 minutes", "expired");
    if (!to || !text) return refuse("needs to and text");
    if (found.refusal) return refuse(found.refusal);
    const named = this.agents().filter((a) => a.displayName === to);
    if (!named.length) return refuse(`no member of staff named ${to}`);
    if (named.length > 1) return refuse(`more than one member of staff named ${to}`);
    const [target] = named;
    if (target.id === lead.agentId) return refuse("the lead cannot give itself orders");
    if (!this.isStaff(target)) return refuse(`${to} does not take instructions`);
    if (this.q.accepted.get(turn.id).n >= MAX_ORDERS_PER_REPLY) return refuse(`more than ${MAX_ORDERS_PER_REPLY} orders in one reply`);

    const id = this.#add({
      now, kind: "order", who: target.id, whoName: target.displayName, text: text.slice(0, MAX_TEXT), parent: turn.id,
      state: `waiting for ${target.displayName}`, note: str(entry.why) || null, unsure: found.unsure,
    });
    if (!this.runs.busy(target.id, now)) {
      const error = this.#sendOrder(this.q.get.get(id), now);
      if (error) return { result: "refused", reason: `could not be sent (${error})` };
    }
    return { result: "sent" };
  }

  // Never without `lead`: an order from the lead is held at least as a
  // manager's would be, always for staff who apply changes, always while the
  // lead is summing up, and always when the hub could not tell which reply
  // wrote it. Returns an error string if it could not be queued.
  #sendOrder(order, now) {
    const turn = this.q.get.get(order.parent);
    const leadId = turn?.command_id ? this.q.command.get(turn.command_id)?.agent_id : null;
    if (!leadId) {
      this.q.set.run("failed", null, order.id);
      this.#add({ now, kind: "result", who: order.who, whoName: order.who_name, text: "Could not be sent: the lead's turn is no longer kept", parent: order.id, state: "could not start" });
      return "turn_gone";
    }
    const askerRole = this.#roleOf(this.#root(turn).who);
    const hold = holdReason({
      role: askerRole, action: "direct", message: order.text,
      lead: { appliesChanges: this.lead.appliesChanges().includes(order.who), followUp: turn.kind === "followup", unsure: order.unsure === 1, askerRole },
    });
    const out = this.registry.enqueue({
      action: "direct", agentId: order.who, message: order.text, now, takesOrders: this.isStaff, hold, fromLead: turn.id,
      sender: { username: `lead:${leadId}`, displayName: `${this.#nameOf(leadId, leadId)} (lead)`, role: "manager" },
    });
    if (out.error) {
      this.q.set.run("failed", null, order.id);
      this.#add({ now, kind: "result", who: order.who, whoName: order.who_name, text: `Could not be sent: ${out.error}`, parent: order.id, state: "could not start" });
      return out.error;
    }
    this.q.set.run(hold ? "held" : "sent", out.commands[0].id, order.id);
    return null;
  }

  // A message or follow-up to the lead, from its work order.
  #settleTurns(now, lastLogs) {
    for (const turn of this.q.openTurns.all()) {
      const cmd = this.q.command.get(turn.command_id);
      const close = (state, text) => {
        this.q.set.run(state, null, turn.id);
        this.#add({ now, kind: "reply", who: cmd?.agent_id ?? "hub", whoName: cmd ? this.#nameOf(cmd.agent_id, cmd.agent_name) : null, text, commandId: cmd?.id ?? null, parent: turn.id });
      };
      if (!cmd) close("failed", "The message is no longer kept.");
      else if (cmd.state === "declined") close("failed", cmd.output);
      else if (cmd.state === "failed") close("failed", `Could not start: ${cmd.output}`);
      else if (cmd.ended_at !== null) {
        if (cmd.end_note === "answered") close("answered", this.runs.answer(cmd.id));
        else close("failed", [sentence(cmd.end_note), lastLogs.get(cmd.id)].filter(Boolean).join(" · "));
      } else if (cmd.state !== "pending" && turn.state === "held") this.q.set.run("sent", null, turn.id);
    }
  }

  // The lead's orders, from their work orders; an ended run adds a result line.
  #settleOrders(now, lastLogs) {
    for (const order of this.q.openOrders.all()) {
      const cmd = this.q.command.get(order.command_id);
      const result = (state, text) =>
        this.#add({ now, kind: "result", who: order.who, whoName: order.who_name, text, commandId: cmd?.id ?? null, parent: order.id, state });
      let state = order.state;
      if (!cmd) state = "failed";
      else if (cmd.state === "pending") state = "held";
      else if (cmd.state === "approved") state = `waiting for ${order.who_name}`;
      else if (cmd.state === "declined") state = "declined";
      else if (cmd.state === "failed") {
        state = "failed";
        result("could not start", cmd.output);
      } else if (cmd.ended_at !== null) {
        state = "ended";
        const answered = cmd.end_note === "answered";
        result(cmd.end_note, answered ? firstLine(this.runs.answer(cmd.id)) : [sentence(cmd.end_note), lastLogs.get(cmd.id)].filter(Boolean).join(" · "));
      } else if (cmd.state === "done") state = "started";
      else state = "sent";
      if (state !== order.state) this.q.set.run(state, null, order.id);
    }
  }

  // The one follow-up, once every order from the message's reply has ended,
  // been declined, refused or expired, or is held for sign-off. Staff whose
  // floor reports no answers stop at started and do not hold it up.
  #followUp(message, now) {
    const orders = this.q.delegated.all(message.id);
    const answers = new Map(this.agents().map((a) => [a.id, a.answers]));
    const settled = (o) => o.kind === "refusal" || ["ended", "failed", "declined", "held"].includes(o.state) || (o.state === "started" && !answers.get(o.who));
    if (!orders.every(settled)) return;
    const owner = this.q.owner.get()?.display_name ?? "the owner";
    const lines = orders.map((o) => {
      if (o.kind === "refusal") return `- ${o.who_name ?? "?"}: ${o.state} (${o.note})`;
      const cmd = this.q.command.get(o.command_id);
      const said = {
        held: () => `waiting on ${owner} (${cmd?.risk})`,
        declined: () => "declined",
        failed: () => `could not start (${cmd?.output ?? "not sent"})`,
        started: () => "started; its floor does not report answers",
        ended: () => (cmd?.end_note === "answered" ? `answered: ${firstLine(this.runs.answer(cmd.id))}` : cmd?.end_note ?? "ended"),
      }[o.state]();
      return `- ${o.who_name}: ${said}`;
    }).map((line) => cut(line, SUMMARY_MAX));
    // At most 5 orders, so they always fit; refusals from the end go first,
    // so what the lead is sent is what the thread shows, never clipped.
    const head = "Results of the orders from your reply:";
    const text = (kept, dropped) => [head, ...kept, ...(dropped ? [`- and ${dropped} more not sent (refused or expired)`] : [])].join("\n");
    let dropped = 0;
    while (text(lines, dropped).length > MAX_TEXT) {
      const at = lines.findLastIndex((_, i) => orders[i].kind === "refusal");
      if (at < 0) break;
      lines.splice(at, 1);
      orders.splice(at, 1);
      dropped++;
    }
    this.#add({ now, kind: "followup", who: FOLLOWUP_SENDER, text: text(lines, dropped).slice(0, MAX_TEXT), parent: message.id, state: "waiting" });
  }

  // One turn at a time: only when the lead is free and no turn to it is mid-run. A
  // held turn waits for sign-off without blocking the ones behind it.
  #sendNextTurn(now) {
    const lead = this.usableLead();
    if (!lead || this.q.midRun.get(lead.agentId) || this.runs.busy(lead.agentId, now)) return;
    for (let turn = this.q.nextTurn.get(); turn; turn = this.q.nextTurn.get()) {
      const followup = turn.kind === "followup";
      const root = this.#root(turn);
      // A follow-up goes only to the lead that was asked.
      if (followup && (root.command_id ? this.q.command.get(root.command_id)?.agent_id : null) !== lead.agentId) {
        this.q.setNote.run("not sent", "lead changed", turn.id);
        continue;
      }
      const role = this.#roleOf(root.who);
      const sender = followup ? { username: FOLLOWUP_SENDER, displayName: "Follow-up", role } : { username: turn.who, displayName: turn.who_name, role };
      const hold = holdReason({ role, action: "direct", message: turn.text });
      const conversation = followup ? "followup" : this.q.turnBefore.get(turn.seq)?.kind === "divider" ? "fresh" : "message";
      const out = this.registry.enqueue({ action: "direct", agentId: lead.agentId, message: turn.text, now, takesOrders: this.isStaff, sender, hold, conversation });
      if (out.error) {
        this.q.set.run("failed", null, turn.id);
        this.#add({ now, kind: "reply", who: lead.agentId, whoName: lead.name, text: `Could not send: ${out.error}`, parent: turn.id });
        continue;
      }
      this.q.set.run(hold ? "held" : "sent", out.commands[0].id, turn.id);
      if (!hold) return;
    }
  }
}

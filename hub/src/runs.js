// When a run has really ended.
//
// A direct hook only starts a run: the floor's result ("started <role>") marks
// the order done. The real end comes later, the first of:
//
//   answered                  the floor sent the run's answer file
//   ended without an answer   the member of staff was seen stopped for
//                             STOPPED_GRACE_MS, and either was seen running
//                             during the run or two minutes have passed (a
//                             stopped heartbeat right after the start may
//                             predate the run)
//   no answer after 2 hours   RUN_LIMIT_MS since it started
//
// Each end writes one order/ended ledger line. Only staff whose floor has an
// answers folder (agents.answers = 1) are tracked; the others stop at started.
// The two-hour limit is swept across every floor on every report, so a floor
// that has gone quiet, or staff gone from its heartbeat, still end. A run whose
// member of staff is no longer listed at all is ended too: the hub can no
// longer tell whether that floor reported answers, and an unended run would
// hold up the lead's queue.

import { orderTitle } from "./ledger.js";

export const RUN_LIMIT_MS = 2 * 3600_000;
export const STOPPED_GRACE_MS = 30_000;
const UNTRUSTED_STOP_MS = 120_000;
// The floor cuts answers at 20 KB and adds "… (cut short at 20 KB)" (floor.mjs,
// cutText); the extra 256 bytes keep that note.
const ANSWER_BYTES = 20 * 1024 + 256;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

// Floor text kept as written: control characters except newline and tab removed, cut at 20 KB.
export function cleanAnswer(v) {
  const s = v.replace(CONTROL, "").trim();
  if (Buffer.byteLength(s) <= ANSWER_BYTES) return s;
  // Cutting bytes can split a character; drop the broken tail.
  return Buffer.from(s).subarray(0, ANSWER_BYTES).toString().replace(/�+$/, "");
}

export class Runs {
  constructor(db, ledger) {
    this.ledger = ledger;
    this.q = {
      command: db.prepare("SELECT machine FROM commands WHERE id = ?"),
      addAnswer: db.prepare("INSERT OR IGNORE INTO answers (command_id, at, text) VALUES (?, ?, ?)"),
      answer: db.prepare("SELECT text FROM answers WHERE command_id = ?"),
      open: db.prepare(
        "SELECT c.*, a.status AS agent_status, a.logs AS agent_logs, (w.command_id IS NOT NULL) AS answered " +
          "FROM commands c JOIN agents a ON a.id = c.agent_id LEFT JOIN answers w ON w.command_id = c.id " +
          "WHERE c.machine = ? AND c.state = 'done' AND c.ended_at IS NULL AND c.action IN ('direct', 'broadcast') AND a.answers = 1 " +
          "ORDER BY c.seq",
      ),
      overdue: db.prepare(
        "SELECT c.* FROM commands c LEFT JOIN agents a ON a.id = c.agent_id " +
          "WHERE c.state = 'done' AND c.ended_at IS NULL AND c.action IN ('direct', 'broadcast') " +
          "AND (a.answers = 1 OR a.id IS NULL) AND ? - c.finished_at >= ? ORDER BY c.seq",
      ),
      seen: db.prepare("UPDATE commands SET seen_running = ?, stopped_at = ? WHERE id = ?"),
      end: db.prepare("UPDATE commands SET ended_at = ?, end_note = ? WHERE id = ? AND ended_at IS NULL"),
      busy: db.prepare(
        "SELECT 1 FROM commands c LEFT JOIN agents a ON a.id = c.agent_id " +
          "WHERE c.agent_id = ? AND c.action IN ('direct', 'broadcast') AND (c.state IN ('queued', 'acked') " +
          "OR (c.state = 'done' AND c.ended_at IS NULL AND a.answers = 1 AND ? - c.finished_at < ?)) LIMIT 1",
      ),
    };
  }

  // Called from report() inside its transaction, after the agents are stored,
  // and followed there by sweep(). answers is the floor's list of { id, text }.
  // Ends runs by answer or stop; returns the runs ended now.
  update({ machine, answers, now }) {
    if (Array.isArray(answers)) {
      for (const raw of answers) {
        if (!raw || typeof raw.id !== "string" || typeof raw.text !== "string") continue;
        if (this.q.command.get(raw.id)?.machine !== machine) continue;
        this.q.addAnswer.run(raw.id, now, cleanAnswer(raw.text));
      }
    }

    const ended = [];
    for (const row of this.q.open.all(machine)) {
      const seenRunning = row.seen_running === 1 || row.agent_status === "running";
      const stoppedAt = row.agent_status === "stopped" ? row.stopped_at ?? now : null;
      this.q.seen.run(seenRunning ? 1 : 0, stoppedAt, row.id);

      let end = null;
      if (row.answered) end = { commandId: row.id, note: "answered" };
      else if (stoppedAt !== null && now - stoppedAt >= STOPPED_GRACE_MS && (seenRunning || now - row.finished_at >= UNTRUSTED_STOP_MS)) {
        end = { commandId: row.id, note: "ended without an answer", lastLog: JSON.parse(row.agent_logs).at(-1) ?? null };
      }
      if (end) ended.push(this.#end(row, end, now));
    }
    return ended;
  }

  // The two-hour limit, on every floor. Returns the runs ended now.
  sweep(now) {
    return this.q.overdue.all(now, RUN_LIMIT_MS).map((row) => this.#end(row, { commandId: row.id, note: "no answer after 2 hours" }, now));
  }

  #end(row, end, now) {
    this.q.end.run(now, end.note, row.id);
    this.ledger.record({
      at: now, kind: "order", event: "ended", subject: row.id, title: orderTitle(row),
      staff: row.agent_name, machine: row.machine, note: [end.note, end.lastLog].filter(Boolean).join(" · "),
    });
    return end;
  }

  // Busy while an order for this member of staff waits to be delivered, or
  // has started and not ended. Past the run limit it counts as ended even if
  // its floor has gone quiet and never reported the end.
  busy(agentId, now) {
    return Boolean(this.q.busy.get(agentId, now, RUN_LIMIT_MS));
  }

  answer(commandId) {
    return this.q.answer.get(commandId)?.text ?? null;
  }
}

// The decision ledger: who decided what about staff work, and what came of it.
//
// Lines are only ever added. Each is one event about one subject:
//
//   proposal  proposed, changed, approved, declined, status, withdrawn
//             subject "<machine>/<file>"; sha is the text the event was about
//   order     sent, held, signed-off, declined, done, failed, ended
//             subject the work order id (or its all-staff memo batch);
//             ended is the real end of a run: answered, ended without an
//             answer, or no answer after 2 hours (the note says which)
//
// staff is the member of staff the line is about (a proposal's author, an
// order's recipient), so the page can show one person's history.

const EVENTS = {
  proposal: new Set(["proposed", "changed", "approved", "declined", "status", "withdrawn"]),
  order: new Set(["sent", "held", "signed-off", "declined", "done", "failed", "ended"]),
};
const PAGE = 100;

// One ledger title per work order: what was asked, in the Staff page's words.
const ORDER_TITLES = { stop: "Stop", restart: "Start over", direct: "Instructions", broadcast: "All-staff memo" };
export const orderTitle = (row) => [ORDER_TITLES[row.action] || row.action, row.message].filter(Boolean).join(": ");
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;
const text = (v, n) => (typeof v === "string" ? v.replace(CONTROL, "").trim().slice(0, n) || null : null);
// A line's title as the log keeps it; Between staff shows an order not yet logged the same way.
export const cleanTitle = (v) => text(v, 300);

function publicLine(row) {
  return {
    seq: row.seq,
    at: row.at,
    kind: row.kind,
    event: row.event,
    subject: row.subject,
    title: row.title,
    staff: row.staff,
    machine: row.machine,
    by: row.by,
    byName: row.by_name,
    note: row.note,
    sha: row.sha,
  };
}

export class Ledger {
  constructor(db) {
    this.q = {
      add: db.prepare(
        "INSERT INTO ledger (at, kind, event, subject, title, staff, machine, by, by_name, note, sha) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ),
      page: db.prepare(
        "SELECT * FROM ledger WHERE seq < ? AND (? IS NULL OR staff = ?) AND (? IS NULL OR kind = ?) ORDER BY seq DESC LIMIT ?",
      ),
      staff: db.prepare("SELECT staff, COUNT(*) AS n FROM ledger WHERE staff IS NOT NULL GROUP BY staff ORDER BY staff"),
    };
  }

  // by is { username, displayName } for a person, or null for a floor.
  record({ at, kind, event, subject, title, staff = null, machine = null, by = null, note = null, sha = null }) {
    if (!EVENTS[kind]?.has(event)) throw new Error(`unknown ledger event ${kind}/${event}`);
    this.q.add.run(at, kind, event, subject, cleanTitle(title) || subject, text(staff, 64), text(machine, 32),
      by?.username ?? null, by ? by.displayName || by.username : null, text(note, 1000), sha);
  }

  // Newest first, PAGE at a time. before is the last seq the page already has.
  list({ before, staff, kind } = {}) {
    const from = Number.isSafeInteger(Number(before)) && Number(before) > 0 ? Number(before) : Number.MAX_SAFE_INTEGER;
    const who = text(staff, 64);
    const k = EVENTS[kind] ? kind : null;
    const rows = this.q.page.all(from, who, who, k, k, PAGE + 1);
    return {
      lines: rows.slice(0, PAGE).map(publicLine),
      more: rows.length > PAGE,
      staff: this.q.staff.all().map((r) => ({ name: r.staff, lines: r.n })),
    };
  }
}

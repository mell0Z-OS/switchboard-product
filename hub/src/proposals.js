// Action proposals: what staff ask the owner to approve.
//
// Staff that may only look write a proposal file instead of making a change.
// The floor keeps the hub in step with its proposals folder in two steps:
//
//   report { proposals: [{ file, sha }] }   the whole folder, every tick
//     -> { want: [file], decisions: [...] } files the hub lacks or has stale,
//                                           and the owner's decisions
//   report { proposalBodies: [{ file, sha, body, status }] }   one per call
//
// A file missing from the index is gone from the folder and is dropped here.
// The floor writes each decision back as <name>.DECISION.md. Every arrival,
// decision, status note and removal is also written to the decision ledger,
// which keeps them after the proposal itself is gone.

import { createHash } from "node:crypto";
import { tx } from "./db.js";
import { Ledger } from "./ledger.js";

const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}\.md$/;
const SHA = /^[a-f0-9]{64}$/;
const MAX_FILES = 200;
export const MAX_PROPOSAL = 56 * 1024;
const MAX_STATUS = 4 * 1024;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;
const text = (v, n) => (typeof v === "string" ? v.replace(CONTROL, "").slice(0, n) : "");

// The first Markdown heading, else the file name.
function titleOf(body, file) {
  const m = /^#{1,3}\s+(.+)$/m.exec(body);
  return (m ? m[1] : file.replace(/\.md$/, "")).trim().slice(0, 200);
}

// "Risk: high", "**Risk:** low", "- Risk: medium (…)": the first such line.
const RISK = /^[^\w\n]*risk[^\w\n]*(low|medium|high|critical)\b/im;
const riskOf = (body) => RISK.exec(body)?.[1].toLowerCase() ?? null;

// Team files are named <role>-<YYYY-MM-DD>-<topic>.md.
const authorOf = (file) => /^(.+?)-\d{4}-\d{2}-\d{2}-/.exec(file)?.[1].slice(0, 64) ?? null;

function publicProposal(row) {
  return {
    id: `${row.machine}/${row.file}`,
    machine: row.machine,
    file: row.file,
    title: row.title,
    author: row.author,
    body: row.body,
    status: row.status,
    risk: row.risk,
    // The text was rewritten after the owner decided: the decision was about an earlier version.
    changedSinceDecided: Boolean(row.decision && row.decided_sha && row.decided_sha !== row.body_sha),
    updatedAt: row.updated_at,
    decision: row.decision,
    decisionNote: row.decision_note,
    decidedBy: row.decided_by,
    decidedByName: row.decided_name,
    decidedAt: row.decided_at,
  };
}

export class Proposals {
  constructor(db, { clock = Date.now } = {}) {
    this.db = db;
    this.clock = clock;
    this.ledger = new Ledger(db);
    this.q = {
      forMachine: db.prepare("SELECT file, sha, body_sha, decided_sha, title, author, decision, decision_note, decided_name, decided_by, decided_at FROM proposals WHERE machine = ?"),
      drop: db.prepare("DELETE FROM proposals WHERE machine = ? AND file = ?"),
      put: db.prepare(
        "INSERT INTO proposals (machine, file, sha, body_sha, title, author, body, status, risk, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (machine, file) DO UPDATE SET sha = excluded.sha, body_sha = excluded.body_sha, title = excluded.title, author = excluded.author, " +
          "body = excluded.body, status = excluded.status, risk = excluded.risk, updated_at = excluded.updated_at",
      ),
      all: db.prepare("SELECT * FROM proposals ORDER BY updated_at DESC"),
      get: db.prepare("SELECT * FROM proposals WHERE machine = ? AND file = ?"),
      decide: db.prepare(
        "UPDATE proposals SET decision = ?, decision_note = ?, decided_by = ?, decided_name = ?, decided_at = ?, decided_sha = body_sha WHERE machine = ? AND file = ?",
      ),
    };
  }

  // The floor's index of its folder. Returns what to send, and the decisions.
  sync(machine, index) {
    if (!Array.isArray(index) || index.length > MAX_FILES) return { error: "bad_proposals", status: 400 };
    const listed = new Map();
    for (const p of index) {
      if (p && FILE.test(p.file) && SHA.test(p.sha)) listed.set(p.file, p.sha);
    }
    return tx(this.db, () => {
      const have = new Map(this.q.forMachine.all(machine).map((r) => [r.file, r]));
      for (const [file, row] of have) {
        if (listed.has(file)) continue;
        this.q.drop.run(machine, file);
        this.ledger.record({ at: this.clock(), kind: "proposal", event: "withdrawn", subject: `${machine}/${file}`, title: row.title,
          staff: row.author, machine, sha: row.body_sha, note: row.decision ? `Removed from the floor after it was ${row.decision}.` : "Removed from the floor before a decision." });
      }
      const want = [...listed].filter(([file, sha]) => have.get(file)?.sha !== sha).map(([file]) => file);
      const decisions = [...have.values()]
        .filter((r) => r.decision && listed.has(r.file))
        .map((r) => ({ file: r.file, decision: r.decision, note: r.decision_note, by: r.decided_name || r.decided_by, at: r.decided_at, sha: r.decided_sha }));
      return { want, decisions };
    });
  }

  // One proposal's contents, sent after the hub asked for it.
  store(machine, bodies) {
    if (!Array.isArray(bodies)) return { error: "bad_proposals", status: 400 };
    for (const p of bodies) {
      if (!p || !FILE.test(p.file) || !SHA.test(p.sha) || typeof p.body !== "string") continue;
      const body = text(p.body, MAX_PROPOSAL);
      const status = text(p.status, MAX_STATUS) || null;
      const at = this.clock();
      const was = this.q.get.get(machine, p.file);
      const bodySha = createHash("sha256").update(body).digest("hex");
      const line = { at, kind: "proposal", subject: `${machine}/${p.file}`, title: titleOf(body, p.file), staff: authorOf(p.file), machine, sha: bodySha };
      tx(this.db, () => {
        this.q.put.run(machine, p.file, p.sha, bodySha, line.title, line.staff, body, status, riskOf(body), at);
        if (!was) this.ledger.record({ ...line, event: "proposed", note: riskOf(body) ? `Risk: ${riskOf(body)}` : null });
        else if (was.decision && was.body_sha && was.body_sha !== bodySha) this.ledger.record({ ...line, event: "changed", note: `Rewritten after it was ${was.decision}.` });
        if (status?.trim() && status !== was?.status) this.ledger.record({ ...line, event: "status", note: status });
      });
    }
    return { ok: true };
  }

  list() {
    return { proposals: this.q.all.all().map(publicProposal) };
  }

  // One proposal's text, by "<machine>/<file>", or null.
  text(id) {
    const [machine, file] = typeof id === "string" ? id.split("/", 2) : [];
    return this.q.get.get(machine ?? "", file ?? "")?.body ?? null;
  }

  // The owner approves or declines. id is "<machine>/<file>"; by is the person.
  decide({ id, approve, note, by }) {
    const [machine, file] = typeof id === "string" ? id.split("/", 2) : [];
    if (!this.q.get.get(machine ?? "", file ?? "")) return { error: "unknown_proposal", status: 404 };
    const clean = text(note, 1000).trim() || null;
    const verdict = approve ? "approved" : "declined";
    return tx(this.db, () => {
      this.q.decide.run(verdict, clean, by.username, by.displayName || by.username, this.clock(), machine, file);
      const row = this.q.get.get(machine, file);
      this.ledger.record({ at: row.decided_at, kind: "proposal", event: verdict, subject: id, title: row.title, staff: row.author, machine, by, note: clean, sha: row.body_sha });
      return { ok: true, proposal: publicProposal(row) };
    });
  }
}

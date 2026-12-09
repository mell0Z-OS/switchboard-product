// Profiles: what the owner has decided about each thing a floor reports.
//
// The staff test: something is staff only if a model decides its next step, it
// acts, and it can be directed. Everything else a floor finds is equipment.
// A floor cannot judge that, so:
//
//   written in a floor's config, or a Claude Code session  -> staff
//   a systemd service found by discovery                    -> to review
//
// until the owner says otherwise. A decision is kept even while the agent is
// not being reported, so it does not have to be made twice.

import { FACES } from "../public/face.js";

const KINDS = new Set(["staff", "equipment", "ignored"]);
const CONTROL = /[\u0000-\u001f\u007f]/g;
const clip = (v, n) => (typeof v === "string" ? v.replace(CONTROL, "").trim().slice(0, n) || null : null);

export const defaultKind = (source) => (source === "systemd" ? "review" : "staff");

export class Profiles {
  constructor(db, { clock = Date.now } = {}) {
    this.clock = clock;
    this.q = {
      all: db.prepare("SELECT * FROM profiles"),
      get: db.prepare("SELECT * FROM profiles WHERE agent_id = ?"),
      put: db.prepare(
        "INSERT INTO profiles (agent_id, kind, display_name, title, department, note, face, decided_by, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (agent_id) DO UPDATE SET kind = excluded.kind, display_name = excluded.display_name, title = excluded.title, " +
          "department = excluded.department, note = excluded.note, face = excluded.face, decided_by = excluded.decided_by, decided_at = excluded.decided_at",
      ),
      clear: db.prepare("DELETE FROM profiles WHERE agent_id = ?"),
      // Same rule as kindOf: a missing profile is staff unless discovery found a systemd service.
      staffCount: db.prepare(
        "SELECT count(*) AS n FROM agents a LEFT JOIN profiles p ON p.agent_id = a.id " +
          "WHERE COALESCE(p.kind, CASE WHEN a.source = 'systemd' THEN 'review' ELSE 'staff' END) = 'staff'",
      ),
    };
  }

  // How many agents count as staff, for the provider check-in. One query.
  staffCount() {
    return this.q.staffCount.get().n;
  }

  // The emblems the owner has chosen, by agent id. Agents with no emblem are
  // left out: their face is generated from their id, so there is nothing to
  // look up. For the screens' feed, which asks once a poll.
  faces() {
    return new Map(this.q.all.all().filter((p) => p.face).map((p) => [p.agent_id, p.face]));
  }

  // staff | equipment | ignored | review, for an agent row or public agent.
  kindOf(agent) {
    return this.q.get.get(agent.id)?.kind ?? defaultKind(agent.source);
  }

  // Add kind, displayName, title, department, note and face to each public agent.
  decorate(agents) {
    const byId = new Map(this.q.all.all().map((p) => [p.agent_id, p]));
    return agents.map((a) => {
      const p = byId.get(a.id);
      return {
        ...a,
        kind: p?.kind ?? defaultKind(a.source),
        displayName: p?.display_name || a.name,
        title: p?.title ?? null,
        department: p?.department ?? null,
        note: p?.note ?? null,
        // null means the face generated from the agent's id; see public/face.js.
        face: p?.face ?? null,
        decided: Boolean(p),
      };
    });
  }

  // { ok } or { error, status }. who is the signed-in owner's username.
  set(agentId, body, who) {
    const id = typeof agentId === "string" ? agentId.trim().slice(0, 100) : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}\/[a-z0-9-]{1,64}$/.test(id)) return { error: "bad_agent", status: 400 };
    if (body.kind === "review") {
      // Undo a decision: back to whatever discovery suggests.
      this.q.clear.run(id);
      return { ok: true };
    }
    if (!KINDS.has(body.kind)) return { error: "bad_kind", status: 400 };
    // An emblem the hub does not have would draw nothing, so it is refused
    // rather than stored. null is the face generated from the agent's id.
    const face = clip(body.face, 32);
    if (face !== null && !Object.hasOwn(FACES, face)) return { error: "bad_face", status: 400 };
    const staff = body.kind === "staff";
    this.q.put.run(
      id,
      body.kind,
      clip(body.displayName, 64),
      staff ? clip(body.title, 64) : null,
      staff ? clip(body.department, 64) : null,
      staff ? null : clip(body.note, 200),
      // A face is kept whatever the kind: equipment shows in the Directory too.
      face,
      who,
      this.clock(),
    );
    return { ok: true };
  }
}

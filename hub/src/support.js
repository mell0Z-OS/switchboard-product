// Remote support, on the hub's side.
//
// The owner grants a session: a level (view or act) and a length. Only then
// does the hub ask the provider, over its own outbound link, for support
// requests; it carries each one out itself and sends back the answer. The hub
// checks every request against its own grant, whatever the provider says, and
// keeps its own log of what support did. The owner can end it at any time.

import { randomBytes } from "node:crypto";
import { LEVELS, MINUTES, allowed } from "../../shared/support.js";

export class Support {
  constructor(db, { link, run, clock = Date.now }) {
    // run(method, path, body, operator, level) -> { status, body }: the hub app
    // carrying out a request as the support user.
    Object.assign(this, { link, run, clock });
    this.polling = false;
    this.q = {
      active: db.prepare("SELECT * FROM support_grants WHERE ended_at IS NULL ORDER BY created_at DESC LIMIT 1"),
      add: db.prepare("INSERT INTO support_grants (id, level, granted_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)"),
      end: db.prepare("UPDATE support_grants SET ended_at = ?, ended_by = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL"),
      recent: db.prepare("SELECT * FROM support_grants ORDER BY created_at DESC LIMIT 5"),
      log: db.prepare("INSERT INTO support_log (grant_id, at, operator, method, path, status) VALUES (?, ?, ?, ?, ?, ?)"),
      logFor: db.prepare("SELECT * FROM support_log WHERE grant_id = ? ORDER BY at DESC LIMIT 50"),
    };
  }

  // The open grant, or null. A grant past its time is ended here.
  active() {
    const g = this.q.active.get();
    if (!g) return null;
    if (this.clock() >= g.expires_at) {
      this.q.end.run(this.clock(), "time", "expired", g.id);
      this.link.supportEnd({ id: g.id, reason: "expired" }).catch(() => {});
      return null;
    }
    return g;
  }

  view() {
    const g = this.active();
    const shape = (r) => ({
      id: r.id, level: r.level, grantedBy: r.granted_by, createdAt: r.created_at, expiresAt: r.expires_at,
      endedAt: r.ended_at, endedBy: r.ended_by, endReason: r.end_reason,
    });
    return {
      active: g ? { ...shape(g), log: this.q.logFor.all(g.id).map((l) => ({ at: l.at, operator: l.operator, method: l.method, path: l.path, status: l.status })) } : null,
      recent: this.q.recent.all().map(shape),
    };
  }

  // who is the signed-in owner. The provider is told first; if it cannot be
  // reached, nothing is granted.
  async grant({ level, minutes, who }) {
    if (!LEVELS.includes(level)) return { error: "bad_level", status: 400 };
    if (!MINUTES.includes(Number(minutes))) return { error: "bad_length", status: 400 };
    if (this.active()) return { error: "already_open", status: 409 };
    const now = this.clock();
    const g = { id: `sup_${randomBytes(8).toString("hex")}`, level, expiresAt: now + Number(minutes) * 60_000 };
    try {
      await this.link.supportOpen({ id: g.id, level, expiresAt: g.expiresAt, grantedBy: who.displayName || who.username });
    } catch (err) {
      if (err.code === "support_not_allowed") return { error: "support_not_allowed", status: 403, message: err.message };
      return { error: "provider_unreachable", status: 502, message: err.message };
    }
    this.q.add.run(g.id, level, who.username, now, g.expiresAt);
    return { ok: true, id: g.id, expiresAt: g.expiresAt };
  }

  async end(who) {
    const g = this.active();
    if (!g) return { error: "none_open", status: 409 };
    this.q.end.run(this.clock(), who.username, "ended by the owner", g.id);
    await this.link.supportEnd({ id: g.id, reason: "ended by the owner" }).catch(() => {});
    return { ok: true };
  }

  // One round: ask the provider for waiting requests (it holds the question
  // open for a while), carry each out, answer. Runs only while a grant is open.
  async poll() {
    if (this.polling) return;
    const g = this.active();
    if (!g) return;
    this.polling = true;
    try {
      const { requests = [], ended } = await this.link.supportPoll(g.id);
      if (ended) {
        this.q.end.run(this.clock(), "provider", "ended by the provider", g.id);
        return;
      }
      for (const r of requests) {
        const still = this.active();
        let answer;
        if (!still || still.id !== g.id) answer = { status: 403, body: { error: "grant_ended" } };
        else if (!allowed(g.level, r.method, r.path)) answer = { status: 403, body: { error: "not_in_grant" } };
        else answer = await this.run(r.method, r.path, r.body, String(r.operator || "provider"), g.level);
        this.q.log.run(g.id, this.clock(), String(r.operator || "provider").slice(0, 200), r.method, String(r.path).slice(0, 100), answer.status);
        await this.link.supportReply({ id: g.id, reqId: r.reqId, ...answer });
      }
    } catch {
      // The provider is unreachable or slow; the next round tries again.
    } finally {
      this.polling = false;
    }
  }
}

// Remote support, on the provider's side: a relay between an operator and a
// hub whose owner granted a session.
//
// The operator's request waits here until the hub, polling over its own
// outbound link, collects it, carries it out and sends the answer back. No
// connection is ever made to the customer's network. Requests outside the
// grant's level, or after it ends, are refused here; the hub refuses them
// again on its side. Every opening, request and end is recorded.
//
// The queue lives in this process's memory: one backend process per server.

import { randomBytes } from "node:crypto";
import { append, iso } from "./records.js";
import { LEVELS, allowed } from "../../shared/support.js";

const POLL_MS = 20_000;
const ANSWER_MS = 25_000;
const MAX_HOURS = 8;
// A status the operator's response can carry with a JSON body; anything else
// from the hub (204, 304, 1000, junk) becomes 502.
const replyStatus = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 200 && n <= 599 && ![204, 205, 304].includes(n) ? n : 502;
};
export function createSupport({ db, clock = Date.now, pollMs = POLL_MS, answerMs = ANSWER_MS }) {
  // grant id -> { hubId, queue: [request], waiter: resolve | null, pending: Map(reqId -> resolve) }
  // hubId is the only hub allowed to collect, answer or end this slot.
  const live = new Map();
  const slot = (g) => {
    if (!live.has(g.id)) live.set(g.id, { hubId: g.hub_id, queue: [], waiter: null, pending: new Map() });
    return live.get(g.id);
  };
  const ownSlot = (hub, id) => {
    const s = live.get(String(id || ""));
    return s && s.hubId === hub.id ? s : null;
  };
  const close = (id, why) => {
    const s = live.get(id);
    if (!s) return;
    for (const done of s.pending.values()) done({ status: 410, body: { error: "session_ended", why } });
    s.waiter?.({ requests: [], ended: true });
    live.delete(id);
  };

  // The grant if it is open now, else null.
  async function open(id) {
    const res = await db.query("SELECT * FROM support_grants WHERE id = $1 AND ended_at IS NULL", [String(id || "")]);
    const g = res.rows[0];
    if (!g) return null;
    if (new Date(g.expires_at).getTime() <= clock()) {
      await db.query("UPDATE support_grants SET ended_at = now(), end_reason = 'expired' WHERE id = $1 AND ended_at IS NULL", [g.id]);
      await append(db, { actor: "backend", actorKind: "backend", action: "support.end", target: g.tenant_id, detail: { id: g.id, reason: "expired" } });
      close(g.id, "expired");
      return null;
    }
    return g;
  }

  return {
    // ---- the hub ----

    async hubOpen(hub, body) {
      const id = String(body?.id || "");
      if (!/^sup_[0-9a-f]{16}$/.test(id)) return { error: "bad_id", status: 400 };
      if (!LEVELS.includes(body.level)) return { error: "bad_level", status: 400 };
      const ceiling = (await db.query("SELECT support FROM tenants WHERE id = $1", [hub.tenantId])).rows[0]?.support;
      const allows = ceiling === "act" ? LEVELS : ceiling === "view" ? ["view"] : [];
      if (!allows.includes(body.level)) return { error: "support_not_allowed", status: 403 };
      const expires = Number(body.expiresAt);
      if (!Number.isFinite(expires) || expires <= clock() || expires > clock() + MAX_HOURS * 3600_000) return { error: "bad_expiry", status: 400 };
      const by = String(body.grantedBy || "the owner").replace(/[\u0000-\u001f]/g, "").slice(0, 80);
      // Only one open session per hub. Requests waiting on the old one are told it ended.
      const replaced = await db.query("UPDATE support_grants SET ended_at = now(), end_reason = 'replaced' WHERE hub_id = $1 AND ended_at IS NULL RETURNING id", [hub.id]);
      for (const r of replaced.rows) close(r.id, "replaced");
      await db.query(
        "INSERT INTO support_grants (id, hub_id, tenant_id, level, granted_by, expires_at) VALUES ($1, $2, $3, $4, $5, to_timestamp($6 / 1000.0))",
        [id, hub.id, hub.tenantId, body.level, by, expires],
      );
      await append(db, { actor: hub.id, actorKind: "hub", action: "support.open", target: hub.tenantId, detail: { id, level: body.level, grantedBy: by, until: new Date(expires).toISOString() } });
      return { ok: true };
    },

    async hubEnd(hub, body) {
      const id = String(body?.id || "");
      const why = String(body?.reason || "ended").slice(0, 80);
      const res = await db.query(
        "UPDATE support_grants SET ended_at = now(), end_reason = $3 WHERE id = $1 AND hub_id = $2 AND ended_at IS NULL RETURNING tenant_id",
        [id, hub.id, why],
      );
      if (res.rows.length) await append(db, { actor: hub.id, actorKind: "hub", action: "support.end", target: res.rows[0].tenant_id, detail: { id, reason: why } });
      // Another hub's session is left alone, whatever id it sends.
      if (res.rows.length || ownSlot(hub, id)) close(id, why);
      return { ok: true };
    },

    // Held open until a request is waiting, or pollMs passes.
    async hubPoll(hub, id) {
      const g = await open(id);
      if (!g || g.hub_id !== hub.id) return { requests: [], ended: true };
      const s = slot(g);
      if (s.queue.length) return { requests: s.queue.splice(0) };
      s.waiter?.({ requests: [] });
      return new Promise((resolve) => {
        const timer = setTimeout(() => { if (s.waiter === done) s.waiter = null; resolve({ requests: [] }); }, pollMs);
        const done = (out) => { clearTimeout(timer); s.waiter = null; resolve(out); };
        s.waiter = done;
      });
    },

    async hubReply(hub, body) {
      const s = ownSlot(hub, body?.id);
      const done = s?.pending.get(String(body?.reqId || ""));
      if (!done) return { ok: true };
      s.pending.delete(body.reqId);
      done({ status: replyStatus(body.status), body: body.body ?? null });
      return { ok: true };
    },

    // ---- the operator ----

    async list(tenantId) {
      await db.query("UPDATE support_grants SET ended_at = now(), end_reason = 'expired' WHERE ended_at IS NULL AND expires_at <= to_timestamp($1 / 1000.0)", [clock()]);
      const res = await db.query("SELECT * FROM support_grants WHERE tenant_id = $1 ORDER BY opened_at DESC LIMIT 20", [String(tenantId || "")]);
      return {
        sessions: res.rows.map((g) => ({
          id: g.id, hubId: g.hub_id, level: g.level, grantedBy: g.granted_by, openedAt: iso(g.opened_at), expiresAt: iso(g.expires_at),
          endedAt: iso(g.ended_at), endReason: g.end_reason, open: !g.ended_at,
        })),
      };
    },

    // Carry one request through to the hub and wait for its answer.
    async request({ grantId, method, path, body }, operator) {
      const g = await open(grantId);
      if (!g) return { status: 403, body: { error: "no_open_grant" } };
      const verb = method === "POST" ? "POST" : "GET";
      if (!allowed(g.level, verb, String(path || ""))) {
        await append(db, { actor: operator, action: "support.refused", target: g.tenant_id, detail: { id: g.id, method: verb, path: String(path).slice(0, 100) } });
        return { status: 403, body: { error: "not_in_grant", level: g.level } };
      }
      const reqId = `req_${randomBytes(8).toString("hex")}`;
      const s = slot(g);
      const req = { reqId, method: verb, path, body: verb === "POST" ? body ?? {} : undefined, operator };
      // On timeout a request still queued is withdrawn, so the hub never
      // carries out something the operator was told failed. One the hub has
      // already collected may still run: delivered says which, so the
      // operator knows whether a retry could do it twice.
      const answer = new Promise((resolve) => {
        s.pending.set(reqId, resolve);
        setTimeout(() => {
          if (!s.pending.delete(reqId)) return;
          const queued = s.queue.indexOf(req);
          if (queued >= 0) s.queue.splice(queued, 1);
          resolve({ status: 504, body: { error: "hub_did_not_answer", delivered: queued < 0 } });
        }, answerMs);
      });
      if (s.waiter) s.waiter({ requests: [req] });
      else s.queue.push(req);
      const out = await answer;
      await append(db, { actor: operator, action: "support.request", target: g.tenant_id, detail: { id: g.id, method: verb, path: String(path).slice(0, 100), status: out.status } });
      return out;
    },
  };
}

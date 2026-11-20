// Diagnostics bundles: received from hubs whose owner chose to send one,
// listed and read by operators. Every receipt and every read is recorded.
// There is no route that asks a hub for anything.

import { randomBytes } from "node:crypto";
import { append } from "./records.js";

export const KEEP_DAYS = 30;
const iso = (d) => (d == null ? null : d instanceof Date ? d.toISOString() : String(d));
const clip = (v, n) => (typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim().slice(0, n) : "");

export function createDiagnostics({ db }) {
  return {
    // hub is { id, tenantId } from the credential check.
    async receive(hub, body) {
      const bundle = body?.bundle;
      if (!bundle || typeof bundle !== "object" || Array.isArray(bundle) || bundle.bundle !== 1) return { error: "bad_bundle", status: 400 };
      const sentBy = clip(body.sentBy, 80) || "the owner";
      const note = clip(body.note, 1000) || null;
      const text = JSON.stringify(bundle);
      const id = `diag_${randomBytes(8).toString("hex")}`;
      await db.query(
        "INSERT INTO diagnostics (id, hub_id, tenant_id, sent_by, note, bundle, size) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)",
        [id, hub.id, hub.tenantId, sentBy, note, text, text.length],
      );
      await append(db, { actor: hub.id, actorKind: "hub", action: "diagnostics.receive", target: hub.tenantId, detail: { id, sentBy, size: text.length } });
      return { ok: true, id };
    },

    // Without the bundles themselves.
    async list(tenantId) {
      const res = await db.query(
        "SELECT id, hub_id, received_at, sent_by, note, size FROM diagnostics WHERE tenant_id = $1 ORDER BY received_at DESC",
        [String(tenantId || "")],
      );
      return {
        diagnostics: res.rows.map((r) => ({ id: r.id, hubId: r.hub_id, receivedAt: iso(r.received_at), sentBy: r.sent_by, note: r.note, size: r.size })),
        keepDays: KEEP_DAYS,
      };
    },

    // One bundle, for an operator. Recorded every time.
    async read(id, actor) {
      const res = await db.query("SELECT * FROM diagnostics WHERE id = $1", [String(id || "")]);
      if (!res.rows.length) return { error: "unknown_diagnostics", status: 404 };
      const r = res.rows[0];
      await append(db, { actor, action: "diagnostics.read", target: r.tenant_id, detail: { id: r.id } });
      return { id: r.id, hubId: r.hub_id, tenantId: r.tenant_id, receivedAt: iso(r.received_at), sentBy: r.sent_by, note: r.note, bundle: r.bundle };
    },

    async expire(now = new Date()) {
      const res = await db.query(
        "DELETE FROM diagnostics WHERE received_at < $1::timestamptz - make_interval(days => $2::int) RETURNING id, tenant_id",
        [now.toISOString(), KEEP_DAYS],
      );
      for (const r of res.rows) {
        await append(db, { actor: "backend", actorKind: "backend", action: "diagnostics.expire", target: r.tenant_id, detail: { id: r.id } });
      }
      return res.rows.map((r) => r.id);
    },
  };
}

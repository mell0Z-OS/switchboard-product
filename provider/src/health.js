// Site health. Hubs check in over their outbound link; a hub that stays
// silent past the threshold gets a "quiet" alert, which closes by itself when
// the hub is heard from again.
//
// What a check-in may carry is fixed here: the hub's version and how many
// floors and staff it has. Anything else in the body is dropped, so a hub
// cannot send business data to the provider even by mistake.

import { append } from "./records.js";

const iso = (d) => (d == null ? null : d instanceof Date ? d.toISOString() : String(d));
const count = (v) => (Number.isInteger(v) && v >= 0 && v <= 100_000 ? v : null);
const version = (v) => (typeof v === "string" && /^[\w.+-]{1,40}$/.test(v) ? v : null);

export function createHealth({ db, quietAfterMin = 10, clock = Date.now }) {
  const at = (ms = clock()) => new Date(ms).toISOString();
  const quietMs = quietAfterMin * 60_000;

  return {
    quietAfterMin,

    // hub is { id, tenantId } from the credential check.
    async checkin(hub, body = {}) {
      const now = at();
      await db.query(
        "UPDATE hubs SET last_checkin = $2, floor_count = $3, staff_count = $4, hub_version = COALESCE($5, hub_version) WHERE id = $1",
        [hub.id, now, count(body.floors), count(body.staff), version(body.hubVersion)],
      );
      const closed = await db.query(
        "UPDATE alerts SET closed_at = $2 WHERE hub_id = $1 AND closed_at IS NULL RETURNING id, opened_at",
        [hub.id, now],
      );
      for (const a of closed.rows) {
        await append(db, { actor: "backend", actorKind: "backend", action: "alert.close", target: hub.id, detail: { tenant: hub.tenantId, kind: "quiet", openedAt: iso(a.opened_at) } });
      }
      return { ok: true, at: now, quietAfterMin };
    },

    // Open an alert for every enrolled hub that has been silent too long. A hub
    // that never checked in is measured from when it enrolled.
    async sweep() {
      const now = clock();
      const opened = await db.query(
        "INSERT INTO alerts (hub_id, tenant_id, kind, opened_at, last_seen) " +
          "SELECT h.id, h.tenant_id, 'quiet', $1, h.last_checkin FROM hubs h " +
          "WHERE h.revoked_at IS NULL AND COALESCE(h.last_checkin, h.enrolled_at) < $2 " +
          "AND NOT EXISTS (SELECT 1 FROM alerts a WHERE a.hub_id = h.id AND a.kind = 'quiet' AND a.closed_at IS NULL) " +
          "ON CONFLICT DO NOTHING RETURNING hub_id, tenant_id, last_seen",
        [at(now), at(now - quietMs)],
      );
      for (const a of opened.rows) {
        await append(db, { actor: "backend", actorKind: "backend", action: "alert.open", target: a.hub_id, detail: { tenant: a.tenant_id, kind: "quiet", lastSeen: iso(a.last_seen) } });
      }
      // A revoked hub cannot check in, so its alert would never close by itself.
      await db.query(
        "UPDATE alerts SET closed_at = $1 WHERE closed_at IS NULL AND hub_id IN (SELECT id FROM hubs WHERE revoked_at IS NOT NULL)",
        [at(now)],
      );
      return opened.rows.map((a) => a.hub_id);
    },

    // Everything the console's Site health view shows.
    async overview() {
      const res = await db.query(
        "SELECT h.id, h.tenant_id, t.name AS tenant_name, t.channel, h.hub_version, h.enrolled_at, h.last_checkin, h.floor_count, h.staff_count, " +
          "a.opened_at AS quiet_since " +
          "FROM hubs h JOIN tenants t ON t.id = h.tenant_id " +
          "LEFT JOIN alerts a ON a.hub_id = h.id AND a.kind = 'quiet' AND a.closed_at IS NULL " +
          "WHERE h.revoked_at IS NULL ORDER BY (a.opened_at IS NULL), t.name, h.enrolled_at",
      );
      const hubs = res.rows.map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        tenant: r.tenant_name,
        channel: r.channel,
        version: r.hub_version,
        enrolledAt: iso(r.enrolled_at),
        lastCheckin: iso(r.last_checkin),
        floors: r.floor_count,
        staff: r.staff_count,
        quietSince: iso(r.quiet_since),
        state: r.quiet_since ? "Quiet" : r.last_checkin ? "Live" : "Waiting for first check-in",
      }));
      return { hubs, alerts: hubs.filter((h) => h.quietSince), quietAfterMin, now: at() };
    },
  };
}

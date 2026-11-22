// Records: the append-only log. Every action in the console or the backend
// goes through append(). Nothing here updates or deletes; the database refuses
// both (migrations/001_records.sql).

const ACTOR_KINDS = new Set(["operator", "backend", "hub"]);
const ACTION = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

// Timestamps come back as Date from Postgres and as a string from some drivers.
export const iso = (d) => (d == null ? null : d instanceof Date ? d.toISOString() : String(d));

function row(r) {
  return {
    id: String(r.id),
    at: iso(r.at),
    actor: r.actor,
    actorKind: r.actor_kind,
    action: r.action,
    target: r.target,
    detail: r.detail,
  };
}

// action is dotted lower case: "console.sign_in", "tenant.create".
export async function append(db, { actor, actorKind = "operator", action, target = null, detail = {} }) {
  if (typeof actor !== "string" || !actor) throw new Error("record needs an actor");
  if (!ACTOR_KINDS.has(actorKind)) throw new Error(`unknown actor kind: ${actorKind}`);
  if (!ACTION.test(action || "")) throw new Error(`record action not understood: ${action}`);
  const res = await db.query(
    "INSERT INTO records (actor, actor_kind, action, target, detail) VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING *",
    [actor, actorKind, action, target, JSON.stringify(detail ?? {})],
  );
  return row(res.rows[0]);
}

// Newest first. before is a record id to page back from.
export async function list(db, { before = null, limit = 50 } = {}) {
  const n = Math.min(200, Math.max(1, Number(limit) || 50));
  const cursor = before != null && /^\d{1,18}$/.test(String(before)) ? String(before) : null;
  const res = cursor
    ? await db.query("SELECT * FROM records WHERE id < $1::bigint ORDER BY id DESC LIMIT $2", [cursor, n + 1])
    : await db.query("SELECT * FROM records ORDER BY id DESC LIMIT $1", [n + 1]);
  const rows = res.rows.slice(0, n).map(row);
  return { records: rows, next: res.rows.length > n ? rows.at(-1).id : null };
}

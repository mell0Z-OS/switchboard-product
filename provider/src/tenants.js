// Tenants and enrolment.
//
// A tenant is created in the console. That produces a one-time install code.
// The customer's hub swaps the code for its own credential (enrol), and the
// code is spent. A hub's credential can be revoked alone.
//
// Codes and credentials are stored only as SHA-256 hashes: both are long random
// strings, shown once.

import { createHash, randomBytes, randomInt } from "node:crypto";
import { append, iso } from "./records.js";

export const hash = (secret) => createHash("sha256").update(secret).digest("hex");

const CONTROL = /[\u0000-\u001f\u007f]/g;
const clip = (v, n) => (typeof v === "string" ? v.replace(CONTROL, "").trim().slice(0, n) : "");

async function expireOpenCodes(db, tenantId) {
  await db.query(
    "UPDATE install_codes SET expires_at = now() WHERE tenant_id = $1 AND used_at IS NULL AND expires_at > now()",
    [tenantId],
  );
}

// No 0/O, 1/I/L: a code is read aloud or typed from a screen.
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_GROUPS = 5;
const CODE_GROUP_LEN = 5;

export function newCode() {
  const groups = [];
  for (let g = 0; g < CODE_GROUPS; g++) {
    let s = "";
    for (let i = 0; i < CODE_GROUP_LEN; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    groups.push(s);
  }
  return groups.join("-");
}

// Accept what a person types: any case, spaces or dashes anywhere.
export function normaliseCode(input) {
  if (typeof input !== "string") return null;
  const raw = input.toUpperCase().replace(/[\s-]/g, "");
  if (raw.length !== CODE_GROUPS * CODE_GROUP_LEN || [...raw].some((ch) => !CODE_ALPHABET.includes(ch))) return null;
  return raw.match(new RegExp(`.{${CODE_GROUP_LEN}}`, "g")).join("-");
}

const LOGO = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/;
const MAX_LOGO = 40_000;

function tenantInput(body) {
  const name = clip(body.name, 80);
  if (!name) return { error: "name_required" };
  const accent = clip(body.accent, 7).toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(accent)) return { error: "accent_invalid" };
  const contactName = clip(body.contactName, 80);
  const contactEmail = clip(body.contactEmail, 200).toLowerCase();
  if (!contactName) return { error: "contact_name_required" };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) return { error: "contact_email_invalid" };
  let logo = null;
  if (body.logo != null && body.logo !== "") {
    if (typeof body.logo !== "string" || body.logo.length > MAX_LOGO || !LOGO.test(body.logo)) return { error: "logo_invalid" };
    logo = body.logo;
  }
  return { name, accent, logo, contactName, contactEmail };
}

function publicTenant(r) {
  return {
    id: r.id,
    name: r.name,
    accent: r.accent,
    logo: r.logo,
    contactName: r.contact_name,
    contactEmail: r.contact_email,
    support: r.support,
    channel: r.channel,
    createdAt: iso(r.created_at),
    createdBy: r.created_by,
    archivedAt: iso(r.archived_at),
    archivedBy: r.archived_by ?? null,
  };
}

const SUPPORT_LEVELS = new Set(["off", "diagnostics", "view", "act"]);

export function createTenants({ db, codeDays = 7, publicUrl = "" }) {
  // What the customer runs on the machine that will be the hub.
  const installCommand = (code) => `curl -fsSL ${publicUrl || "https://<your backend>"}/install.sh | sudo sh -s -- hub --code ${code}`;

  // q is the database or, inside db.tx, { query } on the transaction.
  async function issueCode(q, tenantId, actor) {
    const code = newCode();
    const res = await q.query(
      "INSERT INTO install_codes (code_hash, tenant_id, created_by, expires_at) " +
        "VALUES ($1, $2, $3, now() + make_interval(days => $4::int)) RETURNING expires_at",
      [hash(code), tenantId, actor, codeDays],
    );
    await append(q, { actor, action: "install_code.issue", target: tenantId, detail: { expiresAt: iso(res.rows[0].expires_at) } });
    return { code, expiresAt: iso(res.rows[0].expires_at), command: installCommand(code) };
  }

  async function revoke(q, hubId, actor) {
    const res = await q.query(
      "UPDATE hubs SET revoked_at = now(), revoked_by = $2 WHERE id = $1 AND revoked_at IS NULL RETURNING tenant_id",
      [String(hubId || ""), actor],
    );
    if (!res.rows.length) return { error: "unknown_hub", status: 404 };
    await append(q, { actor, action: "hub.revoke", target: hubId, detail: { tenant: res.rows[0].tenant_id } });
    return { ok: true };
  }

  // Changes of several statements commit together or not at all.
  const inTx = (fn) => db.tx((query) => fn({ query }));

  return {
    // { tenant, install: { code, expiresAt, command } } or { error }.
    async create(body, actor) {
      const input = tenantInput(body);
      if (input.error) return { error: input.error, status: 400 };
      const id = `ten_${randomBytes(8).toString("hex")}`;
      return inTx(async (q) => {
        const res = await q.query(
          "INSERT INTO tenants (id, name, accent, logo, contact_name, contact_email, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *",
          [id, input.name, input.accent, input.logo, input.contactName, input.contactEmail, actor],
        );
        await append(q, { actor, action: "tenant.create", target: id, detail: { name: input.name } });
        return { tenant: publicTenant(res.rows[0]), install: await issueCode(q, id, actor) };
      });
    },

    // Omitted fields stay as they are. logo: null clears the logo.
    async update(tenantId, body, actor) {
      const id = String(tenantId || "");
      const found = await db.query("SELECT * FROM tenants WHERE id = $1", [id]);
      if (!found.rows.length) return { error: "unknown_tenant", status: 404 };
      const current = found.rows[0];
      const input = tenantInput({
        name: body.name !== undefined ? body.name : current.name,
        accent: body.accent !== undefined ? body.accent : current.accent,
        contactName: body.contactName !== undefined ? body.contactName : current.contact_name,
        contactEmail: body.contactEmail !== undefined ? body.contactEmail : current.contact_email,
        logo: body.logo !== undefined ? body.logo : current.logo,
      });
      if (input.error) return { error: input.error, status: 400 };
      let support = current.support;
      if (body.support !== undefined) {
        if (!SUPPORT_LEVELS.has(body.support)) return { error: "support_invalid", status: 400 };
        support = body.support;
      }
      const detail = {};
      if (input.name !== current.name) detail.name = input.name;
      if (input.accent !== current.accent) detail.accent = input.accent;
      if (input.contactName !== current.contact_name) detail.contactName = input.contactName;
      if (input.contactEmail !== current.contact_email) detail.contactEmail = input.contactEmail;
      if (support !== current.support) detail.support = support;
      if (input.logo !== current.logo) detail.logo = input.logo ? "set" : "cleared";
      const res = await db.query(
        "UPDATE tenants SET name = $2, accent = $3, logo = $4, contact_name = $5, contact_email = $6, support = $7 WHERE id = $1 RETURNING *",
        [id, input.name, input.accent, input.logo, input.contactName, input.contactEmail, support],
      );
      if (Object.keys(detail).length) await append(db, { actor, action: "tenant.update", target: id, detail });
      return { tenant: publicTenant(res.rows[0]) };
    },

    // Soft delete. Hubs are revoked, unused codes expire, history stays.
    async archive(tenantId, actor) {
      const id = String(tenantId || "");
      return inTx(async (q) => {
        const res = await q.query(
          "UPDATE tenants SET archived_at = now(), archived_by = $2 WHERE id = $1 AND archived_at IS NULL RETURNING id",
          [id, actor],
        );
        if (!res.rows.length) {
          const found = await q.query("SELECT id FROM tenants WHERE id = $1", [id]);
          if (!found.rows.length) return { error: "unknown_tenant", status: 404 };
          return { error: "archived_tenant", status: 409 };
        }
        const hubs = await q.query("SELECT id FROM hubs WHERE tenant_id = $1 AND revoked_at IS NULL", [id]);
        for (const hub of hubs.rows) await revoke(q, hub.id, actor);
        await expireOpenCodes(q, id);
        await append(q, { actor, action: "tenant.archive", target: id, detail: { hubs: hubs.rows.length } });
        return { ok: true };
      });
    },

    // A fresh code for an existing tenant; unused older codes stop working.
    async reissue(tenantId, actor) {
      const found = await db.query("SELECT id, archived_at FROM tenants WHERE id = $1", [String(tenantId || "")]);
      if (!found.rows.length) return { error: "unknown_tenant", status: 404 };
      if (found.rows[0].archived_at) return { error: "archived_tenant", status: 409 };
      return inTx(async (q) => {
        await expireOpenCodes(q, tenantId);
        return { install: await issueCode(q, tenantId, actor) };
      });
    },

    async list() {
      const res = await db.query(
        "SELECT t.*, " +
          "(SELECT count(*) FROM hubs h WHERE h.tenant_id = t.id AND h.revoked_at IS NULL) AS hubs, " +
          "(SELECT count(*) FROM install_codes c WHERE c.tenant_id = t.id AND c.used_at IS NULL AND c.expires_at > now()) AS open_codes, " +
          "(SELECT count(*) FROM hubs h WHERE h.tenant_id = t.id AND h.revoked_at IS NULL AND h.last_checkin IS NOT NULL AND h.floor_count >= 1) AS reporting, " +
          "(SELECT count(*) FROM alerts a JOIN hubs h ON h.id = a.hub_id WHERE a.tenant_id = t.id AND a.closed_at IS NULL AND h.revoked_at IS NULL) AS quiet " +
          "FROM tenants t ORDER BY (t.archived_at IS NOT NULL), t.created_at DESC, t.id",
      );
      return {
        tenants: res.rows.map((r) => {
          const hubs = Number(r.hubs);
          const openCodes = Number(r.open_codes);
          // Live: a hub has checked in and at least one floor reports to it.
          const status = r.archived_at ? "Archived"
            : Number(r.quiet) > 0 ? "Quiet"
            : Number(r.reporting) > 0 ? "Live"
              : hubs > 0 ? "Enrolled" : openCodes > 0 ? "Waiting for install" : "No valid code";
          return { ...publicTenant(r), logo: undefined, hubs, openCodes, status };
        }),
      };
    },

    async get(tenantId) {
      const res = await db.query("SELECT * FROM tenants WHERE id = $1", [String(tenantId || "")]);
      if (!res.rows.length) return { error: "unknown_tenant", status: 404 };
      const hubs = await db.query("SELECT * FROM hubs WHERE tenant_id = $1 ORDER BY enrolled_at DESC", [tenantId]);
      const codes = await db.query(
        "SELECT created_at, created_by, expires_at, used_at, (used_at IS NULL AND expires_at > now()) AS open " +
          "FROM install_codes WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 10",
        [tenantId],
      );
      return {
        tenant: publicTenant(res.rows[0]),
        hubs: hubs.rows.map((h) => ({
          id: h.id, enrolledAt: iso(h.enrolled_at), version: h.hub_version, revokedAt: iso(h.revoked_at), revokedBy: h.revoked_by,
          lastCheckin: iso(h.last_checkin), floors: h.floor_count, staff: h.staff_count,
        })),
        codes: codes.rows.map((c) => ({
          createdAt: iso(c.created_at), createdBy: c.created_by, expiresAt: iso(c.expires_at), usedAt: iso(c.used_at),
          state: c.used_at ? "Used" : c.open ? "Waiting" : "Expired",
        })),
      };
    },

    // Hub → backend. Spends the code and returns the hub's credential, once.
    // The spend and the hub row commit together. If the hub dies after that
    // and before it stores the credential, the operator issues a new code.
    async enrol({ code, hubVersion, replaceCredential, shipToken }) {
      const clean = normaliseCode(code);
      if (!clean) return { error: "bad_code", status: 401 };
      if (shipToken !== undefined && (typeof shipToken !== "string" || shipToken.length < 20 || shipToken.length > 200)) return { error: "bad_code", status: 401 };
      const codeHash = hash(clean);
      const shipHash = shipToken === undefined ? null : hash(shipToken);
      return db.tx(async (query) => {
        const txDb = { query };
        // One statement, so two hubs racing with the same code cannot both win.
        // Spend only a code whose tenant is still live, so an archived tenant
        // cannot consume a code. The used_at check stays in this one statement.
        const spent = await query(
          "UPDATE install_codes AS c SET used_at = now() FROM tenants AS t " +
            "WHERE c.code_hash = $1 AND c.used_at IS NULL AND c.expires_at > now() " +
            "AND t.id = c.tenant_id AND t.archived_at IS NULL " +
            "AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM ship_tokens s WHERE s.token_hash = $2 AND s.tenant_id = c.tenant_id)) RETURNING c.tenant_id",
          [codeHash, shipHash],
        );
        if (!spent.rows.length) {
          const why = await query(
            "SELECT t.archived_at FROM install_codes c JOIN tenants t ON t.id = c.tenant_id " +
              "WHERE c.code_hash = $1 AND c.used_at IS NULL",
            [codeHash],
          );
          if (why.rows[0]?.archived_at) return { error: "archived_tenant", status: 409 };
          return { error: "bad_code", status: 401 };
        }
        const tenantId = spent.rows[0].tenant_id;
        const hubId = `hub_${randomBytes(8).toString("hex")}`;
        const credential = randomBytes(32).toString("base64url");
        const version = clip(hubVersion, 40) || null;
        await query("INSERT INTO hubs (id, tenant_id, credential_hash, hub_version) VALUES ($1, $2, $3, $4)", [hubId, tenantId, hash(credential), version]);
        await append(txDb, { actor: hubId, actorKind: "hub", action: "hub.enrol", target: tenantId, detail: { version } });
        // A hub that still holds a live credential (--replace) proves it by
        // sending that secret. Retire that hub so the old bearer stops working.
        // A secret for a different tenant is ignored.
        if (typeof replaceCredential === "string" && replaceCredential.length >= 24) {
          const gone = await query(
            "UPDATE hubs SET revoked_at = now(), revoked_by = $2 WHERE credential_hash = $1 AND tenant_id = $3 AND revoked_at IS NULL AND id <> $2 RETURNING id",
            [hash(replaceCredential), hubId, tenantId],
          );
          if (gone.rows.length) {
            await append(txDb, { actor: hubId, actorKind: "hub", action: "hub.revoke", target: gone.rows[0].id, detail: { tenant: tenantId, replaced: true } });
          }
        }
        const t = (await query("SELECT * FROM tenants WHERE id = $1", [tenantId])).rows[0];
        return { hubId, credential, tenant: { id: t.id, name: t.name, accent: t.accent, logo: t.logo } };
      });
    },

    // A token for the Pi in the box. Shown once. Replaces any token this tenant
    // already had, so a Pi prepared earlier stops being able to arrive.
    async issueShip(tenantId, actor) {
      const id = String(tenantId || "");
      const found = await db.query("SELECT id, archived_at FROM tenants WHERE id = $1", [id]);
      if (!found.rows.length) return { error: "unknown_tenant", status: 404 };
      if (found.rows[0].archived_at) return { error: "archived_tenant", status: 409 };
      const token = randomBytes(32).toString("base64url");
      return inTx(async (q) => {
        await q.query("DELETE FROM ship_tokens WHERE tenant_id = $1", [id]);
        await q.query("INSERT INTO ship_tokens (token_hash, tenant_id, created_by) VALUES ($1, $2, $3)", [hash(token), id, actor]);
        await append(q, { actor, action: "tenant.ship", target: id });
        return { token };
      });
    },

    // The live tenant a ship token names, or null. The token is not a credential.
    async tenantForShip(token) {
      if (typeof token !== "string" || token.length < 20 || token.length > 200) return null;
      const res = await db.query(
        "SELECT t.* FROM ship_tokens s JOIN tenants t ON t.id = s.tenant_id " +
          "WHERE s.token_hash = $1 AND t.archived_at IS NULL",
        [hash(token)],
      );
      return res.rows[0] || null;
    },

    async noteArrival(tenantId) {
      await db.query("UPDATE ship_tokens SET arrived_at = COALESCE(arrived_at, now()) WHERE tenant_id = $1", [tenantId]);
    },

    revokeHub: (hubId, actor) => revoke(db, hubId, actor),

    // The hub a credential belongs to, or null. Used by every later hub call.
    async hubFor(request) {
      const m = /^Bearer (\S{24,})$/.exec(request.headers.get("authorization") || "");
      if (!m) return null;
      const res = await db.query("SELECT id, tenant_id FROM hubs WHERE credential_hash = $1 AND revoked_at IS NULL", [hash(m[1])]);
      return res.rows.length ? { id: res.rows[0].id, tenantId: res.rows[0].tenant_id } : null;
    },
  };
}

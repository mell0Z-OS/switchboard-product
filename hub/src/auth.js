// Two kinds of caller, the same split as the lab:
//
//  floors   POST /api/report with "Authorization: Bearer <token>". Each floor
//           has its own token, so it can only write its own machine and can be
//           revoked alone. Only the SHA-256 of a token is stored.
//
//  viewers  every other /api route. Phase 1 has no accounts yet, so a viewer
//           presents the hub's admin token as a bearer. Phase 2 replaces this
//           with local sign-in (owner and manager). With no admin token set,
//           viewer routes fail closed.
//
// devNoAuth lets a browser on the hub machine itself (loopback) through with
// no token. It is for development only: behind a local reverse proxy every
// request looks like loopback.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const FLOOR_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const BEARER = /^Bearer (\S{24,})$/;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export const hashToken = (token) => createHash("sha256").update(token).digest("hex");
const newToken = () => randomBytes(32).toString("base64url");

function bearer(request) {
  const m = BEARER.exec(request.headers.get("authorization") || "");
  return m ? m[1] : null;
}

export class Auth {
  constructor(db, { devNoAuth = false } = {}) {
    this.db = db;
    this.devNoAuth = devNoAuth;
    this.q = {
      floorByHash: db.prepare("SELECT id FROM floors WHERE token_hash = ? AND revoked_at IS NULL"),
      putFloor: db.prepare(
        "INSERT INTO floors (id, token_hash, created_at) VALUES (?, ?, ?) " +
          "ON CONFLICT (id) DO UPDATE SET token_hash = excluded.token_hash, revoked_at = NULL",
      ),
      revokeFloor: db.prepare("UPDATE floors SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL"),
      floors: db.prepare("SELECT id, created_at, revoked_at, last_report FROM floors ORDER BY id"),
      meta: db.prepare("SELECT value FROM meta WHERE key = ?"),
      putMeta: db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value"),
    };
  }

  // Floor id this bearer token may speak for, or null.
  floorFor(request) {
    const token = bearer(request);
    if (!token) return null;
    return this.q.floorByHash.get(hashToken(token))?.id ?? null;
  }

  // info.remoteAddress is the socket peer, set by the HTTP adapter.
  viewerOk(request, info = {}) {
    if (this.devNoAuth && LOOPBACK.has(info.remoteAddress)) return true;
    const token = bearer(request);
    const want = this.q.meta.get("admin_token_hash")?.value;
    if (!token || !want) return false;
    return timingSafeEqual(Buffer.from(hashToken(token), "hex"), Buffer.from(want, "hex"));
  }

  // Enrol a floor, or rotate the token of an existing one. Returns the token;
  // it is shown once and cannot be read back.
  addFloor(id, now = Date.now()) {
    if (!FLOOR_ID.test(id || "")) throw new Error("floor id must be 1-32 characters: letters, digits, _ or -");
    const token = newToken();
    this.q.putFloor.run(id, hashToken(token), now);
    return token;
  }

  // Register a token that already exists (moving a lab machine to the hub
  // without touching its token file).
  importFloor(id, token, now = Date.now()) {
    if (!FLOOR_ID.test(id || "")) throw new Error("floor id must be 1-32 characters: letters, digits, _ or -");
    if (typeof token !== "string" || !/^\S{24,}$/.test(token)) throw new Error("token must be at least 24 characters with no spaces");
    this.q.putFloor.run(id, hashToken(token), now);
  }

  revokeFloor(id, now = Date.now()) {
    return this.q.revokeFloor.run(now, id).changes > 0;
  }

  floors() {
    return this.q.floors.all().map((r) => ({ id: r.id, createdAt: r.created_at, revokedAt: r.revoked_at, lastReport: r.last_report }));
  }

  // Create or replace the admin token. Returns it once.
  resetAdminToken() {
    const token = newToken();
    this.q.putMeta.run("admin_token_hash", hashToken(token));
    return token;
  }
}

// Two kinds of caller, the same split as the lab:
//
//  floors   POST /api/report with "Authorization: Bearer <token>". Each floor
//           has its own token, so it can only write its own machine and can be
//           revoked alone. Only the SHA-256 of a token is stored.
//
//  people   every other /api route. A person signs in with a username and
//           password and gets a session cookie. Accounts live on the hub; there
//           are two roles, owner and manager. With no accounts, nobody gets in.
//
// devNoAuth lets a browser on the hub machine itself (loopback) through as an
// owner with no sign-in. It is for development only: behind a local reverse
// proxy every request looks like loopback.

import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);

const FLOOR_ID = /^(?!subcontractors$)[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/i;
const USERNAME = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const BEARER = /^Bearer (\S{24,})$/;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const ROLES = new Set(["owner", "manager"]);

export const COOKIE = "wr_session";
export const SESSION_MS = 14 * 24 * 3600_000;
export const MIN_PASSWORD = 10;
const MAX_PASSWORD = 200;

// Failed sign-ins allowed per window before further tries are refused.
const WINDOW_MS = 10 * 60_000;
const MAX_PER_USER = 8;
const MAX_PER_ADDRESS = 30;

const SCRYPT = { N: 16384, r: 8, p: 1 };
const KEY_LEN = 32;

export const hashToken = (token) => createHash("sha256").update(token).digest("hex");
const newToken = () => randomBytes(32).toString("base64url");

function bearer(request) {
  const m = BEARER.exec(request.headers.get("authorization") || "");
  return m ? m[1] : null;
}

function cookie(request, name) {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, KEY_LEN, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, N, r, p, salt, key] = String(stored).split("$");
  if (scheme !== "scrypt" || !key) return false;
  const want = Buffer.from(key, "base64url");
  const got = await scryptAsync(password, Buffer.from(salt, "base64url"), want.length, { N: Number(N), r: Number(r), p: Number(p) });
  return timingSafeEqual(got, want);
}

// Checked when a sign-in names nobody, so a wrong username takes as long as a
// wrong password.
const DUMMY_HASH = await hashPassword(newToken());

function checkPassword(password) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD) {
    throw new Error(`password must be at least ${MIN_PASSWORD} characters`);
  }
  if (password.length > MAX_PASSWORD) throw new Error(`password must be at most ${MAX_PASSWORD} characters`);
}

const publicUser = (row) => ({ username: row.username, displayName: row.display_name, role: row.role });

export class Auth {
  constructor(db, { devNoAuth = false, clock = Date.now } = {}) {
    this.db = db;
    this.devNoAuth = devNoAuth;
    this.clock = clock;
    this.failures = new Map();
    this.q = {
      floorByHash: db.prepare("SELECT id FROM floors WHERE token_hash = ? AND revoked_at IS NULL"),
      putFloor: db.prepare(
        "INSERT INTO floors (id, token_hash, created_at) VALUES (?, ?, ?) " +
          "ON CONFLICT (id) DO UPDATE SET token_hash = excluded.token_hash, revoked_at = NULL",
      ),
      newFloor: db.prepare("INSERT INTO floors (id, token_hash, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING"),
      floorById: db.prepare("SELECT id FROM floors WHERE id = ?"),
      revokeFloor: db.prepare("UPDATE floors SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL"),
      floors: db.prepare("SELECT id, created_at, revoked_at, last_report FROM floors ORDER BY id"),

      user: db.prepare("SELECT * FROM users WHERE username = ?"),
      users: db.prepare("SELECT username, display_name, role, created_at, disabled_at FROM users ORDER BY username"),
      addUser: db.prepare("INSERT INTO users (username, display_name, role, password_hash, created_at) VALUES (?, ?, ?, ?, ?)"),
      setPassword: db.prepare("UPDATE users SET password_hash = ? WHERE id = ?"),
      setDisabled: db.prepare("UPDATE users SET disabled_at = ? WHERE id = ?"),
      addSession: db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)"),
      session: db.prepare(
        "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id " +
          "WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled_at IS NULL",
      ),
      dropSession: db.prepare("DELETE FROM sessions WHERE token_hash = ?"),
      dropUserSessions: db.prepare("DELETE FROM sessions WHERE user_id = ?"),
      dropExpired: db.prepare("DELETE FROM sessions WHERE expires_at <= ?"),
    };
  }

  // ---- floors ----

  // Floor id this bearer token may speak for, or null.
  floorFor(request) {
    const token = bearer(request);
    if (!token) return null;
    return this.q.floorByHash.get(hashToken(token))?.id ?? null;
  }

  // Enrol a floor, or rotate the token of an existing one. Returns the token;
  // it is shown once and cannot be read back.
  addFloor(id, now = this.clock()) {
    if (!FLOOR_ID.test(id || "")) throw new Error("floor id must be 1-32 characters: letters, digits, _ or -");
    const token = newToken();
    this.q.putFloor.run(id, hashToken(token), now);
    return token;
  }

  // True when a floor of this name was ever enrolled, revoked or not.
  hasFloor(id) {
    return Boolean(this.q.floorById.get(String(id || "")));
  }

  // Enrol a brand-new floor only. Returns its token, or null when the name is
  // taken (active or revoked): a join code must never rotate another
  // machine's token or bring a revoked floor back. The owner re-enrols an
  // existing name from the hub's command line (floor add).
  enrolNewFloor(id, now = this.clock()) {
    if (!FLOOR_ID.test(id || "")) throw new Error("floor id must be 1-32 characters: letters, digits, _ or -");
    const token = newToken();
    return this.q.newFloor.run(id, hashToken(token), now).changes > 0 ? token : null;
  }

  // Register a token that already exists (moving a lab machine to the hub
  // without touching its token file).
  importFloor(id, token, now = this.clock()) {
    if (!FLOOR_ID.test(id || "")) throw new Error("floor id must be 1-32 characters: letters, digits, _ or -");
    if (typeof token !== "string" || !/^\S{24,}$/.test(token)) throw new Error("token must be at least 24 characters with no spaces");
    this.q.putFloor.run(id, hashToken(token), now);
  }

  revokeFloor(id, now = this.clock()) {
    return this.q.revokeFloor.run(now, id).changes > 0;
  }

  floors() {
    return this.q.floors.all().map((r) => ({ id: r.id, createdAt: r.created_at, revokedAt: r.revoked_at, lastReport: r.last_report }));
  }

  // ---- people ----

  // The signed-in person for this request, or null.
  // info.remoteAddress is the socket peer, set by the HTTP adapter.
  viewer(request, info = {}) {
    if (this.devNoAuth && LOOPBACK.has(info.remoteAddress)) return { username: "dev", displayName: "Developer", role: "owner" };
    const token = cookie(request, COOKIE);
    if (!token) return null;
    const row = this.q.session.get(hashToken(token), this.clock());
    return row ? publicUser(row) : null;
  }

  async addUser({ username, displayName, role, password }) {
    const name = String(username || "").trim().toLowerCase();
    if (!USERNAME.test(name)) throw new Error("username must be 2-32 characters: lower-case letters, digits, . _ or -");
    if (!ROLES.has(role)) throw new Error("role must be owner or manager");
    checkPassword(password);
    if (this.q.user.get(name)) throw new Error(`${name} already has an account`);
    const shown = String(displayName || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 64) || name;
    this.q.addUser.run(name, shown, role, await hashPassword(password), this.clock());
    return publicUser(this.q.user.get(name));
  }

  // Changing a password signs that person out everywhere.
  async setPassword(username, password) {
    checkPassword(password);
    const row = this.q.user.get(String(username || "").trim().toLowerCase());
    if (!row) throw new Error(`no account named ${username}`);
    this.q.setPassword.run(await hashPassword(password), row.id);
    this.q.dropUserSessions.run(row.id);
  }

  // True when this is the person's current password (for changing your own).
  async passwordMatches(username, password) {
    const row = this.q.user.get(String(username || "").trim().toLowerCase());
    if (!row || typeof password !== "string") return false;
    return verifyPassword(password.slice(0, MAX_PASSWORD), row.password_hash).catch(() => false);
  }

  setDisabled(username, disabled) {
    const row = this.q.user.get(String(username || "").trim().toLowerCase());
    if (!row) throw new Error(`no account named ${username}`);
    this.q.setDisabled.run(disabled ? this.clock() : null, row.id);
    if (disabled) this.q.dropUserSessions.run(row.id);
  }

  users() {
    return this.q.users.all().map((r) => ({
      username: r.username, displayName: r.display_name, role: r.role, createdAt: r.created_at, disabledAt: r.disabled_at,
    }));
  }

  // { user, token, expiresAt } on success; { error, status } otherwise.
  async login({ username, password }, info = {}) {
    const now = this.clock();
    const name = typeof username === "string" ? username.trim().toLowerCase().slice(0, 64) : "";
    const userKey = `u:${name}`;
    const addressKey = `a:${info.remoteAddress || "?"}`;
    if (this.#blocked(userKey, MAX_PER_USER, now) || this.#blocked(addressKey, MAX_PER_ADDRESS, now)) {
      return { error: "too_many_attempts", status: 429 };
    }
    const row = name ? this.q.user.get(name) : undefined;
    const given = typeof password === "string" ? password.slice(0, MAX_PASSWORD) : "";
    const ok = await verifyPassword(given, row?.password_hash ?? DUMMY_HASH).catch(() => false);
    if (!row || !ok || row.disabled_at !== null) {
      this.#fail(userKey, now);
      this.#fail(addressKey, now);
      return { error: "bad_credentials", status: 401 };
    }
    this.failures.delete(userKey);
    this.q.dropExpired.run(now);
    const token = newToken();
    const expiresAt = now + SESSION_MS;
    this.q.addSession.run(hashToken(token), row.id, now, expiresAt);
    return { user: publicUser(row), token, expiresAt };
  }

  logout(request) {
    const token = cookie(request, COOKIE);
    if (token) this.q.dropSession.run(hashToken(token));
  }

  #blocked(key, max, now) {
    const f = this.failures.get(key);
    if (!f) return false;
    if (now >= f.resetAt) {
      this.failures.delete(key);
      return false;
    }
    return f.count >= max;
  }

  #fail(key, now) {
    const f = this.failures.get(key);
    if (f && now < f.resetAt) f.count += 1;
    else this.failures.set(key, { count: 1, resetAt: now + WINDOW_MS });
    if (this.failures.size > 5000) {
      for (const [k, v] of this.failures) if (now >= v.resetAt) this.failures.delete(k);
    }
  }
}

// First-run setup and floor join codes.
//
// Setup: until the hub has an owner, the browser wizard can enrol the hub,
// create the owner account and set the company's name, accent and logo. Every
// setup call needs the one-time setup token from the link the installer
// prints, so whoever reaches the hub first on the network cannot claim it.
//
// Join codes: the owner asks for a line to run on a new machine. It carries a
// short code, valid for 15 minutes and once, that the machine swaps for its
// own floor token.

import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { hashToken as hash } from "./auth.js";
const SETUP_MS = 24 * 3600_000;
export const JOIN_MS = 15 * 60_000;
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export function newJoinCode() {
  let s = "";
  for (let i = 0; i < 8; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

const normalise = (code) => {
  const raw = typeof code === "string" ? code.toUpperCase().replace(/[\s-]/g, "") : "";
  return raw.length === 8 && [...raw].every((c) => ALPHABET.includes(c)) ? `${raw.slice(0, 4)}-${raw.slice(4)}` : null;
};

export class Setup {
  constructor(db, { clock = Date.now } = {}) {
    this.clock = clock;
    this.q = {
      get: db.prepare("SELECT value FROM meta WHERE key = ?"),
      put: db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value"),
      del: db.prepare("DELETE FROM meta WHERE key = ?"),
      owners: db.prepare("SELECT count(*) AS n FROM users WHERE role = 'owner' AND disabled_at IS NULL"),
      addCode: db.prepare("INSERT INTO floor_codes (code_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?)"),
      spend: db.prepare("UPDATE floor_codes SET used_at = ?, floor_id = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?"),
    };
  }

  needed() {
    return this.q.owners.get().n === 0;
  }

  // For the install run: whether the wizard link is missing or past its date.
  linkState() {
    if (!this.needed()) return { expired: false, missing: false };
    const stored = this.q.get.get("setup_token")?.value;
    if (!stored) return { expired: false, missing: true };
    try {
      const { expires } = JSON.parse(stored);
      return { expired: this.clock() > expires, missing: false };
    } catch {
      return { expired: false, missing: true };
    }
  }

  // A fresh setup token (replacing any earlier one), or null once set up.
  // days: how long the link works. One day by default; a hub that is boxed
  // and shipped needs longer (at most 60).
  newToken(days = 1) {
    const valid = Math.min(60, Math.max(1, Math.floor(Number(days) || 1))) * SETUP_MS;
    if (!this.needed()) return null;
    const token = randomBytes(24).toString("base64url");
    this.q.put.run("setup_token", JSON.stringify({ hash: hash(token), expires: this.clock() + valid }));
    return token;
  }

  tokenOk(request) {
    if (!this.needed()) return false;
    const given = request.headers.get("x-setup-token") || "";
    const stored = this.q.get.get("setup_token")?.value;
    if (!given || !stored) return false;
    const { hash: want, expires } = JSON.parse(stored);
    if (this.clock() > expires) return false;
    return timingSafeEqual(Buffer.from(hash(given), "hex"), Buffer.from(want, "hex"));
  }

  finish() {
    this.q.del.run("setup_token");
  }

  issueJoinCode(by) {
    const code = newJoinCode();
    const now = this.clock();
    this.q.addCode.run(hash(code), by, now, now + JOIN_MS);
    return { code, expiresAt: now + JOIN_MS };
  }

  // True if the code was good and is now spent on this floor.
  spendJoinCode(code, floorId) {
    const clean = normalise(code);
    if (!clean) return false;
    const now = this.clock();
    return this.q.spend.run(now, floorId, hash(clean), now).changes > 0;
  }
}

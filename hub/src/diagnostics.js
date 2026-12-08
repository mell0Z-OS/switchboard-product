// Diagnostics: a bundle the owner chooses to send to the provider when
// something is wrong. The owner sees exactly this before sending it.
//
// It holds versions, counts, each floor's check-in times and the hub's own
// log. It never holds staff names, assignments, instructions, messages or work
// logs: those are the customer's business and stay on the hub.

import { readdirSync, readFileSync } from "node:fs";
import { arch, release, uptime } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION } from "./db.js";
import { presence } from "./registry.js";
import { tail } from "./logbook.js";

const MAX_NOTE = 1000;

function osName() {
  try {
    return /^PRETTY_NAME="?([^"\n]*)"?$/m.exec(readFileSync("/etc/os-release", "utf8"))?.[1] ?? null;
  } catch {
    return null;
  }
}

function backups(dir) {
  try {
    const files = readdirSync(dir).filter((f) => /^hub-.*\.db$/.test(f)).sort();
    return { count: files.length, newest: files.at(-1) ?? null };
  } catch {
    return { count: 0, newest: null };
  }
}

export class Diagnostics {
  constructor(db, { auth, profiles, link, dataDir = null, version = "dev", clock = Date.now } = {}) {
    Object.assign(this, { auth, profiles, link, dataDir, version, clock });
    this.q = {
      agents: db.prepare("SELECT id, source FROM agents"),
      users: db.prepare("SELECT count(*) AS n FROM users WHERE disabled_at IS NULL"),
      open: db.prepare("SELECT count(*) AS n FROM commands WHERE state IN ('pending', 'approved', 'queued', 'acked')"),
      failed: db.prepare("SELECT count(*) AS n FROM commands WHERE state = 'failed' AND created_at > ?"),
      sent: db.prepare("SELECT * FROM diagnostics_sent ORDER BY sent_at DESC LIMIT 10"),
      record: db.prepare("INSERT INTO diagnostics_sent (remote_id, sent_at, sent_by, note, size) VALUES (?, ?, ?, ?, ?)"),
    };
  }

  // The bundle as it would be sent now.
  build() {
    const now = this.clock();
    const kinds = { staff: 0, equipment: 0, review: 0, ignored: 0 };
    for (const a of this.q.agents.all()) kinds[this.profiles.kindOf(a)] += 1;
    const floors = this.auth.floors().filter((f) => !f.revokedAt).map((f) => ({
      floor: f.id,
      presence: f.lastReport ? presence(f.lastReport, now) : "never checked in",
      lastCheckin: f.lastReport ? new Date(f.lastReport).toISOString() : null,
    }));
    return {
      bundle: 1,
      createdAt: new Date(now).toISOString(),
      hub: {
        version: this.version,
        node: process.version,
        os: osName(),
        kernel: release(),
        arch: arch(),
        hubUptimeSec: Math.round(process.uptime()),
        machineUptimeSec: Math.round(uptime()),
        schema: SCHEMA_VERSION,
      },
      provider: { ...this.link?.status(), updateTarget: this.link?.updateTarget() ?? null },
      counts: {
        floors: floors.length,
        ...kinds,
        accounts: this.q.users.get().n,
        openWorkOrders: this.q.open.get().n,
        failedWorkOrders24h: this.q.failed.get(now - 24 * 3600_000).n,
      },
      floors,
      backups: this.dataDir ? backups(join(this.dataDir, "backups")) : null,
      log: this.dataDir ? tail(join(this.dataDir, "hub.log")) : "",
    };
  }

  history() {
    return this.q.sent.all().map((r) => ({ id: r.remote_id, sentAt: r.sent_at, sentBy: r.sent_by, note: r.note, size: r.size }));
  }

  // who is the signed-in owner. Builds a fresh bundle, sends it, and records
  // the send on this side too.
  async send({ note, who }) {
    const text = typeof note === "string" ? note.replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim().slice(0, MAX_NOTE) : "";
    const bundle = this.build();
    const out = await this.link.sendDiagnostics({ bundle, note: text, sentBy: who.displayName || who.username });
    this.q.record.run(out.id, this.clock(), who.username, text || null, JSON.stringify(bundle).length);
    return { ok: true, id: out.id };
  }
}

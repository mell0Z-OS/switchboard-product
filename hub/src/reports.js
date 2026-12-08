// Staff reports: the files members of staff write on a floor.
//
// The floor keeps the hub in step with its reports folder in two steps:
//
//   report { reports: [{ staff, file, title, mtime, sha }] }   its newest files, in the heartbeat
//     -> { wantReports: [{ staff, file }] }   files the hub lacks or has stale
//   report { reportBodies: [{ staff, file, title, mtime, sha, text }] }   one per call
//
// The list is never the whole folder: the floor cuts it to fit its heartbeat
// or leaves it out. So a file missing from it says nothing, nothing is ever
// deleted because of it, and [] only means there is nothing to ask for. Each
// file's latest text is kept; the feed shows one line per file.

import { cleanAnswer } from "./runs.js";

const STAFF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}\.md$/;
const SHA = /^[a-f0-9]{64}$/;
const NEWEST = 500;
// RegExp.test turns anything into a string, so the types are checked first.
const matches = (re, v) => typeof v === "string" && re.test(v);
const valid = (r) => Boolean(r) && matches(STAFF, r.staff) && matches(FILE, r.file) && matches(SHA, r.sha);

export class Reports {
  constructor(db) {
    this.q = {
      sha: db.prepare("SELECT sha FROM reports WHERE machine = ? AND staff = ? AND file = ?"),
      put: db.prepare(
        "INSERT INTO reports (machine, staff, file, title, mtime, sha, text, first_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (machine, staff, file) DO UPDATE SET title = excluded.title, mtime = excluded.mtime, sha = excluded.sha, text = excluded.text",
      ),
      get: db.prepare("SELECT * FROM reports WHERE machine = ? AND staff = ? AND file = ?"),
      since: db.prepare(
        "SELECT machine, staff, file, title, COALESCE(mtime, first_seen) AS at FROM reports WHERE COALESCE(mtime, first_seen) >= ? ORDER BY at DESC LIMIT ?",
      ),
    };
  }

  // The floor's list. Returns the files to send the text of.
  sync(machine, list) {
    if (!Array.isArray(list)) return { error: "bad_reports", status: 400 };
    const want = list.filter((r) => valid(r) && this.q.sha.get(machine, r.staff, r.file)?.sha !== r.sha);
    return { want: want.map(({ staff, file }) => ({ staff, file })) };
  }

  // Reports' contents, sent after the hub asked for them.
  store(machine, bodies, now) {
    if (!Array.isArray(bodies)) return { error: "bad_reports", status: 400 };
    for (const r of bodies) {
      if (!valid(r) || typeof r.text !== "string") continue;
      const title = (typeof r.title === "string" ? r.title.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200) : "") || r.file.replace(/\.md$/, "");
      // The floor's clock can run ahead of the hub's; a report is never from the future.
      const mtime = Number.isSafeInteger(r.mtime) ? Math.min(r.mtime, now) : now;
      this.q.put.run(machine, r.staff, r.file, title, mtime, r.sha, cleanAnswer(r.text), now);
    }
    return { ok: true };
  }

  get(machine, staff, file) {
    return this.q.get.get(machine, staff, file) ?? null;
  }

  // The newest reports from `since`, without their text, for the Between staff feed.
  since(since) {
    return this.q.since.all(since, NEWEST);
  }
}

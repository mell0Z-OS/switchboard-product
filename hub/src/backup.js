// Backup and restore of the hub's data: one SQLite file.
//
// A backup is a consistent copy taken while the hub runs (VACUUM INTO), named
// by date, and the newest `keep` are kept. Restore puts one back after
// checking it is a whole, readable hub database no newer than this hub; the
// file it replaces is kept beside it.

import { DatabaseSync } from "node:sqlite";
import { copyFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { SCHEMA_VERSION } from "./db.js";

const NAME = /^hub-\d{4}-\d{2}-\d{2}T\d{6}Z\.db$/;

export async function backup(db, dir, { keep = 14, now = new Date() } = {}) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace(/^(\d{4})(\d{2})(\d{2})/, "$1-$2-$3");
  const file = join(dir, `hub-${stamp}.db`);
  db.prepare("VACUUM INTO ?").run(file);
  const all = (await readdir(dir)).filter((f) => NAME.test(f)).sort();
  for (const old of all.slice(0, Math.max(0, all.length - keep))) await rm(join(dir, old), { force: true });
  return file;
}

// Throws with a plain reason if the file is not a usable hub database.
export function check(file) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const ok = db.prepare("PRAGMA integrity_check").get();
    if (Object.values(ok)[0] !== "ok") throw new Error("the file is damaged");
    const { user_version: v } = db.prepare("PRAGMA user_version").get();
    if (v < 1) throw new Error("this is not a hub database");
    if (v > SCHEMA_VERSION) throw new Error(`it comes from a newer hub (schema v${v}, this hub is v${SCHEMA_VERSION}); update this hub first`);
    db.prepare("SELECT count(*) FROM agents").get();
    return { schema: v };
  } catch (err) {
    throw new Error(err.message.startsWith("file is not a database") ? "this is not a hub database" : err.message);
  } finally {
    db?.close();
  }
}

// The hub must be stopped. Returns the path the old database was moved to.
export async function restore(from, dataDir, { now = new Date() } = {}) {
  check(from);
  const live = join(dataDir, "hub.db");
  const aside = join(dataDir, `hub.db.before-restore-${now.toISOString().replace(/[-:.]/g, "")}`);
  const had = await stat(live).then(() => true, () => false);
  if (had) await rename(live, aside);
  for (const extra of ["-wal", "-shm"]) await rm(`${live}${extra}`, { force: true });
  await copyFile(from, live);
  return had ? aside : null;
}

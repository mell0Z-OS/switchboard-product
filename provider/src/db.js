// Database access for the provider backend. Production is PostgreSQL through
// the pg driver. Development and tests use PGlite, which is PostgreSQL compiled
// to WebAssembly, so the same SQL and the same migrations run in both.
//
// Both adapters expose:
//   query(text, params) -> { rows }     one statement, with parameters
//   exec(text)                           several statements, no parameters
//   close()

import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
const MIGRATION_NAME = /^\d{3}_[a-z0-9_]+\.sql$/;

export async function openPg(connectionString) {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString, max: 5 });
  pool.on("error", (err) => console.error(JSON.stringify({ app: "mell0z-wardroom", error: `postgres: ${err.message}` })));
  return {
    kind: "postgres",
    query: (text, params) => pool.query(text, params),
    exec: (text) => pool.query(text),
    close: () => pool.end(),
  };
}

// dir is a folder for a persistent database; omit it for an in-memory one.
export async function openPglite(dir) {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = dir ? new PGlite(dir) : new PGlite();
  await db.waitReady;
  return {
    kind: "pglite",
    query: (text, params) => db.query(text, params),
    exec: (text) => db.exec(text),
    close: () => db.close(),
  };
}

// Apply every migration file not yet recorded, in name order. Each runs in its
// own transaction. Shipped migrations are never edited; add a new file.
export async function migrate(db, dir = MIGRATIONS_DIR) {
  await db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
  );
  const done = new Set((await db.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const applied = [];
  for (const name of files) {
    if (!MIGRATION_NAME.test(name)) throw new Error(`migration file name not understood: ${name}`);
    if (done.has(name)) continue;
    const sql = await readFile(join(dir, name), "utf8");
    try {
      await db.exec(`BEGIN;\n${sql}\n;INSERT INTO schema_migrations (name) VALUES ('${name}');\nCOMMIT;`);
    } catch (err) {
      await db.exec("ROLLBACK").catch(() => {});
      throw new Error(`migration ${name} failed: ${err.message}`);
    }
    applied.push(name);
  }
  return applied;
}

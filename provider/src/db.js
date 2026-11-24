// Database access for the provider backend. Production is PostgreSQL through
// the pg driver. Development and tests use PGlite, which is PostgreSQL compiled
// to WebAssembly, so the same SQL and the same migrations run in both.
//
// Both adapters expose:
//   query(text, params) -> { rows }     one statement, with parameters
//   exec(text)                           several statements, no parameters
//   tx(fn)                               fn(query) on one connection; commit, or roll back
//   close()
//
// Postgres gives tx its own pooled client, so BEGIN stays on that connection.
// PGlite has one connection, so its transactions run one at a time.

import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
const MIGRATION_NAME = /^\d{3}_[a-z0-9_]+\.sql$/;

export async function openPg(connectionString) {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString, max: 5 });
  pool.on("error", (err) => console.error(JSON.stringify({ app: "mell0z-switchboard", error: `postgres: ${err.message}` })));
  return {
    kind: "postgres",
    query: (text, params) => pool.query(text, params),
    exec: (text) => pool.query(text),
    tx: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn((text, params) => client.query(text, params));
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

// dir is a folder for a persistent database; omit it for an in-memory one.
// PGlite allows one process per database folder; a second one silently loses
// writes or damages it. A lock file beside the folder makes a second process
// fail with a plain reason instead. A lock left by a process that has gone is
// taken over.
async function lockFolder(dir) {
  const lock = `${dir.replace(/\/+$/, "")}.lock`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(lock, String(process.pid), { flag: "wx" });
      return lock;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const pid = Number(await readFile(lock, "utf8").catch(() => ""));
      let alive = false;
      try {
        if (pid > 0) {
          process.kill(pid, 0);
          alive = true;
        }
      } catch (e) {
        alive = e.code === "EPERM";
      }
      if (alive) {
        throw new Error(`the development database ${dir} is in use by process ${pid} (the running backend?). Stop it first: PGlite allows one process at a time.`);
      }
      await rm(lock, { force: true });
    }
  }
  throw new Error(`could not lock ${dir}`);
}

export async function openPglite(dir) {
  const { PGlite } = await import("@electric-sql/pglite");
  const lock = dir ? await lockFolder(dir) : null;
  let db;
  try {
    db = dir ? new PGlite(dir) : new PGlite();
    await db.waitReady;
  } catch (err) {
    if (lock) await rm(lock, { force: true });
    throw err;
  }
  let pending = Promise.resolve();
  return {
    kind: "pglite",
    query: (text, params) => db.query(text, params),
    exec: (text) => db.exec(text),
    tx: (fn) => {
      const run = pending.then(async () => {
        await db.exec("BEGIN");
        try {
          const result = await fn((text, params) => db.query(text, params));
          await db.exec("COMMIT");
          return result;
        } catch (err) {
          await db.exec("ROLLBACK").catch(() => {});
          throw err;
        }
      });
      pending = run.then(() => {}, () => {});
      return run;
    },
    close: async () => {
      await db.close();
      if (lock) await rm(lock, { force: true });
    },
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

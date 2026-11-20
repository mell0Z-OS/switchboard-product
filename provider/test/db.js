// The database a test runs on. By default an in-memory PGlite. With
// TEST_DATABASE_URL set (postgres://user@host:port/db), each call makes a
// fresh database on that PostgreSQL server, so the same tests prove the
// production driver too; closing it drops the database.

import { randomBytes } from "node:crypto";
import { openPg, openPglite } from "../src/db.js";

export async function testDb() {
  const admin = process.env.TEST_DATABASE_URL;
  if (!admin) return openPglite();
  const { default: pg } = await import("pg");
  const name = `wr_test_${randomBytes(6).toString("hex")}`;
  const root = new pg.Client({ connectionString: admin });
  await root.connect();
  await root.query(`CREATE DATABASE ${name}`);
  await root.end();
  const url = new URL(admin);
  url.pathname = `/${name}`;
  const db = await openPg(url.toString());
  return {
    ...db,
    close: async () => {
      await db.close();
      const drop = new pg.Client({ connectionString: admin });
      await drop.connect();
      await drop.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await drop.end();
    },
  };
}

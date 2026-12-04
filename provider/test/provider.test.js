import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate, openPglite } from "../src/db.js";
import { testDb } from "./db.js";
import { append, list } from "../src/records.js";
import { createAuth } from "../src/auth.js";
import { SECURITY_HEADERS, createApp } from "../src/app.js";
import { serve } from "../../shared/server.js";

const TEAM = "example-team.cloudflareaccess.com";
const AUD = "aud-0123456789abcdef";
const OPERATOR = "owner@example.com";
const LAN = { remoteAddress: "203.0.113.9" };
const LOCAL = { remoteAddress: "127.0.0.1" };
const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public");

const b64 = (data) => Buffer.from(data).toString("base64url");
let keys;
let jwk;
let db;

before(async () => {
  keys = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  db = await testDb();
  assert.deepEqual(await migrate(db), ["001_records.sql", "002_tenants.sql", "003_health.sql", "004_releases.sql", "005_diagnostics.sql", "006_support.sql", "007_tenant_archive.sql", "008_mail.sql", "008_messages.sql"]);
});

after(() => db.close());

async function token(claims = {}, { key = keys.privateKey, alg = "RS256" } = {}) {
  const head = b64(JSON.stringify({ alg, kid: "k1" }));
  const body = b64(JSON.stringify({
    iss: `https://${TEAM}`,
    aud: [AUD],
    email: OPERATOR,
    exp: Math.floor(Date.now() / 1000) + 600,
    ...claims,
  }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64(new Uint8Array(sig))}`;
}

const certs = async () => new Response(JSON.stringify({ keys: [jwk] }));

function console_(opts = {}) {
  const auth = createAuth({ teamDomain: TEAM, aud: AUD, operators: [OPERATOR], fetchImpl: certs, ...opts });
  return createApp({ db, auth, version: "test", publicDir });
}

const call = (app, path, init, info = LAN) => app.fetch(new Request(`https://console.example${path}`, init), info);
const signed = async (claims, opts) => ({ "cf-access-jwt-assertion": await token(claims, opts) });

test("a PGlite database folder is used by one process at a time", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "switchboard-pglite-"));
  const folder = join(dir, "pg");
  try {
    const first = await openPglite(folder);
    await assert.rejects(openPglite(folder), /in use by process \d+.*one process at a time/);
    await first.close();
    const again = await openPglite(folder);
    await again.close();
    // A lock left by a process that died is taken over.
    await writeFile(`${folder}.lock`, "999999999");
    const after = await openPglite(folder);
    await after.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a transaction rolls back when its function throws, and keeps the write when it does not", async () => {
  await db.exec("CREATE TABLE tx_probe (id int)");
  try {
    await assert.rejects(db.tx(async (query) => {
      await query("INSERT INTO tx_probe (id) VALUES (1)");
      throw new Error("nope");
    }), /nope/);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM tx_probe")).rows[0].n, 0);
    await db.tx(async (query) => { await query("INSERT INTO tx_probe (id) VALUES (2)"); });
    assert.equal((await db.query("SELECT count(*)::int AS n FROM tx_probe")).rows[0].n, 1);
  } finally {
    await db.exec("DROP TABLE tx_probe");
  }
});

test("migrations are recorded and run once", async () => {
  assert.deepEqual(await migrate(db), []);
  const rows = (await db.query("SELECT name FROM schema_migrations")).rows;
  assert.deepEqual(rows.map((r) => r.name).sort(), ["001_records.sql", "002_tenants.sql", "003_health.sql", "004_releases.sql", "005_diagnostics.sql", "006_support.sql", "007_tenant_archive.sql", "008_mail.sql", "008_messages.sql"]);
});

test("either deployed mail migration can be upgraded without replaying it", async () => {
  for (const [missing, tables] of [["008_mail.sql", "ship_tokens, letters"], ["008_messages.sql", "messages"]]) {
    const upgrade = await testDb();
    try {
      await migrate(upgrade);
      await upgrade.exec(`DROP TABLE ${tables}`);
      await upgrade.query("DELETE FROM schema_migrations WHERE name = $1", [missing]);
      assert.deepEqual(await migrate(upgrade), [missing]);
      assert.deepEqual(await migrate(upgrade), []);
    } finally {
      await upgrade.close();
    }
  }
});

test("records cannot be changed, deleted or truncated", async () => {
  const made = await append(db, { actor: "backend", actorKind: "backend", action: "test.append", target: "t1", detail: { n: 1 } });
  assert.match(made.id, /^\d+$/);
  assert.equal(made.detail.n, 1);
  assert.ok(!Number.isNaN(Date.parse(made.at)));
  await assert.rejects(db.query("UPDATE records SET actor = 'someone-else' WHERE id = $1", [made.id]), /append-only/);
  await assert.rejects(db.query("DELETE FROM records WHERE id = $1", [made.id]), /append-only/);
  await assert.rejects(db.exec("TRUNCATE records"), /append-only/);
  const still = (await db.query("SELECT actor FROM records WHERE id = $1", [made.id])).rows[0];
  assert.equal(still.actor, "backend");
  await assert.rejects(append(db, { actor: "", action: "test.append" }), /actor/);
  await assert.rejects(append(db, { actor: "x", action: "Not An Action" }), /action/);
  await assert.rejects(append(db, { actor: "x", actorKind: "robot", action: "test.append" }), /actor kind/);
});

test("records page newest first", async () => {
  for (let i = 0; i < 5; i++) await append(db, { actor: "backend", actorKind: "backend", action: "test.page", detail: { i } });
  const first = await list(db, { limit: 2 });
  assert.equal(first.records.length, 2);
  assert.equal(first.records[0].detail.i, 4);
  assert.ok(first.next);
  const second = await list(db, { before: first.next, limit: 2 });
  assert.equal(second.records[0].detail.i, 2);
  assert.ok(BigInt(second.records[0].id) < BigInt(first.records[1].id));
  assert.equal((await list(db, { before: "1; DROP TABLE records", limit: 1 })).records.length, 1);
});

test("the console API refuses anyone who is not a signed-in operator", async () => {
  const app = console_();
  const cases = {
    "no token": {},
    "garbage token": { "cf-access-jwt-assertion": "a.b.c" },
    "wrong audience": await signed({ aud: ["someone-else"] }),
    "wrong issuer": await signed({ iss: "https://evil.cloudflareaccess.com" }),
    "expired": await signed({ exp: Math.floor(Date.now() / 1000) - 5 }),
    "not on the operator list": await signed({ email: "stranger@example.com" }),
    "no email": await signed({ email: undefined }),
    "unsigned algorithm": await signed({}, { alg: "none" }),
  };
  const other = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  cases["signed by another key"] = await signed({}, { key: other.privateKey });
  for (const [name, headers] of Object.entries(cases)) {
    for (const path of ["/api/me", "/api/records"]) {
      assert.equal((await call(app, path, { headers })).status, 403, `${name} ${path}`);
    }
    const post = await call(app, "/api/notes", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ text: "should not land" }),
    });
    assert.equal(post.status, 403, `${name} POST`);
  }
  const { records } = await list(db, { limit: 200 });
  assert.ok(!records.some((r) => r.detail?.text === "should not land"));
});

test("a missing Access setting or an empty operator list fails closed", async () => {
  const headers = await signed();
  for (const opts of [{ teamDomain: "" }, { aud: "" }, { operators: [] }, { operators: ["", " "] }]) {
    assert.equal((await call(console_(opts), "/api/me", { headers })).status, 403, JSON.stringify(opts));
  }
  assert.equal((await call(console_({ devNoAuth: true }), "/api/me")).status, 403);
  const dev = await call(console_({ devNoAuth: true }), "/api/me", undefined, LOCAL);
  assert.equal((await dev.json()).email, "dev@localhost");
});

test("signing in and adding a note each leave a record naming the operator", async () => {
  const app = console_();
  const headers = { ...(await signed({ email: "Owner@Example.com" })), "content-type": "application/json" };
  assert.equal((await (await call(app, "/api/me", { headers })).json()).email, OPERATOR);

  const session = await call(app, "/api/session", { method: "POST", headers, body: "{}" });
  assert.equal(session.status, 200);
  const note = await call(app, "/api/notes", { method: "POST", headers, body: JSON.stringify({ text: "  rented the server  " }) });
  assert.equal(note.status, 200);

  const { records } = await (await call(app, "/api/records?limit=2", { headers })).json();
  assert.deepEqual(records.map((r) => r.action), ["note.add", "console.sign_in"]);
  assert.equal(records[0].detail.text, "rented the server");
  for (const r of records) {
    assert.equal(r.actor, OPERATOR);
    assert.equal(r.actorKind, "operator");
  }

  assert.equal((await call(app, "/api/notes", { method: "POST", headers, body: JSON.stringify({ text: "   " }) })).status, 400);
  assert.equal((await call(app, "/api/notes", { method: "POST", headers, body: "{" })).status, 400);
});

test("a POST that is not JSON is refused, so a cross-site form cannot act", async () => {
  const app = console_();
  const headers = { ...(await signed()), "content-type": "application/x-www-form-urlencoded" };
  const before_ = (await list(db, { limit: 1 })).records[0].id;
  assert.equal((await call(app, "/api/session", { method: "POST", headers, body: "a=b" })).status, 415);
  assert.equal((await call(app, "/api/notes", { method: "POST", headers, body: "text=hi" })).status, 415);
  assert.equal((await list(db, { limit: 1 })).records[0].id, before_);
});

test("security headers, health and the console page", async () => {
  const app = console_();
  for (const path of ["/", "/app.js", "/app.css", "/_health", "/api/me", "/api/nope"]) {
    const res = await call(app, path);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(res.headers.get(k), v, `${path} ${k}`);
  }
  const health = await (await call(app, "/_health")).json();
  assert.deepEqual(health, { app: "mell0z-switchboard", version: "test", database: db.kind });
  const page = await call(app, "/");
  assert.match(await page.text(), /mell0Z\.switchboard/);
  assert.equal((await call(app, "/../package.json")).status, 404);
  assert.equal((await call(app, "/api/nope")).status, 404);
});

test("the backend answers over a real socket", async () => {
  const app = console_();
  const server = await serve(app, { host: "127.0.0.1", port: 0 });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(`${base}/_health`)).status, 200);
    assert.equal((await fetch(`${base}/api/records`)).status, 403);
    const ok = await fetch(`${base}/api/records?limit=1`, { headers: await signed() });
    assert.equal((await ok.json()).records.length, 1);
  } finally {
    await new Promise((r) => { server.close(r); server.closeAllConnections(); });
  }
});

test("tokens naming unknown key ids cannot make the backend refetch Access keys on every request", async () => {
  let fetches = 0;
  const time = { now: Date.now() };
  const counting = async () => { fetches += 1; return certs(); };
  const auth = createAuth({ teamDomain: TEAM, aud: AUD, operators: [OPERATOR], fetchImpl: counting, clock: () => time.now });
  const app = createApp({ db, auth, version: "test", publicDir });
  assert.equal((await call(app, "/api/me", { headers: await signed() })).status, 200);
  assert.equal(fetches, 1);

  // Forged: right iss/aud/exp, made-up kid, junk signature.
  const forged = (kid) => {
    const head = b64(JSON.stringify({ alg: "RS256", kid }));
    const body = b64(JSON.stringify({ iss: `https://${TEAM}`, aud: [AUD], email: OPERATOR, exp: Math.floor(Date.now() / 1000) + 600 }));
    return { "cf-access-jwt-assertion": `${head}.${body}.AAAA` };
  };
  const burst = await Promise.all(Array.from({ length: 20 }, (_, i) => call(app, "/api/me", { headers: forged(`made-up-${i}`) })));
  assert.ok(burst.every((r) => r.status === 403));
  assert.ok(fetches <= 2, `at most one early refetch, got ${fetches - 1}`);
  const after = fetches;
  for (let i = 0; i < 20; i++) await call(app, "/api/me", { headers: forged(`again-${i}`) });
  assert.equal(fetches, after, "no more fetches inside the minute");

  // The real key still works throughout, and a rotation is picked up after a minute.
  assert.equal((await call(app, "/api/me", { headers: await signed() })).status, 200);
  time.now += 61_000;
  await call(app, "/api/me", { headers: forged("rotated") });
  assert.equal(fetches, after + 1);
});

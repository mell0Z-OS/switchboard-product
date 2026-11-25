// What phase 6 adds to the hub: the setup wizard's API, branding, adding a
// floor with a short-lived code, and backup and restore.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Auth } from "../src/auth.js";
import { Site } from "../src/site.js";
import { Setup, JOIN_MS } from "../src/setup.js";
import { ProviderLink } from "../src/provider.js";
import { createApp } from "../src/app.js";
import { backup, check, restore } from "../src/backup.js";
import { join as joinHub } from "../../floor/join.mjs";

const JSON_TYPE = { "content-type": "application/json" };
const LAN = { remoteAddress: "192.168.1.50" };
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const OWNER = { username: "ethan", displayName: "Ethan", password: "correct horse battery", siteName: "Mellon Household", accent: "#0F6E6A" };

function hub({ file = ":memory:", backendUrl = "https://switchboard.example.com", link = undefined, fetchImpl } = {}) {
  const db = openDb(file);
  const time = { now: Date.now() };
  const clock = () => time.now;
  const registry = new Registry(db);
  const auth = new Auth(db, { clock });
  const site = new Site(db);
  const setup = new Setup(db, { clock });
  const publicDir = join(new URL("../public", import.meta.url).pathname);
  const provider = link === undefined ? new ProviderLink(db, fetchImpl ? { fetchImpl } : {}) : link;
  const app = createApp({ registry, auth, site, link: provider, backendUrl, version: "0.3.0", clock, publicDir });
  const call = (path, init, info = LAN) => app.fetch(new Request(`http://hub.lan:7420${path}`, init), info);
  const post = (path, body, headers = JSON_TYPE, info) => call(path, { method: "POST", headers, body: JSON.stringify(body) }, info);
  return { db, auth, site, setup, app, call, post, time, link: provider };
}

test("the setup wizard needs the installer's one-time token, and closes once there is an owner", async () => {
  const h = hub();
  assert.equal((await (await h.call("/api/site")).json()).setupNeeded, true);
  assert.equal((await h.call("/api/setup")).status, 403);
  assert.equal((await h.post("/api/setup/finish", OWNER)).status, 403);
  assert.equal((await h.post("/api/setup/finish", OWNER, { ...JSON_TYPE, "x-setup-token": "guess-guess-guess-guess" })).status, 403);

  const token = h.setup.newToken();
  const t = { ...JSON_TYPE, "x-setup-token": token };
  const state = await (await h.call("/api/setup", { headers: t })).json();
  assert.deepEqual(state, {
    enrolled: false, backend: "https://switchboard.example.com", name: "", accent: "#2847c9",
    install: { phase: "power", events: [], issues: [], devices: [], complete: false },
  });

  // Bad input leaves no half-made owner behind.
  const bad = await h.post("/api/setup/finish", { ...OWNER, password: "short" }, t);
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).message, /at least 10/);
  assert.equal((await h.post("/api/setup/finish", { ...OWNER, accent: "teal" }, t)).status, 400);
  assert.equal(h.auth.users().length, 0);

  const done = await h.post("/api/setup/finish", { ...OWNER, logo: PNG }, t);
  assert.equal(done.status, 200);
  assert.deepEqual((await done.json()).user, { username: "ethan", displayName: "Ethan", role: "owner" });
  const cookie = done.headers.get("set-cookie").split(";")[0];
  assert.equal((await h.call("/api/me", { headers: { cookie } })).status, 200);

  // Closed for good: the token no longer works, and no new one is issued.
  assert.equal((await h.call("/api/setup", { headers: t })).status, 403);
  assert.equal((await h.post("/api/setup/finish", { ...OWNER, username: "mallory" }, t)).status, 403);
  assert.equal(h.setup.newToken(), null);
  assert.deepEqual(await (await h.call("/api/site")).json(), { name: "Mellon Household", hasLogo: true, setupNeeded: false });
});

test("a setup token expires after a day, and a new link replaces the old one", async () => {
  const h = hub();
  const first = h.setup.newToken();
  const second = h.setup.newToken();
  assert.equal((await h.call("/api/setup", { headers: { "x-setup-token": first } })).status, 403);
  assert.equal((await h.call("/api/setup", { headers: { "x-setup-token": second } })).status, 200);
  h.time.now += 24 * 3600_000 + 1;
  assert.equal((await h.call("/api/setup", { headers: { "x-setup-token": second } })).status, 403);
});

test("a boxed hub's setup link can last up to 60 days, never longer", async () => {
  const h = hub();
  const shipped = h.setup.newToken(30);
  h.time.now += 29 * 24 * 3600_000;
  assert.equal((await h.call("/api/setup", { headers: { "x-setup-token": shipped } })).status, 200);
  h.time.now += 2 * 24 * 3600_000;
  assert.equal((await h.call("/api/setup", { headers: { "x-setup-token": shipped } })).status, 403);
  const capped = h.setup.newToken(365);
  h.time.now += 61 * 24 * 3600_000;
  assert.equal((await h.call("/api/setup", { headers: { "x-setup-token": capped } })).status, 403);
});

test("the wizard can enrol a hub whose install command had no code", async () => {
  const calls = [];
  const fakeBackend = async (url, init) => {
    calls.push([String(url), JSON.parse(init.body)]);
    const ok = JSON.parse(init.body).code === "GOOD";
    return new Response(JSON.stringify(ok ? { hubId: "hub_1", credential: "c".repeat(43), tenant: { id: "ten_1", name: "Acme Plumbing", accent: "#aa3300", logo: null } } : { error: "bad_code" }), { status: ok ? 200 : 401 });
  };
  const db = openDb(":memory:");
  const h = hub({ link: null });
  const link = new ProviderLink(h.db, { fetchImpl: fakeBackend });
  const app = createApp({ registry: new Registry(h.db), auth: h.auth, site: h.site, link, backendUrl: "https://switchboard.example.com", version: "0.3.0" });
  const t = { ...JSON_TYPE, "x-setup-token": h.setup.newToken() };
  const post = (body) => app.fetch(new Request("http://hub.lan:7420/api/setup/enrol", { method: "POST", headers: t, body: JSON.stringify(body) }), LAN);
  const wrong = await post({ code: "BAD" });
  assert.equal(wrong.status, 400);
  assert.match((await wrong.json()).message, /wrong, already used, or expired/);
  const right = await (await post({ code: "GOOD" })).json();
  assert.deepEqual(right, { ok: true, tenant: "Acme Plumbing", accent: "#aa3300", name: "Acme Plumbing" });
  assert.equal(calls[1][0], "https://switchboard.example.com/api/hub/enrol");
  db.close();
});

test("the tenant's accent and logo reach every page", async () => {
  const h = hub();
  assert.match(await (await h.call("/site.css")).text(), /no tenant accent/);
  assert.equal((await h.call("/logo")).status, 404);
  h.site.setAccent("#0F6E6A");
  h.site.setLogo(PNG);
  const css = await (await h.call("/site.css")).text();
  assert.match(css, /--accent: #0f6e6a; --on-accent: #ffffff;/);
  h.site.setAccent("#f5d90a");
  assert.match(await (await h.call("/site.css")).text(), /--on-accent: #15191c;/, "a pale accent gets dark text");
  const logo = await h.call("/logo");
  assert.equal(logo.headers.get("content-type"), "image/png");
  assert.equal(logo.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await logo.arrayBuffer()).byteLength, 70);
  assert.throws(() => h.site.setAccent("red"), /colour/);
  assert.throws(() => h.site.setLogo("data:image/svg+xml;base64,PHN2Zz4="), /PNG/);
  const page = await h.call("/setup");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Set up/);
});

test("adding a floor: the owner gets a one-line command with a code good once, for 15 minutes", async () => {
  const h = hub();
  await h.auth.addUser({ username: "ethan", displayName: "Ethan", role: "owner", password: OWNER.password });
  await h.auth.addUser({ username: "sam", displayName: "Sam", role: "manager", password: OWNER.password });
  const signIn = async (username) => {
    const res = await h.post("/api/login", { username, password: OWNER.password });
    return { cookie: res.headers.get("set-cookie").split(";")[0], ...JSON_TYPE };
  };
  assert.equal((await h.post("/api/floors/code", {}, await signIn("sam"))).status, 403);
  const made = await (await h.post("/api/floors/code", {}, await signIn("ethan"))).json();
  assert.match(made.code, /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
  assert.equal(made.command, `curl -fsSL https://switchboard.example.com/install.sh | sudo sh -s -- floor --hub http://hub.lan:7420 --code ${made.code}`);

  assert.equal((await h.post("/api/floor/join", { code: made.code, name: "Bad Name" })).status, 400);
  assert.equal((await h.post("/api/floor/join", { code: made.code, name: "subcontractors" })).status, 400);
  const joined = await (await h.post("/api/floor/join", { code: made.code.toLowerCase().replace("-", ""), name: "laptop" })).json();
  assert.equal(joined.floor, "laptop");
  assert.equal((await h.post("/api/report", { agents: [] }, { authorization: `Bearer ${joined.token}`, ...JSON_TYPE })).status, 200);
  assert.equal((await h.post("/api/floor/join", { code: made.code, name: "laptop-2" })).status, 401, "a code works once");

  // A join code cannot take over a floor that exists, or revive a revoked one.
  const clash = h.setup.issueJoinCode("ethan");
  assert.equal((await h.post("/api/floor/join", { code: clash.code, name: "laptop" })).status, 409);
  assert.equal((await h.post("/api/report", { agents: [] }, { authorization: `Bearer ${joined.token}`, ...JSON_TYPE })).status, 200, "the real laptop keeps its token");
  h.auth.revokeFloor("laptop");
  assert.equal((await h.post("/api/floor/join", { code: clash.code, name: "laptop" })).status, 409, "a revoked floor stays revoked");
  assert.equal(h.auth.floors().find((f) => f.id === "laptop").revokedAt !== null, true);
  const other = await h.post("/api/floor/join", { code: clash.code, name: "desk" });
  assert.equal(other.status, 200, "a clash does not spend the code");

  const late = h.setup.issueJoinCode("ethan");
  h.time.now += JOIN_MS + 1;
  assert.equal((await h.post("/api/floor/join", { code: late.code, name: "late" })).status, 401);

  // Guessing is cut off per address.
  for (let i = 0; i < 10; i++) await h.post("/api/floor/join", { code: "AAAA-AAAA", name: "x" }, JSON_TYPE, { remoteAddress: "192.168.1.66" });
  const fresh = h.setup.issueJoinCode("ethan");
  assert.equal((await h.post("/api/floor/join", { code: fresh.code, name: "y" }, JSON_TYPE, { remoteAddress: "192.168.1.66" })).status, 429);
  assert.equal((await h.post("/api/floor/join", { code: fresh.code, name: "y" })).status, 200);
});

test("GET /api/provider reports connected, revoked or none, and never includes the credential", async () => {
  const secret = "cred-secret-value-that-must-not-leak-1234567890";
  let answer = 200;
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/api/hub/enrol")) {
      return new Response(JSON.stringify({
        hubId: "hub_1",
        credential: secret,
        tenant: { id: "ten_1", name: "Acme Plumbing", accent: "#0f6e6a", logo: null },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("", { status: answer });
  };
  const h = hub({ fetchImpl });
  await h.auth.addUser({ username: "ethan", displayName: "Ethan", role: "owner", password: OWNER.password });
  const signed = await h.post("/api/login", { username: "ethan", password: OWNER.password });
  const cookie = signed.headers.get("set-cookie").split(";")[0];

  assert.equal((await h.call("/api/provider")).status, 403);
  const none = await h.call("/api/provider", { headers: { cookie } });
  assert.deepEqual(await none.json(), { state: "none", hubId: null, url: null });

  await h.link.enrol({ backend: "https://switchboard.example.com", code: "GOOD", hubVersion: "0.3.0" });
  const connected = await (await h.call("/api/provider", { headers: { cookie } })).json();
  assert.deepEqual(connected, { state: "connected", hubId: "hub_1", url: "https://switchboard.example.com" });
  assert.equal(JSON.stringify(connected).includes(secret), false);

  answer = 401;
  assert.equal(await h.link.checkin({ hubVersion: "0.3.0", floors: 1, staff: 1 }), "revoked");
  const revoked = await (await h.call("/api/provider", { headers: { cookie } })).json();
  assert.deepEqual(revoked, { state: "revoked", hubId: "hub_1", url: "https://switchboard.example.com" });
  assert.equal(JSON.stringify(revoked).includes(secret), false);
  const diag = await (await h.call("/api/diagnostics", { headers: { cookie } })).json();
  assert.equal(diag.connected, false);
  assert.equal(diag.revoked, true);
});

test("opening support or sending diagnostics after revoke is refused as revoked, not as not enrolled", async () => {
  const h = hub();
  await h.auth.addUser({ username: "ethan", displayName: "Ethan", role: "owner", password: OWNER.password });
  const signed = await h.post("/api/login", { username: "ethan", password: OWNER.password });
  const headers = { cookie: signed.headers.get("set-cookie").split(";")[0], ...JSON_TYPE };

  const fresh = await h.post("/api/support", { level: "view", minutes: 30 }, headers);
  assert.equal(fresh.status, 409);
  assert.equal((await fresh.json()).error, "not_enrolled");

  let answer = 200;
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/api/hub/enrol")) {
      return new Response(JSON.stringify({
        hubId: "hub_1",
        credential: "c".repeat(43),
        tenant: { id: "ten_1", name: "Acme Plumbing", accent: "#0f6e6a", logo: null },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: answer, headers: { "content-type": "application/json" } });
  };
  const enrolled = hub({ fetchImpl });
  await enrolled.auth.addUser({ username: "ethan", displayName: "Ethan", role: "owner", password: OWNER.password });
  const again = await enrolled.post("/api/login", { username: "ethan", password: OWNER.password });
  const owner = { cookie: again.headers.get("set-cookie").split(";")[0], ...JSON_TYPE };
  await enrolled.link.enrol({ backend: "https://switchboard.example.com", code: "GOOD", hubVersion: "0.3.0" });
  answer = 401;
  assert.equal(await enrolled.link.checkin({ hubVersion: "0.3.0", floors: 0, staff: 0 }), "revoked");

  const support = await enrolled.post("/api/support", { level: "view", minutes: 30 }, owner);
  assert.equal(support.status, 409);
  assert.deepEqual(await support.json(), { error: "revoked" });
  const sent = await enrolled.post("/api/diagnostics", {}, owner);
  assert.equal(sent.status, 409);
  assert.deepEqual(await sent.json(), { error: "revoked" });
});

test("a hub that is not enrolled and has no backend address cannot print a join line", async () => {
  const h = hub({ backendUrl: null });
  await h.auth.addUser({ username: "ethan", displayName: "Ethan", role: "owner", password: OWNER.password });
  const res = await h.post("/api/login", { username: "ethan", password: OWNER.password });
  const cookie = res.headers.get("set-cookie").split(";")[0];
  assert.equal((await h.post("/api/floors/code", {}, { cookie, ...JSON_TYPE })).status, 409);
});

test("the floor's join step writes its config and token from the code", async () => {
  const home = await mkdtemp(join(tmpdir(), "switchboard-join-"));
  const h = hub();
  try {
    const { code } = h.setup.issueJoinCode("ethan");
    const fetchImpl = (url, init) => h.app.fetch(new Request(url, init), LAN);
    const out = await joinHub({ hub: "http://hub.lan:7420", code, name: "Office PC", home, fetchImpl });
    assert.equal(out.floor, "office-pc");
    const cfg = JSON.parse(await (await import("node:fs/promises")).readFile(out.configFile, "utf8"));
    assert.deepEqual([cfg.machine, cfg.endpoint], ["office-pc", "http://hub.lan:7420/api/report"]);
    const token = (await (await import("node:fs/promises")).readFile(cfg.tokenFile, "utf8")).trim();
    assert.equal((await h.post("/api/report", {}, { authorization: `Bearer ${token}`, ...JSON_TYPE })).status, 200);
    const { stat } = await import("node:fs/promises");
    assert.equal((await stat(cfg.tokenFile)).mode & 0o777, 0o600);
    await assert.rejects(joinHub({ hub: "http://hub.lan:7420", code, name: "Office PC 2", home, fetchImpl }), /wrong, used or expired/);
    // A second machine claiming the same name gets a clear message.
    await assert.rejects(joinHub({ hub: "http://hub.lan:7420", code: h.setup.issueJoinCode("ethan").code, name: "Office PC", home, fetchImpl }), /already has a floor named office-pc/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("backup copies the live database, keeps the newest, and restore puts one back", async () => {
  const dir = await mkdtemp(join(tmpdir(), "switchboard-backup-"));
  try {
    const live = join(dir, "hub.db");
    const db = openDb(live);
    new Site(db).setName("Before");
    const backups = join(dir, "backups");
    let day = Date.parse("2026-11-01T03:30:00Z");
    for (let i = 0; i < 4; i++) await backup(db, backups, { keep: 3, now: new Date((day += 86_400_000)) });
    const kept = (await readdir(backups)).sort();
    assert.deepEqual(kept, ["hub-2026-11-03T033000Z.db", "hub-2026-11-04T033000Z.db", "hub-2026-11-05T033000Z.db"]);
    assert.ok(check(join(backups, kept[2])).schema >= 1);

    new Site(db).setName("After");
    db.close();
    const aside = await restore(join(backups, kept[2]), dir);
    assert.match(aside, /hub\.db\.before-restore-/);
    const back = openDb(live);
    assert.equal(new Site(back).name(), "Before");
    back.close();
    assert.equal(new Site(openDb(aside)).name(), "After", "the replaced database is kept");

    await writeFile(join(dir, "junk.db"), "not a database at all");
    assert.throws(() => check(join(dir, "junk.db")), /not a hub database/);
    await assert.rejects(restore(join(dir, "junk.db"), dir), /not a hub database/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("restore keeps writes still in the WAL with the set-aside copy, and backup always keeps the new one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "switchboard-wal-"));
  const crashed = await mkdtemp(join(tmpdir(), "switchboard-wal-crashed-"));
  try {
    const { copyFile, stat } = await import("node:fs/promises");
    const db = openDb(join(dir, "hub.db"));
    db.exec("PRAGMA wal_autocheckpoint = 0");
    const backups = join(dir, "backups");
    const made = await backup(db, backups);
    new Site(db).setName("Only in the WAL");
    // The hub dies here: copy its files as a crash would leave them.
    for (const f of ["hub.db", "hub.db-wal", "hub.db-shm"]) await copyFile(join(dir, f), join(crashed, f));
    assert.ok((await stat(join(crashed, "hub.db-wal"))).size > 0, "the change is only in the WAL");
    db.close();

    const aside = await restore(made, crashed);
    const old = openDb(aside);
    assert.equal(new Site(old).name(), "Only in the WAL", "the set-aside copy has the last writes");
    old.close();

    const db2 = openDb(join(dir, "again.db"));
    await assert.rejects(backup(db2, backups, { keep: 0 }), /1 or more/);
    await assert.rejects(backup(db2, backups, { keep: -1 }), /1 or more/);
    const one = await backup(db2, backups, { keep: 1, now: new Date(Date.now() + 86_400_000) });
    assert.deepEqual(await readdir(backups), [one.split("/").pop()]);
    db2.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(crashed, { recursive: true, force: true });
  }
});

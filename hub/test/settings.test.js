// The Settings tab's routes: company branding, accounts, floors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Auth } from "../src/auth.js";
import { Site } from "../src/site.js";
import { createApp } from "../src/app.js";

const TOKEN = "mellonbot-dev-token-000000000000";
const PASSWORD = "correct horse battery";
const JSON_TYPE = { "content-type": "application/json" };
const LAN = { remoteAddress: "192.168.1.50" };
const PNG = "data:image/png;base64,iVBORw0KGgo=";

async function setup() {
  const db = openDb(":memory:");
  const auth = new Auth(db, {});
  auth.importFloor("hq", TOKEN);
  await auth.addUser({ username: "ethan", displayName: "Ethan", role: "owner", password: PASSWORD });
  await auth.addUser({ username: "sam", displayName: "Sam", role: "manager", password: PASSWORD });
  const site = new Site(db);
  site.setName("Mellon Household");
  const app = createApp({ registry: new Registry(db), auth, site, version: "9.9.9" });
  const call = (path, init) => app.fetch(new Request(`http://hub.lan:7420${path}`, init), LAN);
  const login = async (username, password = PASSWORD) => {
    const res = await call("/api/login", { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ username, password }) });
    return res.status === 200 ? res.headers.get("set-cookie").split(";")[0] : null;
  };
  const as = (cookie) => ({
    get: (path) => call(path, { headers: { cookie } }),
    post: (path, body) => call(path, { method: "POST", headers: { ...JSON_TYPE, cookie }, body: JSON.stringify(body) }),
  });
  return { call, login, as, auth, site };
}

test("the owner reads settings; a manager and a stranger cannot", async () => {
  const { call, login, as } = await setup();
  const owner = as(await login("ethan"));
  const res = await owner.get("/api/settings");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.site.name, "Mellon Household");
  assert.equal(body.hub.version, "9.9.9");
  assert.equal(body.hub.provider, "none");
  assert.deepEqual(body.users.map((u) => u.username), ["ethan", "sam"]);
  assert.equal(body.users[0].password_hash, undefined);
  assert.deepEqual(body.floors.map((f) => [f.id, f.presence]), [["hq", "offline"]]);

  assert.equal((await as(await login("sam")).get("/api/settings")).status, 403);
  assert.equal((await call("/api/settings")).status, 403);
});

test("the owner changes the name, accent and logo; a bad field changes nothing", async () => {
  const { login, as, site, call } = await setup();
  const owner = as(await login("ethan"));

  let res = await owner.post("/api/settings/site", { name: "Mellon & Co", accent: "#0F6E6A", logo: PNG });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, name: "Mellon & Co", accent: "#0f6e6a", hasLogo: true });
  assert.match(await (await call("/site.css")).text(), /#0f6e6a/);

  res = await owner.post("/api/settings/site", { name: "Renamed", accent: "teal" });
  assert.equal(res.status, 400);
  assert.equal(site.name(), "Mellon & Co");

  res = await owner.post("/api/settings/site", { name: "   " });
  assert.equal(res.status, 400);

  res = await owner.post("/api/settings/site", { logo: "data:image/gif;base64,R0lGOD" });
  assert.equal(res.status, 400);
  assert.equal(site.logo(), PNG);

  res = await owner.post("/api/settings/site", { logo: null });
  assert.equal((await res.json()).hasLogo, false);

  assert.equal((await as(await login("sam")).post("/api/settings/site", { name: "Sam's" })).status, 403);
});

test("the owner adds an account that can then sign in", async () => {
  const { login, as } = await setup();
  const owner = as(await login("ethan"));
  let res = await owner.post("/api/users", { username: "Alex", displayName: "Alex", role: "manager", password: PASSWORD });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).user, { username: "alex", displayName: "Alex", role: "manager" });
  assert.ok(await login("alex"));

  res = await owner.post("/api/users", { username: "alex", role: "manager", password: PASSWORD });
  assert.equal(res.status, 400);
  res = await owner.post("/api/users", { username: "kim", role: "admin", password: PASSWORD });
  assert.equal(res.status, 400);
  res = await owner.post("/api/users", { username: "kim", role: "manager", password: "short" });
  assert.equal(res.status, 400);

  assert.equal((await as(await login("sam")).post("/api/users", { username: "kim", role: "owner", password: PASSWORD })).status, 403);
});

test("disabling signs a person out and keeps them out; nobody disables themselves", async () => {
  const { login, as } = await setup();
  const ownerCookie = await login("ethan");
  const owner = as(ownerCookie);
  const sam = as(await login("sam"));

  assert.equal((await owner.post("/api/users/disable", { username: "sam", disabled: true })).status, 200);
  assert.equal((await sam.get("/api/me")).status, 403);
  assert.equal(await login("sam"), null);
  assert.equal((await owner.post("/api/users/disable", { username: "sam", disabled: false })).status, 200);
  assert.ok(await login("sam"));

  let res = await owner.post("/api/users/disable", { username: "ethan", disabled: true });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, "not_yourself");

  await owner.post("/api/users", { username: "jo", role: "owner", password: PASSWORD });
  const jo = as(await login("jo"));
  assert.equal((await jo.post("/api/users/disable", { username: "ethan", disabled: true })).status, 200);
  res = await jo.post("/api/users/disable", { username: "jo", disabled: true });
  assert.equal((await res.json()).error, "not_yourself");
  assert.equal((await jo.post("/api/users/disable", { username: "nobody", disabled: true })).status, 404);
  assert.equal((await jo.post("/api/users/disable", { username: "sam", disabled: "yes" })).status, 400);
});

test("the owner resets a password; everyone can change their own with the current one", async () => {
  const { login, as } = await setup();
  const owner = as(await login("ethan"));
  const samCookie = await login("sam");
  const NEW = "a brand new passphrase";

  assert.equal((await owner.post("/api/users/password", { username: "sam", password: "short" })).status, 400);
  assert.equal((await owner.post("/api/users/password", { username: "sam", password: NEW })).status, 200);
  assert.equal((await as(samCookie).get("/api/me")).status, 403);
  assert.equal(await login("sam"), null);
  const sam = as(await login("sam", NEW));
  assert.equal((await sam.post("/api/users/password", { username: "ethan", password: NEW })).status, 403);

  let res = await sam.post("/api/me/password", { current: "wrong wrong wrong", password: PASSWORD });
  assert.equal((await res.json()).error, "wrong_password");
  res = await sam.post("/api/me/password", { current: NEW, password: "short" });
  assert.equal(res.status, 400);
  res = await sam.post("/api/me/password", { current: NEW, password: PASSWORD });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("set-cookie"), /Max-Age=0/);
  assert.ok(await login("sam"));
});

test("revoking a floor stops its token at once", async () => {
  const { call, login, as } = await setup();
  const report = () => call("/api/report", { method: "POST", headers: { ...JSON_TYPE, authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ agents: [] }) });
  assert.equal((await report()).status, 200);

  assert.equal((await as(await login("sam")).post("/api/floors/revoke", { id: "hq" })).status, 403);
  const owner = as(await login("ethan"));
  assert.equal((await owner.post("/api/floors/revoke", { id: "hq" })).status, 200);
  assert.equal((await report()).status, 401);
  assert.equal((await owner.post("/api/floors/revoke", { id: "hq" })).status, 404);
  const floors = (await (await owner.get("/api/settings")).json()).floors;
  assert.equal(floors[0].presence, "revoked");
});

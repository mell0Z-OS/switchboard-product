// Releases: a real signed APT repository built from real .deb files, and the
// channel rules: pilot, then stable by percentage, and pulling a bad one back.
// Needs dpkg-deb and gpg, as the backend server does; skipped without them.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openPglite } from "../src/db.js";
import { testDb } from "./db.js";
import { list } from "../src/records.js";
import { createTenants } from "../src/tenants.js";
import { createHealth } from "../src/health.js";
import { createReleases, bucket, compareVersions } from "../src/releases.js";
import { ensureKey, inspectDeb, withRepoLock } from "../src/repo.js";
import { createApp } from "../src/app.js";

const has = (cmd) => { try { execFileSync("sh", ["-c", `command -v ${cmd}`]); return true; } catch { return false; } };
const skip = !(has("dpkg-deb") && has("gpg") && has("gpgv")) && "needs dpkg-deb, gpg and gpgv";

const JSON_TYPE = { "content-type": "application/json" };
const OP = { "x-test-operator": "1", ...JSON_TYPE };
const auth = { operator: async (request) => (request.headers.get("x-test-operator") ? { email: "owner@example.com" } : null) };

let dir;
let gnupgHome;
before(async () => {
  if (skip) return;
  dir = await mkdtemp(join(tmpdir(), "adsumus-releases-"));
  gnupgHome = join(dir, "gnupg");
  // One key for every test: generating keys is the slow part.
  await ensureKey(gnupgHome, join(dir, "keyonly"));
});
const opened = [];
after(async () => {
  for (const db of opened) await db.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

// A minimal .deb with the given control fields.
async function deb(version, { pkg = "adsumus", arch = "all" } = {}) {
  const root = join(dir, `build-${pkg}-${version}-${arch}`);
  await mkdir(join(root, "DEBIAN"), { recursive: true });
  await mkdir(join(root, "opt/adsumus"), { recursive: true });
  await writeFile(join(root, "DEBIAN/control"), `Package: ${pkg}\nVersion: ${version}\nArchitecture: ${arch}\nMaintainer: Test <t@example.com>\nDescription: test build\n`);
  await writeFile(join(root, "opt/adsumus/VERSION"), `${version}\n`);
  const out = join(dir, `${pkg}_${version}_${arch}.deb`);
  execFileSync("dpkg-deb", ["--root-owner-group", "--build", root, out], { stdio: "ignore" });
  return out;
}

async function backend() {
  const db = await testDb();
  opened.push(db);
  await migrate(db);
  const repoDir = await mkdtemp(join(dir, "repo-"));
  await ensureKey(gnupgHome, repoDir);
  const tenants = createTenants({ db });
  const releases = createReleases({ db, repoDir, gnupgHome });
  await releases.republish();
  const app = createApp({ db, auth, tenants, health: createHealth({ db }), releases, version: "test" });
  const call = (path, init) => app.fetch(new Request(`https://console.example${path}`, init), { remoteAddress: "203.0.113.9" });
  const post = (path, body, headers = OP) => call(path, { method: "POST", headers, body: JSON.stringify(body) });
  const enrol = async (name, channel = "stable") => {
    const { tenant, install } = await (await post("/api/tenants", { name, accent: "#0f6e6a", contactName: "Pat", contactEmail: "pat@example.com" })).json();
    if (channel !== "stable") await post("/api/tenant/channel", { tenantId: tenant.id, channel });
    const hub = await (await post("/api/hub/enrol", { code: install.code, hubVersion: "1.0.0" }, JSON_TYPE)).json();
    return { id: hub.hubId, tenantId: tenant.id, as: { authorization: `Bearer ${hub.credential}`, ...JSON_TYPE } };
  };
  const target = async (hub) => (await (await post("/api/hub/checkin", { floors: 1, staff: 1, hubVersion: "1.0.0" }, hub.as)).json()).target;
  const states = async () => Object.fromEntries((await (await call("/api/releases", { headers: OP })).json()).releases.map((r) => [r.version, r.state]));
  const packages = async (channel, arch = "amd64") => readFile(join(repoDir, `dists/${channel}/main/binary-${arch}/Packages`), "utf8");
  return { db, repoDir, releases, call, post, enrol, target, states, packages };
}

test("version order and rollout buckets", { skip }, () => {
  assert.ok(compareVersions("1.10.0", "1.9.9") > 0);
  assert.ok(compareVersions("2.0.0", "10.0.0") < 0);
  assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
  const b = bucket("hub_1", "1.2.0");
  assert.ok(b >= 0 && b < 100);
  assert.equal(bucket("hub_1", "1.2.0"), b);
  // Across many hubs the buckets spread out.
  const spread = new Set(Array.from({ length: 200 }, (_, i) => Math.floor(bucket(`hub_${i}`, "1.2.0") / 10)));
  assert.equal(spread.size, 10);
});

test("only adsumus packages with a plain version go in, never older or twice", { skip }, async () => {
  const b = await backend();
  await assert.rejects(inspectDeb(await deb("1.0.0", { pkg: "something-else" })), /not an adsumus package/);
  // The transitional package from the rename goes in too.
  assert.equal((await inspectDeb(await deb("1.0.0", { pkg: "wardroom" }))).package, "wardroom");
  await assert.rejects(inspectDeb(await deb("1.0.0~beta1")), /version must look like 1.2.3/);
  await assert.rejects(inspectDeb(await deb("1.0.0", { arch: "i386" })), /architecture/);
  await b.releases.add(await deb("1.1.0"), "ethan");
  await assert.rejects(b.releases.add(await deb("1.1.0"), "ethan"), /already in the repository/);
  await assert.rejects(b.releases.add(await deb("1.0.5"), "ethan"), /older than 1.1.0/);
  await b.releases.add(await deb("1.1.0", { arch: "arm64" }), "ethan");
  const rel = (await b.releases.list()).releases;
  assert.deepEqual(rel.map((r) => [r.version, r.architectures, r.state]), [["1.1.0", ["all", "arm64"], "Not released"]]);
  assert.equal((await list(b.db, { limit: 1 })).records[0].action, "release.add");
});

test("the repository is a signed APT repository that lists only released, unpulled builds", { skip }, async () => {
  const b = await backend();
  await b.releases.add(await deb("1.1.0"), "ethan");
  assert.equal(await b.packages("pilot"), "");
  await b.post("/api/releases", { version: "1.1.0", to: "pilot" });
  const pilot = await b.packages("pilot");
  assert.match(pilot, /^Package: adsumus\nVersion: 1\.1\.0\n/);
  assert.match(pilot, /Filename: pool\/main\/a\/adsumus\/adsumus_1\.1\.0_all\.deb/);
  assert.match(pilot, /SHA256: [0-9a-f]{64}/);
  assert.equal(await b.packages("pilot", "arm64"), pilot, "an 'all' build is listed for every architecture");
  assert.equal(await b.packages("stable"), "");

  // The signed index verifies against the exported public key, and its hashes match.
  const keyring = join(b.repoDir, "key.gpg");
  execFileSync("gpg", ["--batch", "--yes", "--dearmor", "--output", keyring, join(b.repoDir, "adsumus.asc")]);
  execFileSync("gpgv", ["--keyring", keyring, join(b.repoDir, "dists/pilot/InRelease")], { stdio: "ignore" });
  const inRelease = await readFile(join(b.repoDir, "dists/pilot/InRelease"), "utf8");
  assert.match(inRelease, /Suite: pilot\n/);
  // Hubs installed before the rename refuse a source whose Origin or Label
  // changed, and fetch the key by its old name.
  assert.match(inRelease, /Origin: mell0Z\.wardroom\nLabel: Wardroom\n/);
  assert.equal(await readFile(join(b.repoDir, "wardroom.asc"), "utf8"), await readFile(join(b.repoDir, "adsumus.asc"), "utf8"));
  const { createHash } = await import("node:crypto");
  assert.ok(inRelease.includes(createHash("sha256").update(pilot).digest("hex")));

  // The repository is served over HTTP for apt, and nothing outside it is.
  const served = await b.call("/repo/dists/pilot/InRelease");
  assert.equal(served.status, 200);
  assert.equal(await served.text(), inRelease);
  assert.equal((await b.call("/repo/pool/main/a/adsumus/adsumus_1.1.0_all.deb")).status, 200);
  for (const path of ["/repo/../gnupg/pubring.kbx", "/repo/.dists-x", "/repo/dists//pilot", "/repo/%2e%2e/x"]) {
    assert.equal((await b.call(path)).status, 404, path);
  }

  // A tampered index fails verification.
  await writeFile(join(b.repoDir, "tampered"), inRelease.replace("Suite: pilot", "Suite: stable"));
  assert.throws(() => execFileSync("gpgv", ["--keyring", keyring, join(b.repoDir, "tampered")], { stdio: "ignore" }));
});

test("a new version reaches pilot, then stable, and a bad one can be pulled back", { skip }, async () => {
  const b = await backend();
  const pilotHub = await b.enrol("Pilot Co", "pilot");
  const stableHub = await b.enrol("Stable Co");
  assert.deepEqual([await b.target(pilotHub), await b.target(stableHub)], [null, null]);

  await b.releases.add(await deb("1.0.0"), "ethan");
  assert.equal(await b.target(pilotHub), null, "added is not released");

  // Promotion runs in order: stable needs pilot first.
  const early = await b.post("/api/releases", { version: "1.0.0", to: "stable", percent: 100 });
  assert.deepEqual([early.status, (await early.json()).error], [409, "not_allowed"]);
  await b.post("/api/releases", { version: "1.0.0", to: "pilot" });
  assert.deepEqual([await b.target(pilotHub), await b.target(stableHub)], ["1.0.0", null]);
  await b.post("/api/releases", { version: "1.0.0", to: "stable", percent: 100 });
  assert.deepEqual([await b.target(pilotHub), await b.target(stableHub)], ["1.0.0", "1.0.0"]);

  // 1.1.0 goes to pilot only.
  await b.releases.add(await deb("1.1.0"), "ethan");
  await b.post("/api/releases", { version: "1.1.0", to: "pilot" });
  assert.deepEqual([await b.target(pilotHub), await b.target(stableHub)], ["1.1.0", "1.0.0"]);

  // It turns out to be bad: pulled back, pilot falls back to 1.0.0.
  assert.equal((await b.post("/api/releases", { version: "1.1.0", pull: "  " })).status, 400);
  assert.equal((await b.post("/api/releases", { version: "1.1.0", pull: "breaks check-in on arm64" })).status, 200);
  assert.deepEqual([await b.target(pilotHub), await b.target(stableHub)], ["1.0.0", "1.0.0"]);
  assert.doesNotMatch(await b.packages("pilot"), /1\.1\.0/);
  assert.match(await b.packages("pilot"), /Version: 1\.0\.0/);
  // A pulled release cannot be promoted again.
  assert.equal((await b.post("/api/releases", { version: "1.1.0", to: "stable", percent: 100 })).status, 409);
  assert.deepEqual(await b.states(), { "1.1.0": "Pulled", "1.0.0": "Stable" });
  const pulled = (await list(b.db, { limit: 1 })).records[0];
  assert.deepEqual([pulled.action, pulled.actor, pulled.target, pulled.detail.reason], ["release.pull", "owner@example.com", "1.1.0", "breaks check-in on arm64"]);

  // Site health shows a hub on the wrong version as out of date.
  const health = await (await b.call("/api/health", { headers: OP })).json();
  assert.deepEqual(health.hubs.map((h) => [h.tenant, h.version, h.target, h.state]).sort(), [
    ["Pilot Co", "1.0.0", "1.0.0", "Live"],
    ["Stable Co", "1.0.0", "1.0.0", "Live"],
  ]);
  await b.releases.add(await deb("1.2.0"), "ethan");
  await b.post("/api/releases", { version: "1.2.0", to: "pilot" });
  const after = await (await b.call("/api/health", { headers: OP })).json();
  assert.equal(after.hubs.find((h) => h.tenant === "Pilot Co").state, "Out of date");
});

test("stable rolls out to a share of hubs first, the same hubs as it widens", { skip }, async () => {
  const b = await backend();
  const hubs = [];
  for (let i = 0; i < 24; i++) hubs.push(await b.enrol(`Site ${i}`));
  await b.releases.add(await deb("2.0.0"), "ethan");
  await b.post("/api/releases", { version: "2.0.0", to: "pilot" });
  await b.post("/api/releases", { version: "2.0.0", to: "stable", percent: 100 });
  await b.releases.add(await deb("2.1.0"), "ethan");
  await b.post("/api/releases", { version: "2.1.0", to: "pilot" });

  const onNew = async () => {
    const got = [];
    for (const h of hubs) if ((await b.target(h)) === "2.1.0") got.push(h.id);
    return got;
  };
  assert.deepEqual(await onNew(), []);
  await b.post("/api/releases", { version: "2.1.0", to: "stable", percent: 25 });
  const quarter = await onNew();
  const expected = hubs.filter((h) => bucket(h.id, "2.1.0") < 25).map((h) => h.id);
  assert.deepEqual(quarter, expected);
  for (const h of hubs) if (!quarter.includes(h.id)) assert.equal(await b.target(h), "2.0.0");
  assert.equal((await b.states())["2.1.0"], "Stable 25%");

  // Widening keeps the first slice and adds more; narrowing is refused.
  await b.post("/api/releases", { version: "2.1.0", to: "stable", percent: 60 });
  const wider = await onNew();
  assert.ok(quarter.every((id) => wider.includes(id)));
  assert.ok(wider.length >= quarter.length);
  assert.equal((await b.post("/api/releases", { version: "2.1.0", to: "stable", percent: 30 })).status, 409);
  assert.equal((await b.post("/api/releases", { version: "2.1.0", to: "stable", percent: 0 })).status, 400);
  await b.post("/api/releases", { version: "2.1.0", to: "stable", percent: 100 });
  assert.equal((await onNew()).length, hubs.length);

  // Pulling it sends every hub back to 2.0.0.
  await b.post("/api/releases", { version: "2.1.0", pull: "memory leak" });
  for (const h of hubs) assert.equal(await b.target(h), "2.0.0");
});

test("only operators see or change releases and channels; hubs see only their own target", { skip }, async () => {
  const b = await backend();
  assert.equal((await b.call("/api/releases")).status, 403);
  assert.equal((await b.post("/api/releases", { version: "1.0.0", to: "pilot" }, JSON_TYPE)).status, 403);
  assert.equal((await b.post("/api/tenant/channel", { tenantId: "x", channel: "pilot" }, JSON_TYPE)).status, 403);
  const hub = await b.enrol("Acme");
  assert.equal((await b.call("/api/releases", { headers: hub.as })).status, 403);
  assert.equal((await b.post("/api/tenant/channel", { tenantId: hub.tenantId, channel: "beta" })).status, 400);
  await b.post("/api/tenant/channel", { tenantId: hub.tenantId, channel: "pilot" });
  assert.equal((await list(b.db, { limit: 1 })).records[0].action, "tenant.channel");
  const tenant = await (await b.call(`/api/tenant?id=${hub.tenantId}`, { headers: OP })).json();
  assert.equal(tenant.tenant.channel, "pilot");
});

test("a second architecture of a released version joins its channels instead of resetting them", { skip }, async () => {
  const b = await backend();
  await b.releases.add(await deb("1.1.0", { arch: "amd64" }), "owner@example.com");
  await b.releases.add(await deb("1.2.0", { arch: "amd64" }), "owner@example.com");
  for (const v of ["1.1.0", "1.2.0"]) {
    await b.releases.toPilot(v, "owner@example.com");
    await b.releases.toStable(v, 100, "owner@example.com");
  }
  await b.releases.add(await deb("1.2.0", { arch: "arm64" }), "owner@example.com");
  assert.equal((await b.states())["1.2.0"], "Stable");
  const hub = await b.enrol("Arch Test");
  assert.equal(await b.target(hub), "1.2.0", "stable hubs are not rolled back to 1.1.0");
  assert.match(await b.packages("stable", "arm64"), /Version: 1\.2\.0/, "arm64 hubs get 1.2.0 too");

  await b.releases.pull("1.2.0", "bad build", "owner@example.com");
  await assert.rejects(b.releases.add(await deb("1.2.0", { arch: "all" }), "owner@example.com"), /was pulled/);
});

test("two staged rollouts at once: a hub outside both slices stays on the last full release", { skip }, async () => {
  const b = await backend();
  for (const v of ["1.0.0", "1.1.0", "1.2.0"]) {
    await b.releases.add(await deb(v), "owner@example.com");
    await b.releases.toPilot(v, "owner@example.com");
  }
  await b.releases.toStable("1.0.0", 100, "owner@example.com");
  await b.releases.toStable("1.1.0", 10, "owner@example.com");
  await b.releases.toStable("1.2.0", 10, "owner@example.com");
  const list = (await b.releases.list()).releases;
  assert.equal(list.length, 3);
  const ids = Array.from({ length: 400 }, (_, i) => `hub_${i}`);
  const got = await b.releases.targetsFor(ids.map((id) => ({ id, tenantId: "t", channel: "stable" })));
  for (const id of ids) {
    const want = bucket(id, "1.2.0") < 10 ? "1.2.0" : bucket(id, "1.1.0") < 10 ? "1.1.0" : "1.0.0";
    assert.equal(got.get(id), want, id);
  }
  const on11 = ids.filter((id) => got.get(id) === "1.1.0").length;
  assert.ok(on11 < 80, `1.1.0 stays near its 10% slice, got ${on11}/400`);
});

test("changing the channel of a tenant that does not exist says so", { skip }, async () => {
  const b = await backend();
  const res = await b.post("/api/tenant/channel", { tenantId: "ten_nope", channel: "pilot" });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, "unknown_tenant");
});

test("publishes that overlap run one at a time and the last one reflects every change", { skip }, async () => {
  const b = await backend();
  const vs = ["2.0.0", "2.1.0", "2.2.0"];
  for (const v of vs) await b.releases.add(await deb(v), "owner@example.com");
  // Two operators promoting at once, plus extra republishes, all in flight together.
  const outs = await Promise.all([...vs.map((v) => b.releases.toPilot(v, "owner@example.com")), b.releases.republish(), b.releases.republish()]);
  assert.ok(outs.slice(0, 3).every((o) => o.ok));
  const pilot = await b.packages("pilot");
  for (const v of vs) assert.match(pilot, new RegExp(`Version: ${v.replace(/\./g, "\\.")}`));
  const { readdir } = await import("node:fs/promises");
  assert.deepEqual((await readdir(b.repoDir)).filter((f) => f.startsWith(".")), [], "no temp dirs or lock left behind");
  const { stat } = await import("node:fs/promises");
  assert.equal((await stat(join(b.repoDir, "dists"))).mode & 0o777, 0o755, "dists/ stays world-readable");

  // A lock left by a process that has died is taken over.
  await writeFile(join(b.repoDir, ".publish.lock"), "999999999");
  await b.releases.republish();
  // A live holder makes others wait their turn rather than clash.
  let order = [];
  await Promise.all([
    withRepoLock(b.repoDir, async () => { order.push("a1"); await new Promise((r) => setTimeout(r, 50)); order.push("a2"); }),
    withRepoLock(b.repoDir, async () => { order.push("b1"); order.push("b2"); }),
  ]);
  assert.deepEqual(order, ["a1", "a2", "b1", "b2"]);
});

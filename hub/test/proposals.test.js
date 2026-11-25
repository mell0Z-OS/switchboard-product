// Action proposals end to end: a real floor tick against an in-memory hub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Auth } from "../src/auth.js";
import { Site } from "../src/site.js";
import { createApp } from "../src/app.js";
import { loadConfig, tick } from "../../floor/floor.mjs";

const TOKEN = "mellonbot-dev-token-000000000000";
const PASSWORD = "correct horse battery";
const JSON_TYPE = { "content-type": "application/json" };
const LAN = { remoteAddress: "192.168.1.50" };

async function setup() {
  const db = openDb(":memory:");
  const auth = new Auth(db, {});
  auth.importFloor("hq", TOKEN);
  await auth.addUser({ username: "ethan", displayName: "Ethan", role: "owner", password: PASSWORD });
  await auth.addUser({ username: "sam", displayName: "Sam", role: "manager", password: PASSWORD });
  const app = createApp({ registry: new Registry(db), auth, site: new Site(db) });
  const call = (path, init) => app.fetch(new Request(`http://hub.lan:7420${path}`, init), LAN);
  const cookie = async (username) => {
    const res = await call("/api/login", { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ username, password: PASSWORD }) });
    return res.headers.get("set-cookie").split(";")[0];
  };
  const dir = await mkdtemp(join(tmpdir(), "switchboard-proposals-"));
  const cfg = loadConfig(JSON.stringify({
    machine: "hq",
    endpoint: "http://hub.lan:7420/api/report",
    discover: { claudeCode: false, claudeAgents: false, systemd: false },
    token: TOKEN,
    stateFile: join(dir, "state.json"),
    proposalsDir: dir,
    agents: [{ name: "sentinel", status: "stopped" }],
  }));
  const posts = [];
  const fetchImpl = (url, init) => {
    posts.push(JSON.parse(init.body));
    return app.fetch(new Request(url, init), LAN);
  };
  const run = () => tick(cfg, TOKEN, { inflight: {}, results: {} }, { fetchImpl });
  return { call, cookie, dir, run, posts };
}

test("a proposal file reaches the Proposals tab, and the owner's decision comes back as a file", async () => {
  const { call, cookie, dir, run, posts } = await setup();
  try {
    await writeFile(join(dir, "sentinel-2026-11-25-ufw.md"), "# Proposal: turn on ufw\n\nRun `sudo ufw enable`.\n");
    await writeFile(join(dir, "sentinel-2026-11-25-ufw.STATUS.md"), "Not applied yet.\n");
    await writeFile(join(dir, "notes.txt"), "not a proposal");

    await run();
    // The index rides the report; the body follows in its own request.
    assert.deepEqual(posts[0].proposals.map((p) => p.file), ["sentinel-2026-11-25-ufw.md"]);
    assert.equal(posts[0].proposals[0].body, undefined);
    assert.equal(posts[1].proposalBodies[0].file, "sentinel-2026-11-25-ufw.md");

    const owner = await cookie("ethan");
    let list = await (await call("/api/proposals", { headers: { cookie: owner } })).json();
    assert.equal(list.proposals.length, 1);
    const p = list.proposals[0];
    assert.deepEqual([p.id, p.title, p.author, p.decision, p.status], ["hq/sentinel-2026-11-25-ufw.md", "Proposal: turn on ufw", "sentinel", null, "Not applied yet.\n"]);

    // Unchanged files are not sent again.
    posts.length = 0;
    await run();
    assert.equal(posts.length, 1);

    // A manager can read but not decide.
    const manager = await cookie("sam");
    const decide = (who, body) => call("/api/proposals/decide", { method: "POST", headers: { cookie: who, ...JSON_TYPE }, body: JSON.stringify(body) });
    assert.equal((await decide(manager, { id: p.id, approve: true })).status, 403);
    assert.equal((await decide(owner, { id: "hq/nope.md", approve: true })).status, 404);
    assert.equal((await decide(owner, { id: p.id })).status, 400);
    assert.equal((await decide(owner, { id: p.id, approve: true, note: "Go ahead tonight." })).status, 200);

    await run();
    const decision = await readFile(join(dir, "sentinel-2026-11-25-ufw.DECISION.md"), "utf8");
    assert.match(decision, /^# Decision: sentinel-2026-11-25-ufw\.md\n\nApproved by Ethan on \d{4}-/);
    assert.match(decision, /Note: Go ahead tonight\./);
    // The decision names the exact text it was about, so whatever acts on it can check the file is unchanged.
    const { createHash } = await import("node:crypto");
    const body = await readFile(join(dir, "sentinel-2026-11-25-ufw.md"), "utf8");
    assert.match(decision, new RegExp(`Text sha256: ${createHash("sha256").update(body).digest("hex")}\n$`));
    // The decision file is not itself a proposal.
    list = await (await call("/api/proposals", { headers: { cookie: owner } })).json();
    assert.equal(list.proposals.length, 1);
    assert.equal(list.proposals[0].decision, "approved");

    // An edited proposal is sent again and keeps its decision; a deleted one is dropped.
    await writeFile(join(dir, "sentinel-2026-11-25-ufw.md"), "# Proposal: turn on ufw (revised)\n");
    await run();
    list = await (await call("/api/proposals", { headers: { cookie: owner } })).json();
    assert.deepEqual([list.proposals[0].title, list.proposals[0].decision], ["Proposal: turn on ufw (revised)", "approved"]);
    await unlink(join(dir, "sentinel-2026-11-25-ufw.md"));
    await run();
    list = await (await call("/api/proposals", { headers: { cookie: owner } })).json();
    assert.equal(list.proposals.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a long proposal is cut to fit the hub's request limit", async () => {
  const { call, cookie, dir, run } = await setup();
  try {
    await writeFile(join(dir, "registrar-2026-11-25-big.md"), `# Big\n${"x".repeat(200_000)}`);
    await run();
    const list = await (await call("/api/proposals", { headers: { cookie: await cookie("ethan") } })).json();
    assert.equal(list.proposals.length, 1);
    assert.match(list.proposals[0].body, /cut short here; the full file is .*registrar-2026-11-25-big\.md\)$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("signed-out visitors cannot read proposals", async () => {
  const { call } = await setup();
  assert.equal((await call("/api/proposals")).status, 403);
});

test("the decision ledger keeps a proposal's whole life, after the file is gone", async () => {
  const { call, cookie, dir, run } = await setup();
  try {
    const file = join(dir, "fleet-steward-2026-11-25-psu.md");
    await writeFile(file, "# Swap the shared PSU\n\n**Risk:** medium (a reboot of two Pis)\n");
    await run();
    const owner = await cookie("ethan");
    const get = async (path) => (await call(path, { headers: { cookie: owner } })).json();
    let [p] = (await get("/api/proposals")).proposals;
    assert.deepEqual([p.risk, p.changedSinceDecided], ["medium", false]);

    await call("/api/proposals/decide", { method: "POST", headers: { cookie: owner, ...JSON_TYPE }, body: JSON.stringify({ id: p.id, approve: true, note: "Weekend." }) });
    await writeFile(join(dir, "fleet-steward-2026-11-25-psu.STATUS.md"), "Applied 2026-11-26.\n");
    await run();
    // Rewritten after approval: the page flags it and the ledger says so.
    await writeFile(file, "# Swap the shared PSU\n\nRisk: high\n");
    await run();
    [p] = (await get("/api/proposals")).proposals;
    assert.deepEqual([p.risk, p.changedSinceDecided], ["high", true]);

    await unlink(file);
    await run();
    assert.equal((await get("/api/proposals")).proposals.length, 0);

    const ledger = await get("/api/ledger?staff=fleet-steward");
    assert.deepEqual(ledger.lines.map((l) => l.event), ["withdrawn", "changed", "status", "approved", "proposed"]);
    const approved = ledger.lines.find((l) => l.event === "approved");
    assert.deepEqual([approved.byName, approved.note, approved.title], ["Ethan", "Weekend.", "Swap the shared PSU"]);
    assert.notEqual(approved.sha, ledger.lines.find((l) => l.event === "changed").sha);
    assert.equal(ledger.lines.find((l) => l.event === "proposed").note, "Risk: medium");
    assert.deepEqual(ledger.staff, [{ name: "fleet-steward", lines: 5 }]);
    assert.equal((await get("/api/ledger?staff=sentinel")).lines.length, 0);
    assert.equal((await call("/api/ledger")).status, 403);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

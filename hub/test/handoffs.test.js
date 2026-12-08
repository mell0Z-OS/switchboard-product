// Between staff: reports a floor sends, and the feed of handoffs written as a
// conversation (decision log, reports, the lead's orders). A fake floor plays
// the lead's machine through POST /api/report.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Registry } from "../src/registry.js";
import { Auth } from "../src/auth.js";
import { Site } from "../src/site.js";
import { createApp } from "../src/app.js";
import { buildHandoffs } from "../src/handoffs.js";
import { loadConfig, tick } from "../../floor/floor.mjs";

const HQ = "mellonbot-dev-token-000000000000";
const PASSWORD = "correct horse battery";
const JSON_TYPE = { "content-type": "application/json" };
const LAN = { remoteAddress: "192.168.1.50" };
const T = 1_700_000_000_000;
const DAY = 24 * 3600_000;

const staff = (name) => ({ name, status: "running", answers: true });
const HQ_AGENTS = ["chief-of-staff", "fleet-steward", "sentinel", "operator", "auditor"].map(staff);
const sha = (s) => createHash("sha256").update(s).digest("hex");
const report = (who, file, title, text, mtime) => ({ staff: who, file, title, mtime, sha: sha(text), text });
const listed = ({ text, ...meta }) => meta;

async function setup() {
  const db = openDb(":memory:");
  const auth = new Auth(db, {});
  auth.importFloor("hq", HQ);
  await auth.addUser({ username: "ethan", displayName: "Ethan", role: "owner", password: PASSWORD });
  await auth.addUser({ username: "sam", displayName: "Sam", role: "manager", password: PASSWORD });
  let now = T;
  const app = createApp({ registry: new Registry(db), auth, site: new Site(db), clock: () => now });
  const call = (path, init) => app.fetch(new Request(`http://hub.lan:7420${path}`, init), LAN);
  const login = async (username) => {
    const res = await call("/api/login", { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ username, password: PASSWORD }) });
    return res.headers.get("set-cookie").split(";")[0];
  };
  const as = (cookie) => ({
    get: (path) => call(path, { headers: { cookie } }),
    post: (path, body) => call(path, { method: "POST", headers: { ...JSON_TYPE, cookie }, body: JSON.stringify(body) }),
  });
  const floor = async (body) =>
    (await call("/api/report", { method: "POST", headers: { ...JSON_TYPE, authorization: `Bearer ${HQ}` }, body: JSON.stringify(body) })).json();
  await floor({ agents: HQ_AGENTS });

  const owner = as(await login("ethan"));
  await owner.post("/api/settings/lead", { agentId: "hq/chief-of-staff" });

  const feed = async (query = "") => (await (await owner.get(`/api/handoffs${query}`)).json()).items;
  const lines = (items) => items.map((i) => [i.who, i.verb, i.title]);
  const textOf = async (kind, id) => (await owner.get(`/api/handoffs/text?kind=${kind}&id=${encodeURIComponent(id)}`)).json();
  // The floor's whole proposals folder, as it grows.
  const folder = new Map();
  const proposed = async (file, body, status = "") => {
    const s = sha(body + status);
    folder.set(file, s);
    await floor({ proposals: [...folder].map(([name, hash]) => ({ file: name, sha: hash })) });
    await floor({ proposalBodies: [{ file, sha: s, body, status }] });
  };
  const commandsTo = (agentId) => db.prepare("SELECT * FROM commands WHERE agent_id = ? ORDER BY seq").all(agentId);
  // The floor delivers an order and its hook starts the run.
  const start = async (id) => {
    await floor({ acks: [id] });
    await floor({ results: [{ id, ok: true, output: "started" }] });
  };
  const order = (file, to, text) => ({ file, to, text, why: "asked", mtime: now });
  // The owner's message, sent to the lead and running.
  const asked = async (text = "Why did the timers skip?") => {
    const { item } = await (await owner.post("/api/conversation", { text })).json();
    await start(item.commandId);
    return item;
  };
  return {
    db, call, floor, owner, feed, lines, textOf, proposed, commandsTo, start, order, asked,
    cookie: login,
    tick: (ms) => { now += ms; },
    now: () => now,
  };
}

test("a report is listed, wanted, stored and shown; an unchanged one is not wanted again", async () => {
  const { floor, feed, lines, textOf, now } = await setup();
  const r = report("sentinel", "2026-12-08-ufw-audit.md", "UFW audit", "# UFW audit\n\nAll closed.\n", now());

  const first = await floor({ reports: [listed(r)] });
  assert.deepEqual(first.wantReports, [{ staff: "sentinel", file: r.file }]);
  // Nothing is shown until the floor has sent the text.
  assert.deepEqual(await feed(), []);

  // The body comes in a request of its own, with no agents.
  assert.equal((await floor({ reportBodies: [r] })).ok, true);
  assert.deepEqual((await floor({ reports: [listed(r)] })).wantReports, []);

  const items = await feed();
  assert.deepEqual(lines(items), [["sentinel", "posted a report", "UFW audit"]]);
  assert.deepEqual(items[0].ref, { kind: "report", id: "hq/sentinel/2026-12-08-ufw-audit.md" });
  assert.equal(items[0].at, r.mtime);
  assert.equal((await textOf("report", items[0].ref.id)).text, "# UFW audit\n\nAll closed.\n".trim());

  // Rewritten text has another sha, and is wanted again.
  const edited = report("sentinel", r.file, "UFW audit", "# UFW audit\n\nOne port open.\n", now() + 1000);
  assert.deepEqual((await floor({ reports: [listed(edited)] })).wantReports, [{ staff: "sentinel", file: r.file }]);
  await floor({ reportBodies: [edited] });
  assert.equal((await textOf("report", items[0].ref.id)).text, "# UFW audit\n\nOne port open.");
  assert.equal((await feed()).length, 1);
});

test("a real floor's reports folder reaches Between staff, once per version of each file", async () => {
  const { call, owner, now } = await setup();
  const dir = await mkdtemp(join(tmpdir(), "switchboard-reports-"));
  try {
    await mkdir(join(dir, "reports", "sentinel"), { recursive: true });
    const file = join(dir, "reports", "sentinel", "2026-12-08-ufw.md");
    await writeFile(file, "# UFW audit\n\nAll closed.\n");
    await utimes(file, new Date(now() - 60_000), new Date(now() - 60_000));
    const cfg = loadConfig(JSON.stringify({
      machine: "hq", endpoint: "http://hub.lan:7420/api/report", token: HQ, stateFile: join(dir, "state.json"),
      discover: { claudeCode: false, claudeAgents: false, systemd: false }, reportsDir: join(dir, "reports"),
      agents: [{ name: "sentinel", status: "stopped" }],
    }));
    const posts = [];
    const fetchImpl = (url, init) => {
      posts.push(JSON.parse(init.body));
      return call("/api/report", init);
    };
    const run = () => tick(cfg, HQ, { inflight: {}, results: {} }, { fetchImpl });

    await run();
    assert.deepEqual(posts[0].reports.map((r) => r.file), ["2026-12-08-ufw.md"]);
    assert.equal(posts[1].reportBodies[0].file, "2026-12-08-ufw.md");
    assert.equal(posts[1].agents, undefined);
    const items = (await (await owner.get("/api/handoffs")).json()).items;
    assert.deepEqual(items.map((i) => [i.who, i.verb, i.title]), [["sentinel", "posted a report", "UFW audit"]]);

    // Nothing changed: the hub asks for nothing.
    posts.length = 0;
    await run();
    assert.equal(posts.length, 1);

    await writeFile(file, "# UFW audit\n\nOne port open.\n");
    await run();
    assert.equal(posts.at(-1).reportBodies[0].text, "# UFW audit\n\nOne port open.\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("report text is clipped and control characters removed", async () => {
  const { floor, textOf, now } = await setup();
  const text = `a\u0000b\u0007c\td\ne\r\u001bf\u007fg${"x".repeat(40 * 1024)}`;
  await floor({ reportBodies: [report("sentinel", "2026-12-08-big.md", "Big", text, now())] });
  const stored = (await textOf("report", "hq/sentinel/2026-12-08-big.md")).text;
  assert.ok(stored.startsWith("abc\td\nefg"), JSON.stringify(stored.slice(0, 20)));
  // 20 KB, and a little room for the floor's own cut note.
  assert.ok(Buffer.byteLength(stored) <= 20 * 1024 + 256, `${Buffer.byteLength(stored)} bytes`);
  assert.ok(Buffer.byteLength(stored) > 20 * 1024 - 1024);
});

test("a short report list never deletes, and a heartbeat without one has nothing to say", async () => {
  const { floor, feed, lines, now } = await setup();
  const a = report("sentinel", "2026-12-08-a.md", "First", "first", now());
  const b = report("auditor", "2026-12-08-b.md", "Second", "second", now() + 1);
  await floor({ reportBodies: [a] });
  await floor({ reportBodies: [b] });

  // The floor may list only part of its folder, or leave the list out entirely.
  const partial = await floor({ reports: [listed(b)] });
  assert.deepEqual(partial.wantReports, []);
  const none = await floor({ agents: HQ_AGENTS });
  assert.equal(none.wantReports, undefined);
  const empty = await floor({ reports: [] });
  assert.deepEqual(empty.wantReports, []);
  assert.deepEqual(lines(await feed()).map((l) => l[2]), ["First", "Second"]);
});

test("a malformed report list is refused, and invalid entries are skipped", async () => {
  const { call, floor, now } = await setup();
  const res = await call("/api/report", { method: "POST", headers: { ...JSON_TYPE, authorization: `Bearer ${HQ}` }, body: JSON.stringify({ reports: "all" }) });
  assert.equal(res.status, 400);
  const r = report("sentinel", "2026-12-08-ok.md", "Fine", "fine", now());
  const out = await floor({ reports: [null, { staff: "../etc", file: "x.md", sha: r.sha }, { staff: "sentinel", file: "x.txt", sha: r.sha }, { staff: "sentinel", file: "y.md", sha: "nope" }, listed(r)] });
  assert.deepEqual(out.wantReports, [{ staff: "sentinel", file: r.file }]);
  // A body that is not an array, or whose entries are unusable, stores nothing and breaks nothing.
  const bad = await call("/api/report", { method: "POST", headers: { ...JSON_TYPE, authorization: `Bearer ${HQ}` }, body: JSON.stringify({ reportBodies: {} }) });
  assert.equal(bad.status, 400);
  assert.equal((await floor({ reportBodies: [null, { staff: "sentinel", file: r.file, sha: r.sha }, { ...r, text: 5 }] })).ok, true);
  assert.deepEqual((await floor({ reports: [listed(r)] })).wantReports, [{ staff: "sentinel", file: r.file }]);
});

test("the feed runs oldest to newest across orders, reports and proposals", async () => {
  const { owner, floor, feed, lines, proposed, tick, now } = await setup();
  const file = "sentinel-2026-11-25-close-port.md";
  await owner.post("/api/commands", { action: "direct", agentId: "hq/sentinel", message: "Audit the firewall" });
  tick(1000);
  await floor({ reportBodies: [report("sentinel", "2026-12-08-ufw.md", "UFW audit on HQ", "text", now())] });
  tick(1000);
  await proposed(file, "# Close port 7420 on network-bot\n\nRisk: medium\n");
  tick(1000);
  await owner.post("/api/proposals/decide", { id: `hq/${file}`, approve: true });

  const items = await feed();
  assert.deepEqual(lines(items), [
    ["Ethan", "→ sentinel", "Instructions: Audit the firewall"],
    ["sentinel", "posted a report", "UFW audit on HQ"],
    ["sentinel", "proposed", "Close port 7420 on network-bot"],
    ["Ethan", "approved", "Close port 7420 on network-bot"],
  ]);
  assert.deepEqual(items.map((i) => i.state), ["sent", undefined, "medium", undefined]);
  assert.deepEqual(items.map((i) => i.at), [...items.map((i) => i.at)].sort((a, b) => a - b));
  assert.deepEqual(items[2].ref, { kind: "proposal", id: `hq/${file}` });
});

test("a proposal speaks as its author: the file name before the date", async () => {
  const { floor, feed, lines, proposed, textOf } = await setup();
  await proposed("fleet-steward-2026-11-25-persistent-journal.md", "# Keep the journal across reboots\n");
  await proposed("loose-note.md", "# A note with no date\n");
  assert.deepEqual(lines(await feed()), [["fleet-steward", "proposed", "Keep the journal across reboots"], ["staff", "proposed", "A note with no date"]]);
  assert.equal((await textOf("proposal", "hq/fleet-steward-2026-11-25-persistent-journal.md")).text, "# Keep the journal across reboots\n");

  await floor({ proposals: [] });
  const items = await feed();
  assert.deepEqual(lines(items).slice(2), [["fleet-steward", "withdrew", "Keep the journal across reboots"], ["staff", "withdrew", "A note with no date"]]);
  assert.equal(items[2].ref, null);
});

test("the lead's order speaks as '<lead> (lead)' and is listed once", async () => {
  const { floor, feed, lines, asked, order, commandsTo, start, tick } = await setup();
  await asked();
  tick(1000);
  await floor({ outbox: [order("o1.json", "fleet-steward", "Check the timers")] });

  let items = await feed();
  assert.deepEqual(lines(items), [["chief-of-staff (lead)", "→ fleet-steward", "Instructions: Check the timers"]]);
  assert.equal(items[0].state, "sent");

  // A second order for the same busy member of staff waits, and is shown while it waits.
  const [first] = commandsTo("hq/fleet-steward");
  await start(first.id);
  await floor({ outbox: [order("o2.json", "fleet-steward", "Check the journal")] });
  items = await feed();
  assert.deepEqual(items.map((i) => [i.who, i.verb, i.state]), [
    ["chief-of-staff (lead)", "→ fleet-steward", "sent"],
    ["fleet-steward", "started", undefined],
    ["chief-of-staff (lead)", "→ fleet-steward", "waiting for fleet-steward"],
  ]);

  // When its turn comes the order is sent, and the one line becomes the decision log's.
  tick(1000);
  await floor({ answers: [{ id: first.id, text: "The timers ran." }] });
  items = await feed();
  assert.deepEqual(items.map((i) => [i.who, i.verb, i.state]), [
    ["chief-of-staff (lead)", "→ fleet-steward", "sent"],
    ["fleet-steward", "started", undefined],
    ["fleet-steward", "ended", "answered"],
    ["chief-of-staff (lead)", "→ fleet-steward", "sent"],
  ]);
  assert.deepEqual(items[2].ref, { kind: "answer", id: first.id });
});

test("a message to the lead and its run are in the conversation, not in Between staff", async () => {
  const { floor, owner, feed, lines, asked, commandsTo } = await setup();
  const message = await asked();
  await floor({ answers: [{ id: message.commandId, text: "They ran." }] });
  assert.deepEqual(await feed(), []);
  // The same words sent from the Staff page are an order like any other.
  await owner.post("/api/commands", { action: "direct", agentId: "hq/chief-of-staff", message: "Brief me" });
  assert.equal(commandsTo("hq/chief-of-staff").length, 2);
  assert.deepEqual(lines(await feed()), [["Ethan", "→ chief-of-staff", "Instructions: Brief me"]]);
});

test("the answer a run ended with opens from its ended line", async () => {
  const { floor, owner, feed, textOf, start } = await setup();
  await owner.post("/api/commands", { action: "direct", agentId: "hq/sentinel", message: "Audit the firewall" });
  const row = (await (await owner.get("/api/commands")).json()).commands[0];
  await start(row.id);
  await floor({ answers: [{ id: row.id, text: "All ports closed.\n" }] });
  const ended = (await feed()).find((i) => i.verb === "ended");
  assert.deepEqual(ended.ref, { kind: "answer", id: row.id });
  assert.equal((await textOf("answer", row.id)).text, "All ports closed.");
});

test("filtering by staff keeps what they said, what was said to them and what the lead asked of them", async () => {
  const { floor, feed, lines, asked, order, owner, tick, now } = await setup();
  await floor({ reportBodies: [report("sentinel", "2026-12-08-ufw.md", "UFW audit", "x", now()), report("auditor", "2026-12-08-logs.md", "Log review", "y", now())] });
  await asked();
  await floor({ outbox: [order("o1.json", "fleet-steward", "Check the timers")] });
  tick(1000);
  await owner.post("/api/commands", { action: "direct", agentId: "hq/sentinel", message: "Recheck ufw" });

  assert.deepEqual(lines(await feed("?staff=auditor")), [["auditor", "posted a report", "Log review"]]);
  assert.deepEqual(lines(await feed("?staff=sentinel")).map((l) => l[1]), ["posted a report", "→ sentinel"]);
  assert.deepEqual(lines(await feed("?staff=fleet-steward")), [["chief-of-staff (lead)", "→ fleet-steward", "Instructions: Check the timers"]]);
  // The lead is on both ends of what it ordered.
  assert.deepEqual(lines(await feed("?staff=chief-of-staff")), [["chief-of-staff (lead)", "→ fleet-steward", "Instructions: Check the timers"]]);
  assert.deepEqual(await feed("?staff=nobody"), []);
});

test("the feed covers the last 7 days unless told otherwise, and keeps the newest 500", async () => {
  const { db, floor, feed, now } = await setup();
  await floor({ reportBodies: [report("sentinel", "2026-11-01-old.md", "Old", "x", now() - 8 * DAY), report("sentinel", "2026-12-07-recent.md", "Recent", "x", now() - DAY)] });
  assert.deepEqual((await feed()).map((i) => i.title), ["Recent"]);
  assert.deepEqual((await feed(`?since=${now() - 9 * DAY}`)).map((i) => i.title), ["Old", "Recent"]);

  const add = db.prepare("INSERT INTO reports (machine, staff, file, title, mtime, sha, text, first_seen) VALUES ('hq', 'auditor', ?, ?, ?, ?, '', ?)");
  for (let n = 0; n < 510; n++) add.run(`2026-12-08-${n}.md`, `R${n}`, now() - 3600_000 + n, sha(String(n)), now());
  const items = await feed();
  assert.equal(items.length, 500);
  assert.equal(items.at(-1).title, "R509");
  assert.equal(items[0].title, "R10");
});

test("the feed and its text are for signed-in people only", async () => {
  const { call, floor, cookie, now } = await setup();
  await floor({ reportBodies: [report("sentinel", "2026-12-08-ufw.md", "UFW audit", "x", now())] });
  assert.equal((await call("/api/handoffs")).status, 403);
  assert.equal((await call("/api/handoffs/text?kind=report&id=hq/sentinel/2026-12-08-ufw.md")).status, 403);
  // A floor's token is not a person.
  assert.equal((await call("/api/handoffs", { headers: { authorization: `Bearer ${HQ}` } })).status, 403);
  const sam = { cookie: await cookie("sam") };
  assert.equal((await call("/api/handoffs", { headers: sam })).status, 200);
  assert.equal((await call("/api/handoffs/text?kind=report&id=hq/sentinel/2026-12-08-ufw.md", { headers: sam })).status, 200);
});

test("handoff text: an unknown kind is a bad request and a missing text is not found", async () => {
  const { owner } = await setup();
  assert.equal((await owner.get("/api/handoffs/text?kind=memo&id=x")).status, 400);
  for (const [kind, id] of [["report", "hq/sentinel/none.md"], ["report", "hq/sentinel"], ["proposal", "hq/none.md"], ["proposal", "none"], ["answer", "cmd_none"]]) {
    assert.equal((await owner.get(`/api/handoffs/text?kind=${kind}&id=${encodeURIComponent(id)}`)).status, 404, `${kind} ${id}`);
  }
});

test("a status note reads as 'applied' only when it says so, and is spoken by the member of staff it names", async () => {
  const { feed, lines, proposed } = await setup();
  await proposed("sentinel-2026-11-25-ufw.md", "# Close ufw\n", "Applied 2026-11-26T10:02 by operator");
  await proposed("sentinel-2026-11-26-ssh.md", "# Tighten ssh\n", "Not applied yet.");
  await proposed("sentinel-2026-11-27-dns.md", "# Move dns\n", "Applied 2026-11-27T09:00 by someone-else");
  assert.deepEqual(lines(await feed()), [
    ["sentinel", "proposed", "Close ufw"],
    ["operator", "applied", "Applied 2026-11-26T10:02 by operator"],
    ["sentinel", "proposed", "Tighten ssh"],
    ["sentinel", "updated the status", "Not applied yet."],
    ["sentinel", "proposed", "Move dns"],
    ["sentinel", "applied", "Applied 2026-11-27T09:00 by someone-else"],
  ]);
});

test("a report entry with a missing or non-string staff, file or sha is skipped, never a 500", async () => {
  const { floor, feed, now } = await setup();
  const r = report("sentinel", "2026-12-08-ok.md", "Fine", "fine", now());
  const bad = [
    { file: r.file, sha: r.sha },
    { staff: ["sentinel"], file: r.file, sha: r.sha },
    { staff: 5, file: r.file, sha: r.sha },
    { staff: "sentinel", sha: r.sha },
    { staff: "sentinel", file: [r.file], sha: r.sha },
    { staff: "sentinel", file: r.file },
    { staff: "sentinel", file: r.file, sha: [r.sha] },
  ];
  const listedOut = await floor({ reports: [...bad, listed(r)] });
  assert.deepEqual(listedOut.wantReports, [{ staff: "sentinel", file: r.file }]);
  assert.equal((await floor({ reportBodies: bad.map((b) => ({ ...b, title: "T", mtime: now(), text: "x" })) })).ok, true);
  assert.deepEqual(await feed(), []);
  assert.deepEqual((await floor({ reports: [listed(r)] })).wantReports, [{ staff: "sentinel", file: r.file }]);
});

test("a waiting lead order's title is cleaned and cut like the log's, and is the same once it is sent", async () => {
  const { floor, feed, asked, order, commandsTo, start, tick } = await setup();
  await asked();
  await floor({ outbox: [order("o1.json", "fleet-steward", "Check the timers")] });
  const [first] = commandsTo("hq/fleet-steward");
  await start(first.id);
  const text = `Check the journal\u0007 too\n${"y".repeat(1500)}\nlast line`;
  await floor({ outbox: [order("o2.json", "fleet-steward", text)] });

  const waiting = (await feed()).find((i) => i.state === "waiting for fleet-steward");
  assert.ok(waiting.title.length <= 300, `${waiting.title.length} characters`);
  assert.ok(waiting.title.startsWith("Instructions: Check the journal too\nyyy"), JSON.stringify(waiting.title.slice(0, 50)));
  assert.ok(!waiting.title.includes("\u0007"));

  tick(1000);
  await floor({ answers: [{ id: first.id, text: "The timers ran." }] });
  const sent = (await feed()).filter((i) => i.verb === "→ fleet-steward" && i.state === "sent");
  assert.equal(sent.length, 2);
  assert.equal(sent[1].title, waiting.title);
});

// ---- the pure builder ----

let seq = 0;
const line = (o) => ({ seq: ++seq, at: T + seq, kind: "order", event: "sent", subject: "cmd_1", title: "Instructions: hi", staff: "sentinel", machine: "hq", by: "ethan", byName: "Ethan", note: null, sha: null, ...o });
const verbs = (ledgerLines) => buildHandoffs({ ledgerLines, reports: [], conversationOrders: [] }).map((i) => [i.who, i.verb, i.state]);

test("each decision-log event reads as one handoff", () => {
  const prop = { kind: "proposal", subject: "hq/sentinel-2026-11-25-ufw.md", title: "Close port 7420", staff: "sentinel", by: null, byName: null };
  assert.deepEqual(verbs([
    line({ event: "held", note: "Waits for sign-off: may delete something" }),
    line({ event: "held", subject: "memo_1", staff: null, title: "All-staff memo: hi", note: "to 3 staff" }),
    line({ event: "signed-off", by: "ethan", byName: "Ethan" }),
    line({ event: "declined", by: "ethan", byName: "Ethan" }),
    line({ event: "done", by: null, byName: null }),
    line({ event: "failed", by: null, byName: null, note: "hook refused" }),
    line({ event: "ended", by: null, byName: null, note: "ended without an answer · it stopped" }),
    line({ ...prop, event: "proposed", note: "Risk: high" }),
    line({ ...prop, event: "changed", note: "Rewritten after it was approved." }),
    line({ ...prop, event: "approved", by: "ethan", byName: "Ethan" }),
    line({ ...prop, event: "declined", by: "ethan", byName: "Ethan" }),
    line({ ...prop, event: "status", note: "Applied 2026-11-26T10:02 by operator" }),
    line({ ...prop, event: "withdrawn" }),
  ]), [
    ["Ethan", "→ sentinel", "held"],
    ["Ethan", "→ all staff", "held"],
    ["Ethan", "approved", undefined],
    ["Ethan", "declined", undefined],
    ["sentinel", "started", undefined],
    ["sentinel", "started", "could not start"],
    ["sentinel", "ended", "ended without an answer"],
    ["sentinel", "proposed", "high"],
    ["sentinel", "changed", undefined],
    ["Ethan", "approved", undefined],
    ["Ethan", "declined", undefined],
    ["sentinel", "applied", undefined],
    ["sentinel", "withdrew", undefined],
  ]);
});

test("a status line reads as its note, and a proposal's lines open the proposal", () => {
  const items = buildHandoffs({
    ledgerLines: [line({ kind: "proposal", event: "status", subject: "hq/sentinel-2026-11-25-ufw.md", title: "Close port 7420", note: "Applied 2026-11-26T10:02 by operator\nlog follows" })],
    reports: [], conversationOrders: [],
  });
  assert.equal(items[0].title, "Applied 2026-11-26T10:02 by operator");
  assert.deepEqual(items[0].ref, { kind: "proposal", id: "hq/sentinel-2026-11-25-ufw.md" });
});

test("the builder drops what is older than since, sorts by time then log order, and skips lead orders the log already has", () => {
  const items = buildHandoffs({
    ledgerLines: [
      line({ at: T + 50, seq: 9, event: "done", by: null, byName: null, subject: "cmd_2" }),
      line({ at: T + 50, seq: 8, event: "sent", by: "lead:hq/chief-of-staff", byName: "chief-of-staff (lead)", subject: "cmd_2" }),
      line({ at: T - 5, seq: 7, event: "sent", subject: "cmd_0" }),
    ],
    reports: [{ machine: "hq", staff: "auditor", file: "r.md", title: "Log review", at: T + 10 }],
    conversationOrders: [
      { at: T + 40, lead: "chief-of-staff", to: "sentinel", text: "Recheck", state: "sent", commandId: "cmd_2" },
      { at: T + 60, lead: "chief-of-staff", to: "operator", text: "Apply it", state: "waiting for operator", commandId: null },
    ],
    since: T,
  });
  assert.deepEqual(items.map((i) => [i.who, i.verb, i.state]), [
    ["auditor", "posted a report", undefined],
    ["chief-of-staff (lead)", "→ sentinel", "sent"],
    ["sentinel", "started", undefined],
    ["chief-of-staff (lead)", "→ operator", "waiting for operator"],
  ]);
});

test("a status line reads 'applied' only when the text starts with Applied, and names who by its ending", () => {
  const staffNames = ["operator", "fleet-steward"];
  const status = (note, names = staffNames) => {
    const [item] = buildHandoffs({
      ledgerLines: [line({ kind: "proposal", event: "status", subject: "hq/sentinel-2026-11-25-ufw.md", title: "Close port 7420", staff: "sentinel", by: null, byName: null, note })],
      staffNames: names,
    });
    return [item.who, item.verb, item.title];
  };
  assert.deepEqual(status("Applied 2026-11-26T10:02 by operator"), ["operator", "applied", "Applied 2026-11-26T10:02 by operator"]);
  assert.deepEqual(status("applied by Fleet-Steward."), ["fleet-steward", "applied", "applied by Fleet-Steward."]);
  assert.deepEqual(status("APPLIED 2026-11-26T10:02 by operator\nlog follows"), ["operator", "applied", "APPLIED 2026-11-26T10:02 by operator"]);
  // Not a known member of staff: the proposal's author speaks.
  assert.deepEqual(status("Applied 2026-11-26T10:02 by someone-else"), ["sentinel", "applied", "Applied 2026-11-26T10:02 by someone-else"]);
  assert.deepEqual(status("Applied 2026-11-26T10:02 by operator", []), ["sentinel", "applied", "Applied 2026-11-26T10:02 by operator"]);
  // Anything else is a status update, spoken the same way.
  assert.deepEqual(status("Not applied yet."), ["sentinel", "updated the status", "Not applied yet."]);
  assert.deepEqual(status("Could not apply it, stopped by operator"), ["operator", "updated the status", "Could not apply it, stopped by operator"]);
  assert.deepEqual(status("Reapplied by operator"), ["operator", "updated the status", "Reapplied by operator"]);
});

test("a waiting lead order's title is cut and cleaned by the log's own rule", () => {
  const text = `Check the timers\u0007\n${"x".repeat(4000)}`;
  const [item] = buildHandoffs({ conversationOrders: [{ at: T, lead: "chief-of-staff", to: "operator", text, state: "waiting for operator", commandId: null }] });
  assert.equal(item.title.length, 300);
  assert.ok(item.title.startsWith("Instructions: Check the timers\nxxx"));
  assert.ok(!item.title.includes("\u0007"));
});

test("a renamed member of staff is filtered by their agent id and shown by their display name everywhere", async () => {
  const { owner, floor, feed, lines, start, commandsTo, asked, order, tick, now } = await setup();
  await owner.post("/api/profile", { id: "hq/sentinel", kind: "staff", displayName: "Security" });
  await owner.post("/api/commands", { action: "direct", agentId: "hq/sentinel", message: "Audit the firewall" });
  await start(commandsTo("hq/sentinel")[0].id);
  tick(1000);
  await floor({ reportBodies: [report("sentinel", "2026-12-08-ufw.md", "UFW audit", "x", now())] });
  tick(1000);
  await asked();
  await floor({ outbox: [order("o1.json", "Security", "Check the ports")] });
  tick(1000);
  await floor({ reportBodies: [report("auditor", "2026-12-08-logs.md", "Log review", "y", now())] });

  const expected = [
    ["Ethan", "→ Security", "Instructions: Audit the firewall"],
    ["Security", "started", "Instructions: Audit the firewall"],
    ["Security", "posted a report", "UFW audit"],
    ["chief-of-staff (lead)", "→ Security", "Instructions: Check the ports"],
  ];
  assert.deepEqual(lines(await feed("?staff=hq%2Fsentinel")), expected);
  // A display name still finds them.
  assert.deepEqual(lines(await feed("?staff=Security")), expected);
  assert.deepEqual(lines(await feed("?staff=hq%2Fauditor")), [["auditor", "posted a report", "Log review"]]);
  // The lead is on both ends of what it ordered.
  assert.deepEqual(lines(await feed("?staff=hq%2Fchief-of-staff")), [["chief-of-staff (lead)", "→ Security", "Instructions: Check the ports"]]);
});

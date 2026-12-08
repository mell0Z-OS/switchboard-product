# Conversation Tab Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Conversation tab where the owner asks the hub's lead, the lead delegates through the sign-off rules, results come back into the thread, and a Between staff view shows existing handoffs as a conversation.

**Architecture:** The floor gains three optional folders (`answersDir`, `outboxDir`, `reportsDir`) and passes a command id and conversation flag to the direct hook. The hub learns when a run has really ended (`order/ended`), keeps a conversation (messages, queue, delegation with caps, one follow-up), stores reports, and serves a merged handoff feed. The page gets DOM-free view builders plus a new tab and two Settings controls. Ethan's team scripts on HQ change last, after a release.

**Tech Stack:** Node ≥ 22.13, `node:sqlite`, `node:test`, plain browser ES modules. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-08-conversation-tab-design.md`

## Global Constraints

- No runtime dependencies in hub or floor. CSP `script-src 'self'`; no inline scripts, no HTML from data (`textContent` only).
- Schema changes are new entries appended to `MIGRATIONS` in `hub/src/db.js`. Never edit a shipped migration.
- View logic in DOM-free modules under `hub/public/`, tested with `node --test` from `hub/test/`.
- Floor hooks are argv arrays, never shell strings; direct hook limit stays 25 s; order text stays on stdin.
- Wording: member of staff, floor, work order, lead. Lead display name is its staff name.
- Caps (spec): at most **5** orders accepted from the lead per reply; **one** automatic follow-up per person's message; any order written while answering a follow-up is held; outbox files older than **10 minutes** when first seen are not sent; report and answer text up to **20 KB** each; run with no end signal ends after **2 hours**.
- Only the owner signs off held orders. Lead orders are sent as a manager named `<lead name> (lead)`.
- Run tests with `npm test --workspace hub` and `npm test --workspace floor`.

## Review Focus

1. **The lead's floor goes offline mid-run.** No answer, no status change: the run must end at 2 hours as "no answer after 2 hours" and the conversation queue must move on, not stall forever. (Task 4 test `a run with no signal ends after two hours`; Task 7 test `the queue moves on after a run times out`.)
2. **The same outbox file or answer is reported twice** (floor retried after a failed post). It must create one order and one reply, not two. (Task 3 test `an outbox file is sent once and renamed`; Task 7 test `a resent outbox file does not make a second order`.)
3. **The lead is changed or cleared while messages wait.** Waiting messages must not go to the new lead silently; they are shown as "not sent: lead changed". (Task 7 test `changing the lead stops waiting messages`.)
4. **A manager asks the lead to do something the manager could not order.** The lead's resulting order must be held at least as often as the manager's would be. (Task 5 test `a lead order from a manager's question holds like the manager's`.)
5. **Report and answer text with control characters, very long lines, or markdown containing `<script>`.** Must be stored clipped and rendered as text only. (Task 8 test `report text is clipped and control characters removed`; Task 9 test `formatting never yields HTML`.)

---

### Task 1: Schema for runs, conversation, reports and answers

**Files:**
- Modify: `hub/src/db.js` (append one migration)
- Modify: `hub/src/ledger.js` (add `ended` to `EVENTS.order`, update header comment)
- Test: `hub/test/ledger.test.js`, `hub/test/registry.test.js`

**Interfaces:**
- Produces (columns): `commands.conversation TEXT` (`null` | `'message'` | `'fresh'` | `'followup'`), `commands.from_lead TEXT` (conversation message id that produced it, or null), `commands.ended_at INTEGER`, `commands.end_note TEXT` (`'answered'` | `'ended without an answer'` | `'no answer after 2 hours'`), `commands.stopped_at INTEGER` (first time the agent was seen stopped after start), `commands.seen_running INTEGER`; `agents.answers INTEGER NOT NULL DEFAULT 0`.
- Produces (tables):
  - `conversation (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, who TEXT NOT NULL, who_name TEXT, text TEXT, command_id TEXT, parent TEXT, state TEXT)` — kind ∈ `message|reply|order|result|followup|divider|refusal`; state for `message`: `waiting|sent|held|answered|failed|not sent`.
  - `reports (machine TEXT, staff TEXT, file TEXT, title TEXT, mtime INTEGER, sha TEXT, text TEXT, first_seen INTEGER, PRIMARY KEY (machine, staff, file))`.
  - `answers (command_id TEXT PRIMARY KEY, at INTEGER NOT NULL, text TEXT NOT NULL)`.
  - `outbox_seen (machine TEXT, file TEXT, at INTEGER, result TEXT, reason TEXT, PRIMARY KEY (machine, file))`.

- [ ] **Step 1: Write failing tests**

```js
test("the ledger accepts order/ended", () => {
  const l = new Ledger(openDb(":memory:"));
  l.record({ at: 1, kind: "order", event: "ended", subject: "cmd_1", title: "Instructions: x", note: "answered" });
  assert.equal(l.list().lines[0].event, "ended");
});
test("the schema has conversation, reports, answers and outbox_seen", () => {
  const db = openDb(":memory:");
  for (const t of ["conversation", "reports", "answers", "outbox_seen"])
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = ?").get(t), t);
  const cols = db.prepare("PRAGMA table_info(commands)").all().map((c) => c.name);
  for (const c of ["conversation", "from_lead", "ended_at", "end_note", "stopped_at", "seen_running"]) assert.ok(cols.includes(c), c);
});
```

- [ ] **Step 2: Run, expect FAIL** — `npm test --workspace hub` → `unknown ledger event order/ended`, missing tables.
- [ ] **Step 3: Append the migration and add `"ended"` to `EVENTS.order`.**
- [ ] **Step 4: Run, expect PASS** (whole hub suite still green).
- [ ] **Step 5: Commit** — `git commit -m "Add schema for run ends, the conversation, reports and answers"`

---

### Task 2: Floor passes the command id and conversation flag, and reports answers

**Files:**
- Modify: `floor/floor.mjs` (`loadConfig`, `runCaptured`, `executeCommand`, `snapshot`, `tick`)
- Test: `floor/test/floor.test.js`

**Interfaces:**
- Consumes: command delivered by the hub gains `conversation` (`"message"|"fresh"|"followup"|null`) — Task 4 adds it to `deliver()`.
- Produces:
  - config: `answersDir`, `outboxDir`, `reportsDir` (each optional, `expandHome`d like `proposalsDir`).
  - `runCaptured(argv, { input, timeoutMs, maxBytes, spawnImpl, env })` — `env` merged over `process.env`.
  - direct hook env: `SWITCHBOARD_COMMAND_ID=<cmd.id>`; `SWITCHBOARD_CONVERSATION=1` for `message`/`followup`, `fresh` for `fresh`, unset otherwise.
  - each agent in `snapshot()` carries `answers: true` when `answersDir` is set and the agent has a direct hook.
  - report body field `answers: [{ id, text }]` — files matching `/^cmd_[A-Za-z0-9-]{1,80}\.md$/` in `answersDir`, text cut at 20 KB; after a 2xx reply each is renamed `<id>.md.sent`.

- [ ] **Step 1: Failing tests**

```js
test("the direct hook gets the command id and conversation flag in its env", async () => { /* fakeSpawn captures opts.env */
  // cmd { id: "cmd_a", action: "direct", message: "hi", conversation: "message" }
  assert.equal(env.SWITCHBOARD_COMMAND_ID, "cmd_a");
  assert.equal(env.SWITCHBOARD_CONVERSATION, "1");
  // conversation "fresh" → "fresh"; null → undefined
});
test("answers are reported once and renamed .sent", async () => {
  // answersDir has cmd_a.md "The timers ran."; tick() against a test server
  assert.deepEqual(body.answers, [{ id: "cmd_a", text: "The timers ran." }]);
  // second tick: no answers field; file now cmd_a.md.sent
});
test("an answer over 20 KB is cut", async () => { assert.equal(body.answers[0].text.length <= 20 * 1024 + 80, true); });
test("snapshot marks agents with a direct hook as answering when answersDir is set", async () => { assert.equal(agents[0].answers, true); });
```

- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Rename only after `postReport` resolves; on failure leave the file for the next tick.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** — `git commit -m "Floor: pass command id and conversation flag, report run answers"`

---

### Task 3: Floor sends the outbox and reports

**Files:**
- Modify: `floor/floor.mjs`
- Test: `floor/test/floor.test.js`

**Interfaces:**
- Produces:
  - report body `outbox: [{ file, to, text, why, mtime }]` — files `/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.json$/` in `outboxDir`; unparseable JSON is sent as `{ file, error: "bad_json", mtime }`.
  - hub reply `outbox: [{ file, result: "sent"|"refused"|"expired", reason? }]` → floor renames `<file>.sent` / `<file>.refused` / `<file>.expired`, and for refused/expired writes `<file>.reason` containing the reason line.
  - report body `reports: [{ staff, file, title, mtime, sha }]` from `reportsDir/<staff>/*.md` (staff = subfolder name, at most 200 newest files overall); reply `wantReports: [{ staff, file }]` → floor posts `{ reportBodies: [{ staff, file, title, mtime, sha, text }] }` one per request, text cut at 20 KB. Mirrors `syncProposals`.

- [ ] **Step 1: Failing tests**

```js
test("an outbox file is sent once and renamed", async () => {
  // outboxDir/o1.json {"to":"fleet-steward","text":"check timers","why":"asked"}; server replies outbox:[{file:"o1.json",result:"sent"}]
  // tick twice → server saw o1.json once; o1.json.sent exists
});
test("a refused outbox file gets a reason file", async () => { /* reply refused, reason "unknown member of staff" → o1.json.refused + o1.json.reason */ });
test("reports are listed, then bodies sent only when asked", async () => {
  // reportsDir/sentinel/2026-12-08-ufw.md "# UFW audit\n..."; first reply wantReports:[{staff:"sentinel",file:"2026-12-08-ufw.md"}]
  assert.equal(list[0].title, "UFW audit");
  assert.equal(bodies[0].text.startsWith("# UFW audit"), true);
});
```

- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** in `tick()` after the proposals sync, each folder optional and its read errors logged, never thrown.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** — `git commit -m "Floor: send the lead's outbox and staff reports"`

---

### Task 4: The hub knows when a run has ended

**Files:**
- Create: `hub/src/runs.js`
- Modify: `hub/src/registry.js` (`normaliseAgent` keeps `answers`, `putAgent` stores it, `deliver()` adds `conversation`, `report()` accepts `answers` and calls `Runs.update`, `enqueue()` accepts `conversation` and `fromLead`)
- Test: `hub/test/runs.test.js`

**Interfaces:**
- Produces:
  - `export const RUN_LIMIT_MS = 2 * 3600_000; export const STOPPED_GRACE_MS = 30_000;`
  - `class Runs { constructor(db, ledger); update({ machine, answers, now }): Array<{ commandId, note }> }` — called inside `report()`'s transaction after agents are stored; returns runs ended in this call.
  - `Runs.busy(agentId, now): boolean` — true while the agent's latest `direct`/`broadcast` command is `done` (started) with `ended_at IS NULL`, or is `queued`/`acked`.
  - `Runs.answer(commandId): string | null`.
  - `registry.enqueue({ ..., conversation = null, fromLead = null })` stores both columns.
  - `registry.report()` return gains `ended` (the list from `Runs.update`) for Task 7 to consume.
- End rules (spec): for started, unended commands on agents with `answers = 1`, in order: answer present → `answered`; agent seen `stopped` for ≥ `STOPPED_GRACE_MS` and (`seen_running` or ≥ 2 min since start) → `ended without an answer`, note gets the agent's last log line; ≥ `RUN_LIMIT_MS` since `finished_at` → `no answer after 2 hours`. Each writes `order/ended` once (`note` = end note). Agents with `answers = 0` never get `order/ended`.

- [ ] **Step 1: Failing tests**

```js
test("an answer ends the run as answered and writes order/ended once", () => { /* enqueue direct → ack → result ok → report answers [{id,text}] twice */
  assert.equal(ledger lines with event "ended", 1); assert.equal(runs.answer(id), "The timers ran.");
});
test("stopped for 30 s after running ends without an answer", () => { /* running report, then stopped at t, then t+31s */ });
test("stopped is not trusted in the first two minutes unless running was seen", () => {});
test("a run with no signal ends after two hours", () => { /* advance 2h+1ms */ assert.equal(note, "no answer after 2 hours"); });
test("floors without answers never write order/ended", () => {});
test("busy is true from queued until ended", () => {});
test("an answer for another machine's command is ignored", () => {});
```

- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** `hub/src/runs.js` and the registry wiring. Store answers (clip 20 KB, strip control chars except `\n\t`) with `INSERT OR IGNORE`.
- [ ] **Step 4: Run, expect PASS** (whole hub suite).
- [ ] **Step 5: Commit** — `git commit -m "Know when a run has really ended: order/ended from answers, stops and a 2 hour limit"`

---

### Task 5: Sign-off rule for the lead's orders

**Files:**
- Modify: `hub/src/signoff.js`
- Test: `hub/test/direction.test.js` (where `holdReason` is tested today; add there)

**Interfaces:**
- Produces: `holdReason({ role, action, message, lead = null })` where `lead = { appliesChanges: boolean, followUp: boolean, askerRole: "owner"|"manager"|null }`. Order of checks when `lead` is set: `appliesChanges` → `"applies a change"`; `followUp` → `"written while summing up results"`; then the manager word/action rules (the lead is always treated as role `manager`, whatever `role` says). `askerRole` adds nothing beyond that (a manager's question cannot loosen the rules because the lead is already held by the manager rules); it is recorded in the ledger note only.

- [ ] **Step 1: Failing tests**

```js
test("a lead order to staff who apply changes always waits", () => {
  assert.equal(holdReason({ role: "owner", action: "direct", message: "Apply x.md", lead: { appliesChanges: true, followUp: false, askerRole: "owner" } }), "applies a change");
});
test("a lead order written during a follow-up always waits", () => { /* "check the logs" → "written while summing up results" */ });
test("a lead order from a manager's question holds like the manager's", () => {
  const m = holdReason({ role: "manager", action: "direct", message: "deploy the fix" });
  const l = holdReason({ role: "owner", action: "direct", message: "deploy the fix", lead: { appliesChanges: false, followUp: false, askerRole: "manager" } });
  assert.equal(l, m);
});
test("a plain low-risk lead order goes straight out", () => { /* "check network-bot timers" → null */ });
```

- [ ] **Step 2: Run, expect FAIL.** — **Step 3: Implement.** — **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** — `git commit -m "Hold the lead's orders to staff who apply changes, and any written while summing up"`

---

### Task 6: Lead and "applies changes" settings

**Files:**
- Create: `hub/src/lead.js`
- Modify: `hub/src/app.js` (routes), `hub/src/site.js` untouched (lead lives in its own module on `meta`)
- Test: `hub/test/settings.test.js`

**Interfaces:**
- Produces:
  - `class Lead { constructor(db); get(): { agentId: string } | null; set(agentId: string | null); appliesChanges(): string[]; setAppliesChanges(ids: string[]) }` — stored in `meta` keys `lead_agent`, `applies_changes` (JSON array).
  - `GET /api/lead` (person): `{ lead: { agentId, name, machine, answers } | null, appliesChanges: [agentId] }`.
  - `POST /api/settings/lead` (owner): body `{ agentId: string|null }`. Refuses with 409 `not_staff` if the agent does not take instructions, 409 `no_answers` if its `answers` flag is 0. Calls `conversation?.leadChanged(now)` when a conversation is wired in (Task 7 wires it; until then the call is skipped).
  - `POST /api/settings/applies-changes` (owner): body `{ agentIds: string[] }` (unknown ids dropped).

- [ ] **Step 1: Failing tests** — owner sets lead → `GET /api/lead` names it; manager gets 403; agent without answers → 409 `no_answers`; equipment → 409 `not_staff`; clearing with `null` works; applies-changes round-trips.
- [ ] **Step 2: FAIL.** — **Step 3: Implement.** — **Step 4: PASS.**
- [ ] **Step 5: Commit** — `git commit -m "Let the owner name a lead and mark staff who apply changes"`

---

### Task 7: The conversation: messages, queue, delegation, results, follow-up

**Files:**
- Create: `hub/src/conversation.js`
- Modify: `hub/src/app.js` (routes, call `conversation.afterReport(out, machine, body)` from `POST /api/report`; return its `outbox` results in the reply)
- Test: `hub/test/conversation.test.js`

**Interfaces:**
- Consumes: `registry.enqueue({..., conversation, fromLead, sender, hold})`, `Runs.busy/answer`, `report()`'s `ended`, `holdReason({..., lead})`, `Lead`.
- Produces:
  - `export const MAX_ORDERS_PER_REPLY = 5; export const OUTBOX_MAX_AGE_MS = 10 * 60_000;`
  - `class Conversation { constructor({ db, registry, runs, lead, ledger }); post({ text, who: {username, displayName, role}, now }); fresh({ who, now }); list({ after = 0 }): { items, lead, busy }; afterReport({ machine, ended, outbox, now }): { outbox: Array<{file,result,reason?}> }; leadChanged(now) }`.
  - Routes (person): `GET /api/conversation?after=<seq>`, `POST /api/conversation` `{ text }` (1–4000 chars), `POST /api/conversation/fresh`. Sign-off of held order cards uses the existing `POST /api/signoff`.
- Behaviour (spec):
  - `post` stores a `message` row `waiting`, then `pump()`. `pump` sends the oldest waiting message only if the lead is not busy and nothing from the conversation is mid-run: `enqueue` direct to the lead with `conversation: "message"` (or `"fresh"` when the last item is a divider), `sender` = the person, `hold = holdReason({ role: person.role, action: "direct", message })`. Row → `sent` or `held`.
  - When the lead's conversation command ends: `answered` → `reply` row with the answer; otherwise a `reply` row stating the end note (and last log line). Message row → `answered` / `failed`. Then `pump()`.
  - Outbox (only from the lead's machine; others → `refused`, "not the lead's floor"): already in `outbox_seen` → return the stored result, no new order. `mtime` older than `OUTBOX_MAX_AGE_MS` → `expired`. `to` unknown, equipment, or the lead itself → `refused` + a `refusal` row. Over 5 accepted for the current reply → `refused` "more than 5 orders in one reply". Otherwise enqueue direct to the target, `sender = { username: "lead:<agentId>", displayName: "<name> (lead)", role: "manager" }`, `hold = holdReason({..., lead: { appliesChanges, followUp: current is followup, askerRole } })`, `fromLead` = the current message id; add an `order` row. If the target is busy, the order waits in the hub (`order` row state `waiting for <name>`) and is enqueued when its run ends.
  - When a delegated order ends: `result` row from that member of staff (end note, first line of answer).
  - Follow-up: when every order for one person's message is ended, declined, refused, expired, or held, and no follow-up exists for it, add a `followup` row and enqueue one direct to the lead with `conversation: "followup"`, text listing each order's name, state and first answer line; held ones listed as "waiting on Ethan". Never more than one per person's message.
  - `leadChanged`: every `waiting` message → `not sent` with text "lead changed".
  - `fresh`: adds a `divider` row; next message goes with `conversation: "fresh"`.

- [ ] **Step 1: Failing tests** (fake lead floor via `registry.report`)

```js
test("a message is sent to the lead and the answer comes back as a reply", () => {});
test("a second message waits until the lead's run ends", () => {});
test("the queue moves on after a run times out", () => {});
test("a low-risk lead order is sent; a risky one is held", () => {});
test("an order to staff who apply changes is held as 'applies a change'", () => {});
test("a sixth order in one reply is refused", () => {});
test("an order to an unknown name is refused and shown", () => {});
test("a resent outbox file does not make a second order", () => {});
test("an outbox file older than 10 minutes expires", () => {});
test("outbox from another floor is refused", () => {});
test("one follow-up after all orders end, listing held ones as waiting on Ethan", () => {});
test("orders written during the follow-up are held", () => {});
test("changing the lead stops waiting messages", () => {});
test("start fresh marks the next message fresh", () => {});
test("a manager's risky message waits for sign-off before reaching the lead", () => {});
```

- [ ] **Step 2: FAIL.** — **Step 3: Implement.** — **Step 4: PASS** (whole hub suite).
- [ ] **Step 5: Commit** — `git commit -m "Add the conversation with the lead: queue, delegation with caps, results and one follow-up"`

---

### Task 8: Reports and the Between staff feed

**Files:**
- Create: `hub/src/reports.js`, `hub/src/handoffs.js`
- Modify: `hub/src/app.js` (`POST /api/report` handles `reports` and `reportBodies`; new routes)
- Test: `hub/test/handoffs.test.js`

**Interfaces:**
- Produces:
  - `class Reports { constructor(db); sync(machine, list): { want: [{staff,file}] }; store(machine, bodies, now); get(machine, staff, file) }` — `want` lists files new or whose `sha` changed. Text clipped to 20 KB, control chars except `\n\t` removed.
  - `buildHandoffs({ ledgerLines, reports, conversationOrders, since, staff }): Array<{ at, who, verb, title, state?, ref }>` in `hub/src/handoffs.js` (pure). `who`: ledger `by_name` for decisions and person orders; `<lead> (lead)` sender for lead orders; proposal author = file name prefix before the first `-2` date (as `proposals.js` names authors); report → its `staff`. `verb` ∈ `posted a report|proposed|changed|approved|declined|applied|withdrew|→ <staff>|started|ended`. `ref` = `{ kind: "report"|"proposal"|"answer", id }` for the `›` link.
  - `GET /api/handoffs?since=<ms>&staff=<name>` (person) → `{ items }`, `since` default now − 7 days, cap 500 newest.
  - `GET /api/handoffs/text?kind=&id=` (person) → `{ text }` (report body, proposal body, or answer).
  - Reply to `POST /api/report` gains `wantReports`.

- [ ] **Step 1: Failing tests** — report listed → wanted → body stored → appears as "sentinel posted a report · UFW audit"; unchanged sha not wanted again; `report text is clipped and control characters removed`; feed order oldest→newest; filter by staff; lead order speaks as "chief-of-staff (lead)"; proposal author from file name.
- [ ] **Step 2: FAIL.** — **Step 3: Implement.** — **Step 4: PASS.**
- [ ] **Step 5: Commit** — `git commit -m "Store staff reports and serve handoffs as a conversation"`

---

### Task 9: DOM-free views for the thread and the feed

**Files:**
- Create: `hub/public/conversation.js`
- Test: `hub/test/conversation-view.test.js`

**Interfaces:**
- Consumes: `GET /api/conversation` items, `GET /api/handoffs` items, `span()` from `staff.js`.
- Produces:
  - `buildThread(items, { leadName, now }): Array<Line>` where `Line = { kind, who, time, text?, card? }`; `card = { to, text, why, state, label, canDecide, commandId }`. Labels: `sent`, `waiting: <reason>`, `waiting for <name>`, `started`, `could not start`, `done`, `failed`, `declined`, `refused`, `expired`. Waiting message shows `waiting for <lead>`; mid-run shows `thinking…`.
  - `formatText(text): Array<Block>` — `Block = { type: "p"|"list"|"code", lines: string[] }` plus inline `{ link: "<file>.md" }` for proposal file names. Never returns HTML strings.
  - `buildHandoffLines(items): Array<{ who, verb, title, state, ref, time }>`.

- [ ] **Step 1: Failing tests** — card labels per state; `formatting never yields HTML` (input `"<script>x</script>\n- a\n```\ncode\n```"` → blocks with literal text, no `<` interpretation); proposal file names become links; thinking/waiting lines.
- [ ] **Step 2: FAIL.** — **Step 3: Implement.** — **Step 4: PASS.**
- [ ] **Step 5: Commit** — `git commit -m "Add view builders for the conversation thread and Between staff"`

---

### Task 10: The Conversation tab and Settings controls on the page

**Files:**
- Modify: `hub/public/index.html` (nav link `#conversation` between Staff and Proposals; tab section with the two-view switch, thread, composer, feed with staff and 24h/7d/30d filters; Settings section "Lead" with a staff picker and "applies changes" checkboxes, owner only)
- Modify: `hub/public/app.js` (poll `/api/conversation?after=` and `/api/handoffs` only while the tab is shown, every 3 s; append new lines without re-rendering; Send/Decline on held cards call `/api/signoff`; Start fresh; `›` fetches `/api/handoffs/text`)
- Modify: `hub/public/app.css` (thread, card, feed styles using existing tokens; light and dark)
- Test: manual check in the browser (no DOM tests in this repo)

- [ ] **Step 1: Build the tab and settings.** Empty states: no lead → "Choose a lead in Settings to talk to one member of staff who can delegate." (owner) / "The owner has not chosen a lead yet." (manager). Lead without answers is not offered in the picker.
- [ ] **Step 2: Run the hub locally** (`npm start --workspace hub` with `devNoAuth` per README) with a fake floor posting answers and outbox files; check: send a message → thinking → reply; a held card shows Send/Decline and works; Between staff lists a report and an order; dark theme readable.
- [ ] **Step 3: Run all tests** — `npm test` → PASS.
- [ ] **Step 4: Commit** — `git commit -m "Add the Conversation tab and the lead settings"`

---

### Task 11: Ethan's team on HQ (outside this repo, after a release)

Done on HQ (`ssh hq`, run `hostname` first, expect `HQ`) once a hub and floor release carrying Tasks 1–10 is installed there through the normal package channel. `~/switchboard-team` is not in this repo; change it in place on HQ (it is not a git repo, so take a dated copy to `~/switchboard-team/backups/` first).

- [ ] **Step 1: `bin/dispatch`** — read `SWITCHBOARD_COMMAND_ID` and `SWITCHBOARD_CONVERSATION`. For `1`, pass `--resume "$(cat logs/<role>.session)"` when that file exists; for `fresh`, delete it first. Pass the command id to `narrate.py` as a third argument.
- [ ] **Step 2: `bin/narrate.py`** — on the stream's `result` event, write its text to `answers/<command id>.md` (write to `.tmp`, then rename), and store `session_id` in `logs/<role>.session` for the chief of staff.
- [ ] **Step 3: `bin/eyes_gate.py`** — allow the chief of staff to write `outbox/*.json`; nothing else widens.
- [ ] **Step 4: chief-of-staff agent file and `OPERATING.md` card** — in a conversation, answer directly; to delegate, write `outbox/<date>-<n>.json` `{to, text, why, command}` (with `command` = `$SWITCHBOARD_COMMAND_ID`, a unique file name, written to a temporary name then renamed; without `command` back-to-back orders are held) to roles in `OPERATING.md`, at most 5 per reply; read `*.refused`/`*.reason` to see what failed; stop writing "Suggested orders" blocks.
- [ ] **Step 5: HQ floor config** — add `"answersDir": "/home/ethan/switchboard-team/answers"`, `"outboxDir": "/home/ethan/switchboard-team/outbox"`, `"reportsDir": "/home/ethan/switchboard-team/reports"`; restart `switchboard-floor`.
- [ ] **Step 6: In Settings** set the lead to chief-of-staff and mark operator as applies changes. Ask "What's waiting on me?" and check the reply arrives; ask for a health check and check fleet-steward's order card, result and the follow-up appear.

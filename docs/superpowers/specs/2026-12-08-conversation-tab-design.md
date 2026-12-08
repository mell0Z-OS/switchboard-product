# Conversation tab: ask the lead, let it delegate, watch the handoffs

Status: design, for Ethan's approval. 8 December 2026.

Updated 8 December 2026 to match what is built: signed-off conversation work
waits in the hub; an outbox file may name the reply that wrote it
(`command`); floor folders hold regular files written under a temporary
name; the thread shows the newest 500 lines.

First of the four 8 December requests (the others, in order: a clearer view
of what has already happened; a local-model-or-cloud label on every task;
then the parked Dev testing tab, `2026-11-25-threads-and-lenses-design.md`).
This one covers two of Ethan's asks together: a clear conversation window,
and a way to move the chief of staff's instructions to staff without copy
and paste.

## Why

Ethan mostly wants to **ask the chief of staff questions and get answers**,
and to **tell the chief of staff what they want done and have it delegate**.
Ethan does not want to pick staff or write their orders himself. It would also
be good to **watch the staff's work move between them** as a conversation.

Today none of that is possible from the hub:

- Every order is a one-off `claude -p` run (`~/switchboard-team/bin/dispatch`)
  with no memory of earlier runs. Its answer lands in a report file on HQ;
  the hub only sees the last 60 log lines.
- The chief of staff cannot send orders. Its brief ends with "Suggested
  orders … ready to paste into the Staff page", which Ethan copies by hand.
- Staff never talk to one another. Work moves through reports, proposals,
  decisions and status files. The hub's decision log (`hub/src/ledger.js`)
  already records every order and proposal event, but not reports or a
  run's final answer.

## Goals

- One running conversation with the lead: Ethan writes, the lead answers in
  the thread, and it remembers what was said earlier.
- When the lead delegates, each order appears in the thread as a card. Low
  risk orders go out at once; risky ones wait for Ethan's **Send**, by the
  same rule as a manager's orders today. Every one lands in Decisions.
- Results of delegated work come back into the thread.
- A second view, **Between staff**, shows handoffs that already happen
  (reports, orders, proposals, decisions, status) written as a conversation.
- Built into the product: any hub can name one member of staff as its
  **lead**. On Ethan's hubs that is the chief of staff.

## Non-goals

- Staff talking to each other directly, or asking one another questions
  mid-task. Between staff only shows handoffs that already happen.
- More than one conversation, or a conversation with any member of staff
  other than the lead. (The Staff page keeps its Instructions for that.)
- The lead stopping, restarting or memoing staff. It can only give
  instructions.
- Keeping full run history or a timeline (the next project, "what happened").
- Labelling local or cloud models (the project after).
- Changing who decides: only the owner decides proposals and signs off held
  orders. (One rule is added, for the lead's orders: see Delegation.)

## Anti-goals: a failure even if it works

- **A runaway loop.** The lead delegates, results trigger the lead, the lead
  delegates again, and staff run all night. There are hard caps (below).
- **A way around sign-off.** Orders from the lead are never treated as the
  owner's. A manager asking the lead cannot get an order through that the
  manager could not have sent.
- **A wall of noise.** Between staff must be readable at a glance: one short
  line per handoff, with the full text one click away.
- **Answers that vanish.** A reply that arrived must stay in the thread after
  restarts, and a message Ethan typed must not be lost because the lead was
  busy.

## Constraints

- Hub: no runtime dependencies, Node ≥ 22.13, `node:sqlite`, plain browser
  JavaScript, CSP `script-src 'self'`. Schema changes are new entries
  appended to `MIGRATIONS` in `hub/src/db.js`.
- View logic in DOM-free modules (like `hub/public/staff.js`) tested with
  `node --test`.
- The page polls the API, as `app.js` does now. No new transport.
- Floors talk to the hub only through their existing report and command
  exchange; the hub never reaches into a machine's files.
- Floor commands run from local config and are never interpolated into a
  shell (`floor/floor.mjs`). The direct hook keeps its 25-second limit.
- Wording follows the product's: member of staff, floor, work order, lead.
- Staff on Ethan's team are eyes-only: they write only `reports/<role>/` and
  `proposals/` (`OPERATING.md` §2). The outbox and answers folders below are
  added to what the eyes gate allows; nothing else widens.

## Approaches considered (chosen by Ethan: A)

- **A. Part of the product. Chosen.** The tab ships in the `switchboard`
  package; the floor gains generic settings (reports folder, outbox folder,
  answers folder); Ethan's team scripts change only a little. Costs product
  care and tests; customers get it too, showing nothing until a lead is set.
- B. Lab only: the tab appears only when a floor matches Ethan's team folder
  layout. Faster on HQ, but a second, drifting lab-only piece in the product,
  and customers could not have it later without a rebuild.
- For staff discussion (decided with Ethan): watch existing handoffs as a
  conversation, rather than let staff message each other mid-task.

## The design

### The lead

In **Settings**, the owner picks one member of staff as the hub's lead (or
none). Only staff that take instructions can be chosen. The lead's display
name in the conversation is its staff name. With no lead set, the
Conversation tab says how to set one and Between staff still works.

### The Conversation tab

A new tab, **Conversation**, between Staff and Proposals. Two views,
switched at the top: **You and <lead>** (default) and **Between staff**.

```
 Conversation          [ You and chief-of-staff ]  [ Between staff ]

 You · 09:12     Why did network-bot's timers skip last night?
 chief-of-staff  Not sure yet. Asking fleet-steward.
   ┌ order → fleet-steward ─────────────────────────── sent ┐
   │ Check network-bot timers since the 12:06 reboot…       │
   └────────────────────────────────────────────────────────┘
   ┌ order → operator ──────────── waiting: may ship a change ┐
   │ fleet-steward-2026-11-25-persistent-journal.md         │
   │                                     [ Send ] [ Decline ]│
   └────────────────────────────────────────────────────────┘
 fleet-steward   done · 09:15 · timers ran at 02:00 and 03:00
 chief-of-staff  They ran. The brief was stale. Nothing to do.

 ┌──────────────────────────────────────────────────┐
 │ Ask or tell chief-of-staff…                [Send]│
 └──────────────────────────────────────────────────┘
```

**Sending a message.** Owners and managers can write to the lead. A message
is a work order of action `direct` to the lead, marked as a conversation
message. It goes through the same sign-off rule as any order from that
person (a manager's message whose wording looks risky waits for the owner).
The thread shows "thinking…" while the lead's run is going. It shows the
newest 500 lines, oldest first; earlier ones are kept but not shown.

**One at a time.** If the lead is still on a run, the hub keeps the new
message in the thread as "waiting for chief-of-staff" and sends it when the
run ends. Messages are never dropped because the lead was busy.

**Remembering.** The hub tells the direct hook that this order is a
conversation message (see Floor). On Ethan's team, `dispatch` then resumes
the lead's conversation session (`claude -p --resume <id>`, keeping the id
in a file beside the logs) instead of starting fresh. Orders sent to the
lead from the Staff page still start fresh runs. A **Start fresh** link in
the thread tells the hook to begin a new session; the thread shows a divider
"started fresh", and earlier messages stay visible. The first message
actually sent to the lead after the divider begins the new session; one
still held for sign-off or waiting in the hub does not use it up.

**The reply.** When the lead's run ends, its final answer comes back through
the floor's answers folder and appears in the thread as the lead's message.
Plain text with light formatting: paragraphs, lists, code blocks, links to
proposal files. If the run fails or ends with no answer, the thread says so
with the first line of the log.

### Delegation

While answering, the lead may write orders to its floor's **outbox**: one
small JSON file per order, `{ "to": "<staff name>", "text": "…", "why":
"…", "command": "<work order id>" }`. The floor sends them to the hub with
its next report.

`command` is optional: the id of the lead's work order whose run wrote the
file (the hook's `SWITCHBOARD_COMMAND_ID`). It ties the order to that
reply. Without it, the hub ties the order to the reply running, or the one
that ended last. Either way, when the hub cannot be sure which reply wrote
it (two replies could have, or `command` names a reply other than the
lead's latest), the order is tied to the latest reply and held with the
reason **could not tell which reply wrote it**. A `command` that names no
message to the lead, or a reply that is not running and did not end in the
last 10 minutes, is refused.

The hub turns each into a work order of action `direct` for that member of
staff, sent **as a manager** named after the lead ("chief-of-staff (lead)"),
through `holdReason` in `hub/src/signoff.js`:

- low risk: sent at once, card reads **sent**;
- risky wording: held, card reads **waiting: <reason>** with **Send** and
  **Decline** for the owner, exactly like a held order on the Staff page.

**Staff who apply changes always wait (decided by Ethan).** In Settings the
owner can mark members of staff as **applies changes** (on Ethan's hub: the
operator). Every order from the lead to one of them is held for the owner's
sign-off, whatever its wording, with the reason "applies a change". This
keeps the rule in `OPERATING.md` that approving is not ordering: Ethan
chooses when an approved proposal is applied. It is a new rule in
`hub/src/signoff.js` that applies to the lead's orders only; orders from
people are unchanged.

If the message that led to the delegation came from a manager, the lead's
orders are held whenever that manager's would have been, and never less.

The card shows who it is for, the text, the lead's "why" on hover/expand,
and its state through to **done** or **failed**. An order to an unknown
name, to equipment, or to the lead itself is refused, and the refusal is
shown in the thread so the lead's mistake is visible.

**Results.** When a delegated order finishes, a line appears in the thread
from that member of staff: done or failed, the time, and its answer's first
line, with the full answer one click away (if its floor has an answers
folder; otherwise the last log line).

**Follow-up.** When every order from one of the lead's replies has finished,
the hub sends the lead **one** automatic follow-up message listing the
results, so it can sum up ("They ran. The brief was stale."). It is shown in
the thread as a small system line, not as Ethan. A reply whose orders were
all refused or expired gets no follow-up: there are no results to sum up.

**Caps (against loops):**
- At most 5 orders accepted from the lead per reply; extra ones are refused
  and shown as refused.
- One automatic follow-up per message Ethan (or a manager) sends.
- Any order the lead writes while answering an automatic follow-up is held
  for the owner's sign-off, whatever its wording.
- Any order the hub cannot tie to one reply is held the same way, and counts
  against the latest reply's 5, never an earlier one's.
- Outbox files older than 10 minutes when the floor first sees them are not
  sent (shown as "expired" if they belong to the conversation).

### Between staff

A feed of handoffs, newest at the bottom like a chat, built from:

- the decision log: orders sent, held, signed off, declined, done, failed;
  proposals proposed, changed, approved, declined, status, withdrawn;
- **reports**, newly read by the floor from its reports folder;
- conversation orders from the lead.

Each handoff is one line, spoken by whoever did it:

```
 sentinel        posted a report · UFW audit on HQ                    ›
 sentinel        proposed · Close port 7420 on network-bot · medium   ›
 Ethan           approved · Close port 7420 on network-bot
 chief-of-staff  → operator · sentinel-2026-11-25-ufw.md          sent
 operator        applied · Applied 2026-11-26T10:02 by operator       ›
```

`›` opens the full text (report, proposal, status, answer) in place.
Filters: one member of staff; last 24 hours / 7 days / 30 days. Who "speaks"
each line: the person in `by` for decisions and owner/manager orders; the
lead for its orders; the proposal's author (its file name prefix, as the
Proposals tab does now) for proposals; the floor's staff name for reports.

### Floor (`floor/floor.mjs`, generic settings)

Three new optional folders in the floor config, each beside the existing
`proposalsDir`:

- **`reportsDir`**: one subfolder per member of staff (named as the staff
  are), holding `<date>-<topic>.md`. The floor reports new or changed files:
  staff, file name, title (first `#` line), modified time, and the text up to
  20 KB.
- **`outboxDir`**: delegation orders from the lead, as above. The floor sends
  each once, then renames it `*.sent` (or `*.refused` with the hub's reason
  in a sidecar line), so the lead can see what happened to it.
- **`answersDir`**: when a run ends, the hook writes `<command id>.md` with
  the run's final answer. The floor reports it (up to 20 KB) and marks it
  sent.

The floor reads only regular files in these folders: links, folders and
pipes are skipped. Answers and outbox files must be written to a temporary
name (for example `<name>.tmp`) and then renamed, so the floor never reads
one half-written.

The direct hook gets two environment variables: `SWITCHBOARD_COMMAND_ID`
(so the answer file can be named) and `SWITCHBOARD_CONVERSATION` (`1` for a
conversation message, `fresh` for the first after Start fresh, unset
otherwise). The order text stays on stdin. A floor without these folders
behaves exactly as now.

### Ethan's team (`~/switchboard-team`, not this repo)

Small changes, made after the product release that carries the above:

- `bin/dispatch`: pass the command id and conversation flag through; resume
  the lead's session for conversation messages; when the run ends, write the
  final answer (the `result` event of `stream-json`, which `narrate.py`
  already sees) to `answers/<command id>.md`. Write `command` (the run's
  `SWITCHBOARD_COMMAND_ID`) into every outbox file the lead's run writes, so
  each order is tied to the reply that wrote it.
- The chief-of-staff's card and agent file: in a conversation, answer
  questions directly; to delegate, write outbox files instead of "Suggested
  orders" blocks; only delegate to the roles in `OPERATING.md`.
- `bin/eyes_gate.py`: allow the chief of staff to write `outbox/`; allow the
  dispatch wrapper (not the role) to write `answers/`.
- The floor config on HQ: set `reportsDir`, `outboxDir`, `answersDir`.

### When a run has ended (builder check, designer's calls)

The direct hook only *starts* a run: `dispatch` answers "started <role>"
within seconds, and the hub marks the order `done` today. So:

- **Two moments, kept apart.** The existing `order/done` and `order/failed`
  keep their meaning: the floor delivered the order, or could not. Between
  staff and the cards show that moment as **started** (or **could not
  start**). A new decision-log event, **`order/ended`**, records the real end
  of the run, with a note: *answered*, *ended without an answer*, or *no
  answer after 2 hours*. Done/failed on cards and in Between staff come from
  `order/ended`.
- **What ends a run.** The first of: an answer file `<command id>.md` appears
  in `answersDir` (answered); the member of staff's status goes from running
  to stopped without one (ended without an answer, with its last log line);
  2 hours pass (no answer after 2 hours). The 10-minute ack expiry in
  `registry.js` is unchanged; it covers delivery, not the run.
- **Floors without `answersDir`** (including `messageUrl` agents) report no
  run end: their cards stop at **started**, and they never hold up a
  follow-up. A member of staff can be chosen as **lead** only if its floor
  reports an answers folder, since the conversation needs replies.
- **Busy staff.** The hub knows a member of staff is busy while its last
  order has started and not ended. The lead's messages and the lead's
  delegated orders wait in the hub for a busy member of staff and go out when
  its run ends (card reads **waiting for <name>**). Signed-off conversation
  work does the same: a held message, or a held order from the lead, that the
  owner sends waits in the hub as approved until its recipient is free, then
  goes out. Orders from the Staff page are unchanged: sent at once (and at
  sign-off), refused by the hook if busy.
- **Follow-up timing.** The follow-up goes when each order from the reply has
  ended, been declined, refused or expired, or is still held for sign-off.
  Held orders are listed in it as "waiting on Ethan" and do not hold it up. A
  held order signed off later does not trigger a second follow-up; its result
  appears in the thread as a line like any other.

### Hub storage

New tables via migrations, kept indefinitely (they are small):

- conversation messages: time, who (person, lead, member of staff, system),
  text, linked work order, kind (message, reply, order card, result,
  follow-up, divider, refusal);
- reports: staff, file, title, modified time, text (latest version of each
  file);
- answers: work order id, text.

The decision log stays the record of decisions and is not duplicated.

## Decided by Ethan

- Conversation is mostly asking the lead and telling it what to do; it
  delegates. Ethan does not pick staff.
- Staff discussion means watching existing handoffs as a conversation.
- Built into the product (approach A).
- Order: this, then what happened, then local or cloud, then Dev testing.
- The lead's orders to staff who apply changes (the operator) always wait for
  Ethan's sign-off.

## Designer's calls (check these)

- A "lead" setting rather than hard-coding the chief of staff.
- The lead's orders go through the manager sign-off rule, never the owner's.
- One automatic follow-up per message so the lead can sum up results, with
  the caps above.
- Messages wait in the hub while the lead is busy, rather than failing.
- Between staff includes reports, which means the floor starts sending
  report text (up to 20 KB each) to the hub on the LAN. Nothing new goes to
  the provider.

## Left to the builder

- Table layouts, API routes and their names.
- How "thinking…" and new lines appear while polling, without re-rendering
  the whole thread.
- The light formatting renderer, inside CSP and with no HTML passed through.
- How reports, outbox and answers ride on the floor's existing report
  (fields, batching, size limits within the numbers above).
- Exact wording of empty states and refusals, in the product's voice.

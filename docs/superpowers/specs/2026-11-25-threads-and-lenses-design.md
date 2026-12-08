# Threads and lenses: a Dev testing tab for pilot customers

Status: **parked 8 December 2026**, to be built after the four 8 December
requests (see Non-goals). Not yet approved. Open questions for Ethan when it
resumes: (1) does putting a customer on the pilot channel for the tab also
mean sending them pre-release builds, or is a separate per-tenant flag
needed? (2) what does a customer see on a fresh hub where only floors and
staff exist: a first-run step to add machines, accounts and files, sample
threads, or a sparse model?

Project 1 of 3. Revised 8 December
2026: it no longer replaces the Staff page. It lives on a **Dev testing** tab
that only pilot hubs show, and pilot customers send feedback on it from the
tab (see "Where it lives" and "Feedback from pilot customers").

## Why (8 December)

Ethan wants to put this interface in front of about 10 selected customers and
learn three things: whether they like interacting with it, whether it makes
sense to them, and whether it is a good visual picture of how their
Switchboard works. So it is a prototype people evaluate, on their own hub's
data, with feedback one click away. Rough edges are acceptable; hard-to-give
feedback is not.

## Why (25 November, still holds)

The owner opens Switchboard to improve the system, not to check who is busy.
The loop is: notice friction somewhere (a step that keeps getting blocked,
notes that keep going stale across machines), make a change aimed at it, and
see whether the next runs go better.

The current Staff page answers "who is busy right now?". It has no way to
record a piece of friction, tie a change to it, or say what "fixed" looks like.
Its one-off levers (instructions, start over, pull off the job, all-staff memo)
do not carry forward. Past runs are not kept, so there is no before and after.

The real example that started this: project files (CLAUDE.md, MEMORY.md, agent
briefs) kept going stale as agents improved them on different machines (laptop,
PC) and under two Claude accounts. The owner wanted to change the strategy for
keeping notes in step, and see whether it worked.

## The idea in one paragraph

One persistent 3D model of the owner's whole setup (machines, Claude accounts,
staff, files and notes) is always on screen. Three **lenses** recolour it to
answer one question each. The owner's work lives in **threads**: one thread is
one piece of improvement, with three slots: Friction, Change, Outcome. Any lens
can start a thread. A radial **wheel** switches lenses, and a **timeline** at
the bottom moves the whole model through time.

## Goals

- One thread holds: this problem, on these parts → this change → aiming for
  this result. Any of the three can be filled first; empty slots stay visible.
- The owner can see where friction is, on which parts, at a glance, from the
  shape and colour of the model.
- Friction can be marked by the owner or suggested by the hub; each confirms
  the other.
- A change says who carries it out. In this project: the owner, or a member of
  staff through a work order.
- An outcome is a target set up front, then tracked over time.
- History is kept, so any day can be looked at again.
- Pilot customers can tell Ethan, from the tab itself, whether it makes sense,
  whether it is pleasant to use, and whether it looks like their Switchboard.

## Non-goals (this project)

- Watching the laptop, the PC or the Claude accounts (project 2, the machine
  reporter). In this project they are added by hand and shown as "not watched".
- Detecting file drift (project 2).
- The hub editing briefs or rules and pushing them out (project 3). The option
  is shown in the Change lens as "not available yet".
- Replacing the Staff, Proposals, Decisions, Org Chart or Settings tabs. They
  stay exactly as they are; Staff stays the landing page.
- Recording how customers use the tab (which lenses, time spent). Feedback is
  only what they choose to send. Could be added later if comments leave gaps.
- Showing the tab on stable customers' hubs.
- Four separate requests from 8 December, each its own later project: a
  conversation window with the chief of staff and staff; sending the chief of
  staff's suggested orders to staff without copy and paste; a clearer view of
  what has already happened; and labelling each task as local model or cloud.

## Anti-goals (would make this a failure even if it works)

- A pretty 3D object nobody uses because the list of threads is where the
  work actually happens. The model must be where friction is *seen*.
- Suggested friction that fills the screen with noise. Suggestions stay faint
  until the owner accepts them.
- Feedback that carries more than the customer wrote. Nothing from their hub
  (names, files, threads) is attached unless they typed it, apart from the
  few fields listed under "Feedback from pilot customers".
- Shapes that look alike. A machine, an account, a member of staff and a file
  must be told apart instantly without reading labels.

## Constraints

- The hub has no runtime dependencies. Node ≥ 22.13, `node:sqlite`, plain
  JavaScript in the browser. three.js is the first front-end dependency, by the
  owner's choice (see Approaches); it is vendored, not fetched.
- CSP is `script-src 'self'`: three.js is served from `hub/public/vendor/`,
  imported as an ES module by relative path. No CDN, no inline import map.
- View logic lives in DOM-free modules (like `hub/public/staff.js`) so it is
  tested on Node with `node --test`. The 3D scene code is the only untested
  layer and stays thin.
- Schema changes are new entries appended to `MIGRATIONS` in `hub/src/db.js`;
  shipped migrations are never edited.
- The page polls the API (as `app.js` does now). No new transport.
- Wording follows the product's: member of staff, floor, work order.

## Approaches considered

### Who sees the tab (8 December)

- **Pilot hubs and Ethan's own. Chosen.** Ethan wants feedback from his
  selected customers, who are the pilot tenants, and the provider already
  knows who they are.
- Every hub, behind the quiet footer link. Dropped: stable customers would
  wander into unfinished work.
- Left out of release builds. Dropped: the selected customers run releases.

### How feedback is gathered (8 December, chosen by Ethan: A)

- **A. A feedback drawer on the tab, sent via the provider. Chosen.** Only
  what the customer chooses to send leaves the site.
- B. A, plus a visible, switch-off-able record of how they use the tab.
  Learns what people don't think to say; more data leaving customer sites.
  Possible later.
- C. Nothing in the product; Ethan asks on calls or by email. Loses comments
  made while looking at it.

### How the model is drawn (25 November)

- **A. Hand-drawn 3D on a plain canvas.** No dependency, matches the rest of
  the hub, proven by the mockup. Shapes stay flat and simple.
- **B. three.js, vendored into the hub. Chosen by the owner.** Real depth,
  lighting, picking and camera control, so each type of thing can have its own
  solid shape and size. Cost: about 600 KB vendored, kept updated by hand, and
  a different drawing style from the rest of the page.
- Dropped: a separate app outside the hub (for example a Cloudflare lab site).
  The hub lives on HQ inside the network; a separate app would need its own
  sign-in, a way in from outside, and would split the console in two.

The owner chose B because shape and size must make the distinction between
kinds of thing obvious: fleet-steward, Laptop, README.md and "Claude ·
personal" are four different kinds of object.

## Decided by the owner

- The three lenses are **Friction** (map what is going wrong, and on which
  part), **Change** (what should be done differently), **Outcome** (the target
  result, then progress toward it).
- Every lens works as a starting point for a thread.
- Friction is marked by the owner and confirmed by the hub, or suggested by
  the hub and confirmed by the owner.
- Who carries out a change depends on the change: the owner, staff, or the hub.
- Projects in order: 1 threads and lenses, 2 machine reporter, 3 hub applies
  changes.
- three.js (approach B).
- A radial wheel switches lenses: double right-click and hold, point, let go.
  The owner's reference was the weapon wheel in recent open-world games; ours
  is an original design in the hub's own style.

## The design

### The model (what is on the stack)

Four kinds of thing, each on its own ring, bottom to top. Shapes and sizes are
the designer's proposal, chosen to be told apart in silhouette:

| Kind | Where it comes from in project 1 | Shape | Size |
|---|---|---|---|
| Machine | floors the hub knows; laptop/PC added by hand | flat slab, like a device on a desk | largest |
| Claude account | added by hand | upright ring (torus): one identity reaching several machines | large |
| Member of staff | the hub's staff (kind "staff") | capsule standing upright, like a figure | medium |
| File or note | added by hand (path + which machines/accounts hold a copy) | thin sheet with a folded corner | small |

Equipment is not on the stack (it does not take part in the loop); it stays in
the Org Chart tab.

Links between things are drawn as lines: staff → the floor they run on (from
the hub); and, added by hand when the owner marks friction or edits a thing,
staff → account, staff → file, file → machine and file → account (which
machines and accounts hold a copy), and account → machine (where it is signed
in). Heat spreads along links one step, at half strength.

*Designer's calls on things:*
- Kinds (machine, account, staff, file) are data, not fixed in CHECK
  constraints or hard-coded across the scene, so a kind or shape can change
  later in one place.
- Every thing has a stable id of its own. A hand-added machine or account can
  later be **bound** to what project 2 reports (a floor id, an account
  identity) without changing its id, so threads and history keep pointing at
  it.
- The model is not fully historical. Things and links carry added and removed
  dates; the timeline shows the things that existed on that day, with their
  current links, coloured by that day's data. Removed things are kept (hidden
  today) so old threads still name them. Staff who leave or are reclassified
  stay as things with a removed date. Things the hub does not watch are drawn slightly
translucent with a "not watched" tag, so the owner knows the hub cannot confirm
friction on them yet.

### Threads

A thread has a short title and three slots. Each slot can be empty.

- **Friction**: plain-words description, the things it touches (picked by
  clicking the model), who raised it (owner, or "suggested by the hub"), and
  whether the hub's signals confirm it.
- **Change**: plain-words description, the things it reaches, its kind
  (your habit · a piece of work · a brief or rule), and who carries it out.
  Default by kind: habit → owner; work → staff by work order; brief or rule →
  "the hub (project 3), not available yet", so for now the owner picks owner or
  staff. A change has a state: planned → carried out (date) → or dropped.
  *Designer's call:* choosing staff and pressing **Send** sends a real work
  order (action "direct", the change text as instructions) through the
  existing sign-off and risk flow; the thread keeps the order id. The order's
  `done` ledger line marks the change carried out on that date; `failed` or
  `declined` puts the change back to planned with a note. The owner can also
  mark a change carried out by hand (always, for "owner" changes).
- **Outcome**: the target in plain words, plus an optional measure picked from
  the signals the hub has (below), with a goal. Without a measure, the owner
  judges it; the thread then asks "still on track?" after each week.
  *Designer's call, the measure:* one signal (blocked steps, failed work
  orders, declined proposals) counted over a rolling 7 days, across the staff
  the thread touches. The goal is either "at or below N" or "down X% from the
  7 days before the change was carried out".
  *Which staff (builder check):* the staff in any of the thread's three
  slots, plus staff one link away from a non-staff thing in those slots (the
  staff on a machine, the staff linked to a file or account). So a thread
  about files going stale measures the staff that hold those files. Until the change has been carried
  out for 7 days, the outcome reads "not enough data yet", not on or off track.
  It is reached when the goal has held for 7 days running.

A thread is open, done (outcome reached, by measure or by the owner's word),
or dropped. Every edit is recorded with a time, so the timeline can show the
thread as it was on any day.

### Signals the hub already has

These feed hub-suggested friction and Outcome measures in project 1:

- **Blocked steps** in a run (`⛔` lines, already parsed by `liveRun`).
- **Failed work orders** (`order/failed` in the ledger).
- **Declined proposals** and **proposals rewritten after a decision**
  (`proposal/declined`, `proposal/changed` in the ledger).

Only each agent's latest run is kept today, and only its last 60 log lines
(`cleanLogs` in `hub/src/registry.js`): a long run loses its `=== … order ===`
header, and a run that starts and ends between two reports is never seen.
*Designer's call:* project 1 changes the floor too (it is in this repo, under
`floor/`). When a narrated run ends, the floor sends one **run-finished**
report carrying the run's summary, parsed on the floor from the whole log:
agent, started, ended, outcome, the order text, step titles, and blocked steps
by step title. The hub stores these; the 60-line live window stays as it is.
Runs are kept for 90 days. Older floors that do not send run-finished reports
simply contribute no run history.

A **suggestion** appears when a pattern repeats: the same member of staff
blocked on a step with the same title in 3 runs within 7 days; 3 failed work
orders for one member in 7 days; 3 declined proposals from one author in 14
days. Thresholds are constants in one place. A suggestion is drawn faint on the
stack and listed under Friction as "suggested"; the owner accepts it (it
becomes a thread with Friction filled) or dismisses it (it does not come back
for the same pattern for 14 days).

Confirmation runs the other way: when the owner marks friction on staff the
hub watches, the Friction slot shows the matching signals for the touched
things over the last 14 days ("confirmed: 4 blocked steps", or "no signal yet").

### The three lenses

All three show the same model. The lens sets colour, what is dimmed, and the
side panel.

- **Friction** (amber → red): each thing coloured by how much open friction
  touches it (threads plus accepted and suggested friction, by count and
  recency). Side panel: friction hottest first, suggestions below, a "Mark
  friction" button (then click things on the model).
- **Change** (blue): with a thread selected, the things its change reaches are
  lit and the rest dimmed; clicking things adds or removes them. Without a
  thread selected, every planned or carried-out change is lit. Side panel: the
  change editor or the list of changes.
- **Outcome** (green): with a thread selected, things touched by its outcome
  measure coloured by distance from the goal, with a small chart of the measure
  over time and the date the change was carried out marked. Without a thread,
  every open outcome as a row: on track, off track, not measured.

With a thread selected, switching lenses keeps the thread selected. A thread
missing a slot shows a small marker on the things it touches.

A **flat list of threads** is always one key away (L), for small screens,
screen readers and working through threads quickly. It is the same data, with
no 3D.

### The wheel

Double right-click and hold anywhere on the page opens the wheel at the
pointer; point toward a slice; let go to choose. Hold Q does the same from the
keyboard; Esc cancels; 1, 2, 3 switch lenses directly. The inner ring holds the
three lenses; pushing past it reaches the outer ring, which jumps the timeline
(now, a week ago, the day the selected thread's change was carried out, the day
before it, two weeks ago, a month ago). The page behind dims and blurs while
the wheel is open. The browser's context menu is suppressed on the Dev testing tab only.

### The timeline

A bar along the bottom moves the whole page to a past day: the model's
colours, the threads as they were, the signals up to that day. Changes carried
out are marked on the bar. Range: the last 90 days.

### Where it lives (revised 8 December)

A **Dev testing** tab. It is not in the top navigation. It is reached from a
small **Powered by Mell0Z** link in the page footer, beside the existing
"Powered by Switchboard" line, and directly at `#dev-testing`.

**Who sees it.** Hubs on the provider's **pilot** channel, which is the group
Ethan's ~10 selected customers belong to, and Ethan's own hubs (put on pilot
too). On a stable hub the link and the tab do not exist: the footer reads only
"Powered by Switchboard", `#dev-testing` falls back to Staff, and the tab's
API routes answer 404.

*How the hub knows.* The provider already keeps each tenant's channel
(`POST /api/tenant/channel`, `releases.js`). Its check-in reply, which already
carries `target`, gains `channel: "pilot" | "stable"`. The hub stores it next
to `update_target`. A hub that has never had a check-in reply (not enrolled,
or provider unreachable since install) counts as stable. Moving a tenant on or
off pilot in the provider console turns the tab on or off at that hub's next
check-in; nothing else to manage.

*Designer's calls:* the link text is "Powered by Mell0Z" in the footer's own
small meta style, so it reads as a credit, not a feature. Data the tab
gathers (things, links, threads, run summaries) is kept if a hub leaves
pilot, just not shown, so moving back on resumes where it was.

*Designer's calls (builder check, 8 December):*
- **Roles.** Owners and managers can use the whole tab and send feedback. A
  manager pressing Send on a change goes through the existing hold flow, as
  any manager's work order does. A provider remote-support session can view
  the tab but cannot edit threads or send feedback.
- **Blocked-step signals are best effort.** They need narrated runs (the
  `=== … order ===`, `§`, `⛔` lines from `narrate.py`). A customer whose
  staff do not narrate gets suggestions and measures from failed work orders
  and declined proposals only; the Friction lens says "blocked steps: not
  reported by your staff" rather than showing zero. No narration helper ships
  in this project.
- **Old floors.** Where a floor runs a version without run-finished reports,
  the tab says which floor and that updating it adds run history. The tab is
  not held back for it.

### Feedback from pilot customers

A **Tell us what you think** button sits at the top right of the Dev testing
tab and opens a drawer:

- Three questions, each a 1–5 rating with an optional comment:
  1. Does this make sense to you?
  2. Is it pleasant to use?
  3. Does it look like how your Switchboard works?
- One free-text box: "Anything else?"
- **Send**. A rating may be left blank; the form needs at least one rating or
  some text.

Sent with it, and listed in the drawer under "Sent with this" so the customer
sees it: the lens and view they had open (lens name; thread selected or not;
timeline on today or a past day; list view or 3D), the hub's version, the
signed-in person's display name (so Ethan can follow up), and the time. The
provider adds the tenant from the hub's credential. Nothing else.

Path: the hub stores each feedback locally first, then sends it to a new
provider route `POST /api/hub/feedback` (bearer credential, like
`/api/hub/diagnostics`). Unsent feedback is retried on each check-in, so it
is never lost to a provider outage. The drawer says "Sent" or "Saved, will
send when the provider can be reached". A customer can send as often as they
like.

On the provider, operators see a **Feedback** list: newest first, by tenant,
with the ratings, comments and "sent with" fields, and a filter by tenant.
Read-only. *Designer's calls:* comments up to 2,000 characters each; no
editing or deleting after sending; no email to Ethan on each one (the list is
enough for 10 customers).

## Left to the builder

- Provider schema and console layout for the Feedback list, within the fields
  above; a migration for the provider's feedback table and the hub's local
  feedback table.

- Exact table layout for things, links, threads, thread history, run
  summaries and dismissed suggestions; the API routes and their names.
- Camera, lighting, materials and label rendering in three.js, within the
  shapes and sizes above and the hub's colour tokens (light and dark themes).
- How "heat" is computed from counts and recency, as long as it is in one
  DOM-free function with tests.
- How the page keeps the 3D scene in step with polled data without rebuilding
  it every poll.
- Which three.js release to vendor, and its licence file next to it (as the
  fonts have).

# Tenant home page Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Home tab that is the hub's landing page: what needs Ethan, the
conversation with the lead, what is happening, and a live roster rail — in the
hub screens' own visual language.

**Architecture:** One new DOM-free view module, `hub/public/home.js`, whose
`buildHome` consumes what `buildView` in `staff.js` already produces and adds
nothing of its own derivation. One new markup block in `index.html`, drawn by
`drawHome()` in `app.js` from the existing poll. The lead thread on Home reuses
`buildThread` and `threadLine`, already in the codebase, by letting the
conversation poll run on two tabs instead of one. No new server routes.

**Tech Stack:** Plain ES modules in the browser, no dependencies; `node:test`
for the view modules; CSS in `hub/public/ds/` plus one page stylesheet.

**Spec:** `docs/superpowers/specs/2026-12-08-tenant-home-design.md`

## Global Constraints

- CSP is `script-src 'self'; style-src 'self'`. No inline `<script>`, no inline
  `style` attribute carrying declarations, no third-party origin, no CDN.
- No runtime dependencies in `hub/`. Node >= 22.13.
- View logic goes in DOM-free modules under `hub/public/` and is tested with
  `node --test`; `app.js` holds the DOM and is not unit-tested.
- Wording: member of staff, floor, work order, lead. Never "agent" in copy.
- Colours come from `hub/public/ds/tokens.css`. Glass panels are dark in both
  themes; failure text on glass uses `--glass-fail`, never `--status-fail`.
- Type scale on this page: 12 / 13 / 14 / 17 / 26px. Nothing below 12px.
- Every animation is inside `@media (prefers-reduced-motion: no-preference)`,
  and nothing blinks for longer than 5s (WCAG 2.2.2).
- Run `npm test --workspace hub` before each commit.
- Commit only paths under `hub/` and `docs/`. The working tree has unrelated
  uncommitted `provider/` work: never `git add -A`.

## Review Focus

- **No lead chosen.** `/api/conversation` returns `lead: null`. Home's Ask
  section must say how to set one (owner) or that the owner has not (manager),
  never an empty box. Test in Task 3.
- **A fresh hub: no floors, no staff, nothing waiting.** `buildHome` must return
  `needs: []`, an empty roster with a "no floors yet" line, and a strip reading
  `OK · B 0 I 0 F 0`. The page must read as ready. Test in Task 1.
- **A manager, not an owner.** Sign-offs are owner-only decisions; a manager
  sees them as waiting, with no Send or Decline. Test in Task 1.
- **A heading whose text does not change.** The hub redraws every 2s. The
  scramble must do nothing — no frames, no writes — when a heading is rewritten
  with identical text. Test in Task 6.
- **A long task line in a roster card.** A member working on a 140-character
  order must not widen the rail or wrap to six lines; the card clamps the task
  to two lines. Test in Task 2 (CSS) by assertion in Task 1 that `task` is
  passed through unchanged, and by eye at 1440px.

---

### Task 1: `buildHome` — the page's data

**Files:**
- Create: `hub/public/home.js`
- Test: `hub/test/home-view.test.js`

**Interfaces:**
- Consumes: `buildView(...)` from `./staff.js` (its `attention`, `review`,
  `floors` and `summary`), called by the caller with `filter: "all"` and
  `query: ""`.
- Produces:
  `buildHome({ view, lead = null, provider = null, version = null, role = null, now = Date.now() })`
  returning
  `{ needs, roster, strip, hub }` where
  `needs: { kind: "signoff"|"proposals"|"review", id: string, text: string, meta: string, canDecide: boolean, href: string|null }[]`,
  `roster: { busy: Card[], idle: { id, name }[], failed: { id, name, task }[], counts: { busy, idle, failed }, note: string|null }`
  with `Card: { id, name, task, state, meta }`,
  `strip: { mark: "OK"|"!", busy: number, idle: number, failed: number }`,
  `hub: { label: string, value: string }[]`.

- [ ] **Step 1: Write the failing tests**

```js
// hub/test/home-view.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildView } from "../public/staff.js";
import { buildHome } from "../public/home.js";

const NOW = 10_000_000;
const agent = (extra = {}) => ({ id: "a1", name: "operator", machine: "hq", kind: "staff",
  presence: "online", status: "running", lastSeen: NOW - 30_000, can: ["direct"], ...extra });
const held = (extra = {}) => ({ id: "cmd_1", agentId: "a1", agentName: "operator", sentBy: "chief-of-staff",
  createdAt: NOW - 600_000, state: "held", risk: "writes files", text: "apply the proposal", ...extra });
const home = (parts = {}, opts = {}) => buildHome({
  view: buildView({ now: NOW, filter: "all", query: "", ...parts }), now: NOW, ...opts });

test("a fresh hub needs nothing and says so", () => {
  const out = home();
  assert.deepEqual(out.needs, []);
  assert.deepEqual(out.strip, { mark: "OK", busy: 0, idle: 0, failed: 0 });
  assert.equal(out.roster.counts.busy, 0);
  assert.match(out.roster.note, /no floors/i);
});

test("an order held for sign-off is the first thing needing you", () => {
  const out = home({ agents: [agent()], pending: [held()] }, { role: "owner" });
  assert.equal(out.needs[0].kind, "signoff");
  assert.equal(out.needs[0].canDecide, true);
  assert.match(out.needs[0].meta, /writes files/);
});

test("a manager sees the sign-off but cannot decide it", () => {
  const out = home({ agents: [agent()], pending: [held()] }, { role: "manager" });
  assert.equal(out.needs[0].canDecide, false);
});

test("waiting proposals and things to review follow the sign-offs", () => {
  const props = [{ id: "p1", author: "sentinel", stage: "proposed", updatedAt: NOW - 3_600_000 }];
  const out = home({ agents: [agent(), agent({ id: "a2", name: "unknown-unit", kind: "review" })],
    pending: [held()], proposals: props }, { role: "owner" });
  assert.deepEqual(out.needs.map((n) => n.kind), ["signoff", "proposals", "review"]);
  assert.equal(out.needs[2].href, "#staff");
});

test("the roster splits busy from idle and keeps each task", () => {
  const out = home({ agents: [agent({ currentTask: "summing the day" }), agent({ id: "a2", name: "sentinel", status: "stopped" })] });
  assert.equal(out.roster.counts.busy, 1);
  assert.equal(out.roster.busy[0].task, "summing the day");
  assert.deepEqual(out.roster.idle.map((m) => m.name), ["sentinel"]);
});

test("a failed order of the day is a red row and the strip's F count", () => {
  const out = home({ agents: [agent()], commands: [held({ state: "failed" })] });
  assert.equal(out.roster.counts.failed, 1);
  assert.equal(out.roster.failed[0].name, "operator");
  assert.equal(out.strip.failed, 1);
  assert.equal(out.strip.mark, "!");
});

test("this hub reports what the API gives and leaves out what it does not", () => {
  const rows = (o) => o.hub.map((r) => r.label);
  const withAll = home({ agents: [agent()], floors: [{ id: "hq", presence: "open", lastReport: NOW - 60_000 }] },
    { lead: { name: "chief-of-staff" }, provider: { state: "connected" }, version: "0.6.1" });
  assert.deepEqual(rows(withAll), ["FLOORS", "PROVIDER", "LEAD", "HUB"]);
  assert.equal(withAll.hub.find((r) => r.label === "LEAD").value, "chief-of-staff");
  assert.deepEqual(rows(home()), ["FLOORS", "PROVIDER", "LEAD"]);
  assert.match(home().hub.find((r) => r.label === "LEAD").value, /not chosen/i);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test --workspace hub -- --test-name-pattern=.` (or
`node --test hub/test/home-view.test.js`)
Expected: FAIL, cannot find module `../public/home.js`

- [ ] **Step 3: Implement `buildHome` in `hub/public/home.js`**

Derive everything from `view`, re-deriving nothing:

- `needs`: `view.attention` filtered to `kind === "signoff"`, each mapped to
  `{ kind, id, text, meta, canDecide: role === "owner", href: null }`; then the
  single `kind === "proposals"` item if present, with `href: "#proposals"`; then
  one `review` item when `view.review.length`, text naming the count,
  `meta` the first two names, `href: "#staff"`.
- `roster`: flatten `view.floors.flatMap((f) => f.staff)`. `busy` is
  `state === "Busy"`, mapped to a card with `meta` from the member's `checkin`;
  `idle` is everything else that is not `out`; `failed` comes from
  `view.attention` items with `kind === "failed"`, named by `order.agentName`.
  `note` is `view.summary` when there are no floors, else `null`.
- `strip`: counts from the roster, `mark` is `"!"` when `needs.length` or
  `failed.length`, else `"OK"`.
- `hub`: FLOORS from `view.floors` (count and how many `status === "Open"`),
  PROVIDER from `provider.state` (connected / revoked / not linked), LEAD from
  `lead?.name`, and HUB with the version only when `version` is not null.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test hub/test/home-view.test.js`
Expected: PASS, 7 tests

- [ ] **Step 5: Commit**

```bash
git add hub/public/home.js hub/test/home-view.test.js
git commit -m "Build the home page's view from what the staff view already knows"
```

---

### Task 2: The Home tab, drawn

**Files:**
- Modify: `hub/public/index.html` (nav at line 47, a new `view-home` block
  before `view-staff` at line 109)
- Modify: `hub/public/app.js` (`TABS`, `showTab` at line 742, `draw`, and a new
  `drawHome`)
- Create: `hub/public/home.css`
- Modify: `hub/public/index.html` to link it

**Interfaces:**
- Consumes: `buildHome` from Task 1.
- Produces: `drawHome(now)` in `app.js`; the ids `home-needs`, `home-roster`,
  `home-strip`, `home-hub`, `home-happening`, and the heading ids `h-needs`,
  `h-ask`, `h-happening` that Task 6 scrambles.

- [ ] **Step 1: Add the tab**

In `index.html`, an `<a href="#home" data-tab="home">Home</a>` first in the nav,
and a `<div class="page__view term" id="view-home">` holding, in DOM order:
`<main>` with the three sections (`Needs you`, `Ask the lead`,
`What is happening`), then the roster `<aside>` after `</main>` so the rail is
read last. The strip is a `role="group"` with an `aria-label`, its captions
`<span>`s, not headings, so the page's `<h1>` stays first.

In `app.js`: add `home: "Home"` first in `TABS`, default `ui.tab` to `"home"`,
add `$("view-home").hidden = ui.tab !== "home";` to `showTab`, and call
`drawHome(now)` from `draw()`.

- [ ] **Step 2: Implement `drawHome(now)`**

Call `buildView({ ...data, proposals, now, filter: "all", query: "" })` — a
second, unfiltered pass, so the rail does not follow the Staff tab's filter —
then `buildHome({ view, lead: conv.lead, provider: data.provider, version: settings?.hub?.version ?? null, role: me?.role, now })`,
and `patch()` each region as `draw()` already does for `tiles-now` and
`attention`. Sign-off rows reuse the existing Send and Decline handlers by
carrying the same `data-` attributes the Staff tab's attention rows use.

- [ ] **Step 3: Write `home.css`**

Port `docs/mockups/tenant-home.css`: the `.term` glass tokens (including
`--glass-fail`), `.rule` and `.glass__rule` as
`repeating-linear-gradient(90deg, currentColor 0 1px, transparent 1px 2px)`,
dotted leaders, the marching `.dashes`, the orbiting busy dot, the 5s-capped
`.blink`, the `.shell--roster` grid `64px minmax(0,1fr) 300px` with
`.shell__side { order: 3 }`, the rail gone below 1200px, the brand guard that
keeps the lockup in the sans, and `-webkit-line-clamp: 2` on the card task.

- [ ] **Step 4: Port the pixel glyphs**

Generate the `<symbol>` defs for `px-busy`, `px-idle` and `px-warning` from
`display/art/{busy,idle,warning}.txt` with a script in the scratchpad, and paste
them into `index.html` once. Assert the art files each parse to a non-empty grid
before writing, so a silent no-op cannot pass.

- [ ] **Step 5: Verify in a browser**

Serve the hub and look at Home at 1440px and at 1100px: the rail is there and
then gone, the page title is the first thing a screen reader reaches, nothing
blinks past 5s, and the failed row's red is legible on the glass.

- [ ] **Step 6: Commit**

```bash
git add hub/public/index.html hub/public/app.js hub/public/home.css
git commit -m "Land on Home: what needs you, the roster rail, the hub's own look"
```

---

### Task 3: The lead's conversation on Home

**Files:**
- Modify: `hub/public/app.js` (`pollConversation` line 1148, `drawConversation`
  line 1269, the composer handler line 1395, `showTab` line 742)
- Modify: `hub/public/index.html` (the Ask section's thread, composer and hint)

**Interfaces:**
- Consumes: `buildThread` from `./conversation.js` and the existing
  `threadLine(l)` and `patch()`, unchanged.
- Produces: `sendToLead(text)` and `wireComposer({ form, text, send })` in
  `app.js`, used by both the Conversation tab and Home.

- [ ] **Step 1: Let the poll serve two tabs**

Replace `ui.tab !== "conversation"` in `pollConversation` with a
`CONV_TABS = new Set(["home", "conversation"])` membership test, and in
`showTab` call `pollConversation()` for either and `stopConversation()`
otherwise.

- [ ] **Step 2: Draw the thread on Home**

In `drawConversation`, when `ui.tab === "home"`, build the same lines and patch
the last 8 into `#home-thread`, set the Ask heading to `Ask ${leadName}`, and
show the same three empty states the tab shows: no lead (owner sees an Open
Settings link, a manager is told the owner has not chosen one), no messages yet,
and the lead-is-working hint. The full history is a `#conversation` link.

- [ ] **Step 3: Share the composer**

Extract the body of the `conv-form` submit listener into
`sendToLead(text)` and a `wireComposer` that binds submit, the Enter key and
the disabled-while-sending guard, then call it for both forms. No behaviour
changes on the Conversation tab.

- [ ] **Step 4: Verify in a browser**

With a lead set: ask something from Home, see the line appear and the composer
clear. With no lead: Home says how to set one. Switch tabs twice and confirm
only one poll loop runs (one request per interval in the network panel).

- [ ] **Step 5: Commit**

```bash
git add hub/public/app.js hub/public/index.html
git commit -m "Put the lead's conversation on Home, sharing the tab's own thread"
```

---

### Task 4: Between staff, last five, on Home

**Files:**
- Modify: `hub/public/app.js` (`drawHome`)
- Modify: `hub/public/index.html` (the What is happening section)

**Interfaces:**
- Consumes: `buildHandoffLines` from `./conversation.js`.

- [ ] **Step 1: Fetch and draw**

In `pollConversation`, when `ui.tab === "home"`, also request
`/api/handoffs?since=<24h>` and keep it on `conv.feed`; in `drawHome`, patch the
last five `buildHandoffLines(conv.feed, { now })` entries into
`#home-happening`, each a dotted leader line, with a `#conversation` link to all
of them. With none, one line says so.

- [ ] **Step 2: Verify in a browser**

Five lines, newest last, each naming who handed what to whom; the link opens
Between staff.

- [ ] **Step 3: Commit**

```bash
git add hub/public/app.js hub/public/index.html
git commit -m "Show the last five handoffs between staff on Home"
```

---

### Task 5: Both marks in the bar

**Files:**
- Modify: `hub/public/index.html` (the bar, after Sign out)
- Modify: `hub/public/app.js:1679` (the rule that replaces the Switchboard mark)
- Modify: `hub/public/ds/components.css`

- [ ] **Step 1: Add the product chip**

After Sign out, a hairline `.ms-bar__sep` then `.ms-bar__product` holding
`brand/favicon-animated.svg` at 20px (`alt=""`, `aria-hidden="true"`,
`title="Switchboard"`) and the wordmark in a `<span>`. The wordmark is hidden
below a 1500px container and shown by `@container (min-width: 1500px)`.

Before editing, assert the anchor text occurs exactly once in the file, then
render the header and look at it: a replace that silently matched nothing is
this task's likeliest failure.

- [ ] **Step 2: Leave the tenant mark alone**

`app.js:1679` already swaps the left mark for the tenant's logo or initials once
a site is named. That stays; the product chip is separate chrome, so no logic
changes — confirm by loading the hub with a named site and seeing both.

- [ ] **Step 3: Verify in a browser**

At 1600px both wordmarks show; at 1440px the product wordmark is gone and the
animated mark holds the spot; the nav does not overflow. Under
`prefers-reduced-motion: reduce` the mark is still and coloured.

- [ ] **Step 4: Commit**

```bash
git add hub/public/index.html hub/public/ds/components.css
git commit -m "Put Switchboard's animated mark in the bar beside the tenant's"
```

---

### Task 6: The scramble

**Files:**
- Create: `hub/public/scramble.js`
- Create: `hub/test/scramble.test.js`
- Modify: `hub/public/index.html` (load it)

**Interfaces:**
- Produces: `movers(from, to)` and `frame(target, movers, progress)`, both pure
  and exported for test; `watch(root = document.body)`, which starts the
  observer and is the only DOM-touching export.

- [ ] **Step 1: Write the failing tests**

```js
// hub/test/scramble.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { movers, frame } from "../public/scramble.js";

test("first paint tumbles every character but the kept ones", () => {
  assert.deepEqual(movers(null, "AB C"), [0, 1, 3]);
});

test("a changed heading tumbles only what differs", () => {
  assert.deepEqual(movers("NEEDS YOU · 3", "NEEDS YOU · 2"), [12]);
});

test("identical text tumbles nothing", () => {
  assert.deepEqual(movers("NEEDS YOU · 3", "NEEDS YOU · 3"), []);
});

test("a frame is always the target's length and keeps settled characters", () => {
  const out = frame("NEEDS YOU · 3", [12], 0.5);
  assert.equal(out.length, 13);
  assert.equal(out.slice(0, 12), "NEEDS YOU · ");
});

test("the last frame is the target itself", () => {
  assert.equal(frame("NEEDS YOU · 3", [12], 1), "NEEDS YOU · 3");
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test hub/test/scramble.test.js`
Expected: FAIL, cannot find module `../public/scramble.js`

- [ ] **Step 3: Implement `hub/public/scramble.js`**

Port `docs/mockups/tenant-home.js`, split into the two pure functions above and
the observer, and keep its three rules intact: scramble the real text in place
and never blank it; derive progress from `performance.now()`, never a frame
count; and set `meta.timer = setTimeout(finish, total + 60)` as the guaranteed
finish. `KEEP` is `/[\s·—–:.,()-]/`; `CHAR_MS` 150, `MAX_TOTAL`
1100, `START_GAP` 80.

The observer filters its own writes: a heading whose text is already
`meta.written` or `meta.target` starts no run — this is what stops the 2s poll
from feeding it. `SELECTOR` covers `.page__title`, `.section-head`, `.sub-head`,
`.glass__name`, `.rost__cap` and `.side__cap`. Set `aria-label` to the final
text before the first frame; under
`matchMedia("(prefers-reduced-motion: reduce)")` swap the text straight in.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test hub/test/scramble.test.js`
Expected: PASS, 5 tests

- [ ] **Step 5: Load it and verify in a browser**

`<script src="/scramble.js" defer></script>`, calling `watch()` on load. Then
watch a real poll: headings tumble once on load, the Needs-you count tumbles
when it changes, and an unchanged redraw produces no writes — check by logging
`meta.run` while the hub polls, and confirm it does not climb.

Headless Chrome's virtual time starves `requestAnimationFrame`, so do not try to
observe the tumble with `--dump-dom`; shim rAF onto a 16ms `setTimeout` in a
throwaway probe page if it needs tracing again.

- [ ] **Step 6: Commit**

```bash
git add hub/public/scramble.js hub/test/scramble.test.js hub/public/index.html
git commit -m "Resolve titles and headings with a scramble, rerun on changed text"
```

---

### Task 7: The whole page, checked

- [ ] **Step 1: Run every hub test**

Run: `npm test --workspace hub`
Expected: PASS

- [ ] **Step 2: Walk the page as both roles**

As owner: Home is the landing page, a held order can be sent and declined from
it, the roster matches the Staff tab, the hub rows are true. As manager: no
Send, no Decline, no version row.

- [ ] **Step 3: Confirm the mockup's demo script did not ship**

Run: `grep -rn "tenant-home-demo" hub/`
Expected: no matches

- [ ] **Step 4: Commit anything outstanding and open the pull request**

Branch from the current `fix/provider-hardening` tip, which has no commits of
its own, and push only `hub/` and `docs/` paths.

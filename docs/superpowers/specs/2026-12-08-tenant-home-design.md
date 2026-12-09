# The tenant home page: one place to land, with the lead on it

Status: design, for Ethan's approval. 8 December 2026.

Second of the 8 December requests (the first, the Conversation tab, is built
and merged in PR #33). Mockups, rendered against the real design system, are in
`docs/mockups/`: `tenant-home.html` (the chosen shape, option C),
`tenant-home-flat.html` and `tenant-home-nonav.html` (the two it was chosen
over), and `tenant-home-ds.html` (the first pass, before the screens' look).

## Why

The hub opens on the Staff page, which answers "who is busy right now?". That
is not what Ethan opens Switchboard to do. He wants to ask the lead questions,
tell it what he wants done, and see what is waiting on him — and today those
are three different tabs, with the thing that cannot move without him
(a held sign-off) buried on the one he does not land on.

## Goals

- Landing on the hub shows what is waiting on Ethan before anything else.
- The conversation with the lead is on that page, not a tab away: ask, read the
  reply, sign off an order the lead wants to send, without navigating.
- Who is working, right now, is glanceable all day without scrolling.
- The page looks like the hub's own screens, so the thing on the wall and the
  thing in the browser are recognisably one product.

## Non-goals

- Changing the Staff, Proposals, Decisions, Directory or Settings tabs. They
  stay exactly as they are.
- Any new hub API route. Everything on the page comes from endpoints that
  already exist (`/api/agents`, `/api/floors`, `/api/commands`,
  `/api/proposals`, `/api/conversation`, `/api/lead`, `/api/handoffs`,
  `/api/provider`).
- A second conversation, or conversation with anyone but the lead.
- The threads-and-lenses Dev testing tab (parked, its own spec).

## Anti-goals: a failure even if it works

- **A page that is only a menu.** If the rail and the sections just link
  elsewhere, the landing page costs a click and gives nothing.
- **Decoration that lies.** Every number, dash and glyph on it reports
  something real. No filler counts, no invented rows.
- **Motion that will not sit still.** The hub polls every two seconds. Anything
  that animates on a redraw of unchanged data is noise, and on this page it
  would never stop.
- **A fresh hub that looks broken.** No lead, no floors, nothing waiting: the
  page must read as ready, not as empty.

## Constraints

- Hub front end: plain browser JavaScript, ES modules, no dependencies, CSP
  `script-src 'self'` (so no inline script), `style-src 'self'`.
- View logic in DOM-free modules, as `hub/public/staff.js` and
  `conversation.js` are, tested with `node --test`.
- The page polls, as `app.js` does now. No new transport.
- Colours come from `hub/public/ds/tokens.css`; the tenant's accent keeps
  working, light and dark both.
- Wording follows the product's: member of staff, floor, work order, lead.

## Approaches considered (chosen by Ethan: C)

Three ways to organise the page were mocked up and looked at:

- **A. Sidebar, one level.** Fifteen destinations under four captions. Rejected
  with the folder tree it replaced: navigation does not need that much room.
- **B. No rail at all.** Top bar plus one column. Honest, cheapest, and the
  fallback if C's rail turns out to be decoration.
- **C. The rail is the live roster. Chosen.** Pages stay in the top bar, where
  six of them have lived since plan 1. The right rail is the glass as a list:
  busy staff with their task, idle collapsed to names, failures in red. It is
  the one thing worth a permanent column, and it is what the hub's own screens
  show in the closet.

An earlier shape — a sidebar folder tree, staff nested under floors — was built
and rejected by Ethan: a file explorer, not a product.

## The design

### Where it lives

A new tab, **Home**, first in the bar, and the hub's landing page. Staff keeps
its own tab and does not change. This contradicts the parked threads-and-lenses
spec, which assumed Staff stays the landing page; that line in it is now wrong
and will be corrected when it resumes.

### The page

```
 ┌────┬──────────────────────────────────────────────┬──────────────┐
 │ ♥  │  MELLON HOUSEHOLD                            │ STAFF RIGHT  │
 │ OK │  11 staff · 4 floors · 3 busy · hub 0.6.1    │ NOW          │
 │    │                                              │ 3 busy 7 idle│
 │ B 3│  NEEDS YOU · 3 ·························     │ ┌──────────┐ │
 │ I 6│  ⚠ SIGN-OFF            [ Send ] [Decline]    │ │▣ CHIEF-OF│ │
 │ F 0│  chief-of-staff (lead) → operator: apply…    │ │ summing… │ │
 │    │  ○ PROPOSAL  sentinel · Close port 7420      │ │ busy 4m  │ │
 │    │  ◌ REVIEW    2 new services on service-bot   │ ├──────────┤ │
 │    │                                              │ │▣ OPERATOR│ │
 │    │  ASK CHIEF-OF-STAFF ·····················    │ └──────────┘ │
 │    │  [ the thread, last 8 lines, composer ]      │ IDLE · 7     │
 │    │                                              │ names…       │
 │    │  WHAT IS HAPPENING ······················    │ ⚠ MELL0Z-DIG │
 │    │  Between staff · last 5 handoffs             │              │
 │    │  This hub ·······························    │ Open Staff › │
 └────┴──────────────────────────────────────────────┴──────────────┘
```

- **The strip** (far left, 64px) mirrors the hub's own strip: a pulsing
  heartbeat while the hub answers, `OK` or `!`, and the `B` / `I` / `F` counts.
  Same three numbers as the glass in the closet.
- **Needs you** lists only what cannot move without a decision: orders held for
  sign-off, proposals waiting, and discoveries to review. Owner-only items do
  not appear for a manager. Empty, the section is hidden.
- **Ask &lt;lead&gt;** is the Conversation tab's thread, last 8 lines, with its
  composer and its order cards, including Send and Decline. Full history is one
  link away. With no lead set, it says how to set one, as the tab does.
- **What is happening** holds the last five handoffs from Between staff, and
  **This hub**: floors reporting, provider link, lead, and the hub's version —
  each as a dotted leader line, as the screens' self-test draws. The version
  comes from `/_health`, which every signed-in person can read, so it is shown
  to everyone rather than to the owner alone.
- **The roster rail** (right, 300px) is the glass as a list. Below 1200px it is
  gone and the page is option B.

### The look, carried from the screens

The hub screens' design (`2026-12-07-hub-screens-design.md`) is the house style
for this page:

- The agent figures are the panels' own art, generated from
  `display/art/busy.txt`, `idle.txt` and `warning.txt`, pixel for pixel. Filled
  body busy, hollow idle, triangle failed.
- Agent cards are Square B on the web: pixel icon, name in caps, the
  every-other-pixel dotted divider, the task, a status line, and the marching
  dashes after a busy status.
- Mono type throughout (JetBrains Mono, already in the design system), dotted
  rules under section heads, dotted leaders, a blinking block cursor on the
  live line.
- Glass panels stay dark in both themes, because that is what the panels are.
  Failure text on glass uses its own red: the light theme's `--status-fail`
  measures 2.6:1 against the glass, which fails. `--glass-fail` is 6.98:1.
- One type scale: 12 / 13 / 14 / 17 / 26, nothing below 12.
- No scanlines, no glow, no curvature. The screens spec rules them out for the
  panels and they are ruled out here.

### The bar (decided by Ethan)

Both marks. The tenant's own logo or initials keep the left, as `app.js` sets
them today, with the site name beside them. Switchboard sits at the right end
after a hairline, as product chrome: the **animated** mark
(`brand/favicon-animated.svg`, coloured cords, a pulse running into each jack,
the jack flashing as it seats) and the wordmark. Below a 1500px bar the
wordmark drops and the mark holds the spot alone; with the top nav, the full
lockup overflows at 1440.

The brand lockup is not part of the terminal treatment: mark and wordmark stay
in the sans, in the name's own case.

### Scrambled headings (decided by Ethan)

Titles and headings resolve with a number scramble: characters tumble through
the screen font's own glyphs and settle left to right over about a second, with
a shade block (`░▒▓█`) on the last frame before each character lands — the
dissolve step the panels use.

It runs on first paint, **and again whenever a heading's text actually
changes**, so `NEEDS YOU · 3` becoming `NEEDS YOU · 2` catches the eye. On a
change only the characters that differ tumble. A redraw with the same words
does nothing at all: the hub polls every two seconds, and a scramble on every
poll would never stop.

Three rules keep it safe, each learned from getting it wrong in the mockup:

- It scrambles the real text in place and never blanks a heading first, so a
  stall leaves a readable heading.
- Progress comes from elapsed time, not a frame count, so a throttled frame
  cannot strand a heading mid-tumble.
- A timer at the known end writes the final text whatever the frame loop did.

Accessibility: the final text is the element's accessible name before the first
frame and is rewritten the instant a change is seen; under
`prefers-reduced-motion` text is swapped straight in; every frame is the same
length as its target, so nothing reflows.

## Decided by Ethan

- Option C: the rail is the live roster, pages stay in the top bar.
- The folder tree is out.
- Keep the old logo, and the animated one: both marks in the bar.
- Number scramble on titles and headings, re-running on changed text.

## Designer's calls (check these)

- Home is a new tab and the landing page; Staff stays untouched, so the change
  is reversible by moving the default back.
- Needs you repeats the lead's held orders, which also appear as cards in the
  thread below. One is the narrative, the other the to-do list.
- Proposals and review rows keep the ordinary component style; only agent cards
  and sign-offs go to glass. Agents are on the glass, decisions are the page.
- "This hub" shows only what the existing API returns. No backup or screen
  rows until something serves them.
- The rail disappears under 1200px rather than becoming a drawer.

## Left to the builder

- Exact ids, CSS class names and where the shared thread rendering is factored.
- Empty-state wording, in the product's voice.
- How many thread lines Home shows if 8 proves wrong in use.

## Second pass: one decision queue (chosen by Ethan, 2026-12-08)

The first build put Home next to the tabs it drew from, and the same four
cards could be read on Home and on Staff. Ethan asked for less clicking
between tabs and less scrolling past what is not wanted now, and chose all
four directions plus folding the nav to four tabs. What that changed:

- **Four tabs.** Home · Staff · Archive · Settings. `#proposals` and
  `#decisions` are the two halves of Archive, reached by a segmented control;
  Directory and Between staff are links inside the page that owns them, not
  tabs. Old links still work: the hash aliases into Archive.
- **One decision queue.** Home's "Needs you" is the only list of things
  waiting on a person: sign-offs first (oldest first, they are already
  waiting), then proposals riskiest-then-oldest, then what was found on the
  floors, then the day's failures. Each row carries its own evidence and the
  actions that person can really take. `j`/`k` move, `enter` reads, `y`/`n`
  decide — only while a row has focus, never as global single keys.
- **Staff keeps only what is Staff's.** Its list is now "Not checking in",
  with one line pointing at Home for the decisions. The same card is never
  drawn on two tabs.
- **Peek drawer.** Reading a proposal opens a `<dialog>` over the page it was
  asked from, with Approve and Decline in its footer. No tab change to decide.
- **Ask from anywhere.** `/` opens the composer over any page, and the lead's
  answer arrives as a dock at the foot of whatever page is open, with Reply
  and Dismiss. Every tab polls the thread so the dock can fire.
- **The rail counts who is out.** A hub whose floors are all quiet read
  "0 busy 0 idle" and looked empty; it now says how many are enrolled but not
  checking in, and names them.
